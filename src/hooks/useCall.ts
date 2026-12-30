import { useCallback, useEffect, useRef, useState, type MutableRefObject, type RefObject } from 'react';
import type { Socket } from 'socket.io-client';
import { openSignal, sealSignal, type SealedSignal } from '../lib/crypto';
import { displayName, formatDuration } from '../lib/format';
import { playConnect, startRingback, startRingtone } from '../lib/tones';
import { api } from '../lib/api';
import type { Member } from '../types';

export type CallPhase = 'outgoing' | 'incoming' | 'connecting' | 'active';

export interface CallState {
  phase: CallPhase;
  callId: string;
  mode: 'audio' | 'video';
  direction: 'incoming' | 'outgoing';
  muted: boolean;
  cameraOn: boolean;
  sharing: boolean;
  remoteVideoOn: boolean;
  connectedAt: number | null;
}

type ToastFn = (t: { kind: 'info' | 'success' | 'warning' | 'error'; title: string; detail?: string }) => void;

interface RtcPayload {
  t: 'rtc';
  kind: 'invite' | 'accept' | 'decline' | 'busy' | 'end' | 'description' | 'ice' | 'media';
  callId: string;
  mode?: 'audio' | 'video';
  description?: RTCSessionDescriptionInit;
  candidate?: RTCIceCandidateInit;
  videoOn?: boolean;
  screenOn?: boolean;
  reason?: string;
}

interface UseCallOptions {
  socket: Socket | null;
  pairKey: CryptoKey | null;
  myUserId: string;
  partner: Member | null;
  partnerOnline: boolean;
  toast: ToastFn;
}

const DEFAULT_ICE: RTCIceServer[] = [
  { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] },
];

function clearTimer(ref: MutableRefObject<number | null>) {
  if (ref.current !== null) {
    window.clearTimeout(ref.current);
    ref.current = null;
  }
}

function mediaErrorMessage(err: unknown, forScreen = false): string {
  const name = (err as { name?: string })?.name || '';
  if (forScreen) {
    if (name === 'NotAllowedError' || name === 'AbortError') return 'Screen sharing was cancelled';
    if (name === 'NotFoundError') return 'No screen is available to share';
    if (name === 'NotReadableError') return 'The screen could not be captured right now';
    return 'Could not start screen sharing';
  }
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
    return 'Camera and microphone permission was denied';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return 'No microphone or camera was found';
  if (name === 'NotReadableError' || name === 'TrackStartError') return 'Your microphone or camera is busy in another app';
  return 'Could not access your microphone or camera';
}

async function acquireMedia(mode: 'audio' | 'video'): Promise<MediaStream> {
  return navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    video: mode === 'video'
      ? { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' }
      : false,
  });
}

export function useCall({ socket, pairKey, myUserId, partner, partnerOnline, toast }: UseCallOptions) {
  const [call, setCall] = useState<CallState | null>(null);
  const [localPreview, setLocalPreview] = useState<MediaStream | null>(null);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);

  const localVideoRef = useRef<HTMLVideoElement>(null);
  const remoteVideoRef = useRef<HTMLVideoElement>(null);

  const callRef = useRef<CallState | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const audioTrackRef = useRef<MediaStreamTrack | null>(null);
  const cameraTrackRef = useRef<MediaStreamTrack | null>(null);
  const screenTrackRef = useRef<MediaStreamTrack | null>(null);
  const videoSenderRef = useRef<RTCRtpSender | null>(null);
  const remoteStreamRef = useRef<MediaStream | null>(null);
  const pendingCandidatesRef = useRef<RTCIceCandidateInit[]>([]);
  const makingOfferRef = useRef(false);
  const politeRef = useRef(false);
  const ignoreOfferRef = useRef(false);
  const acceptingRef = useRef(false);
  const ringStopRef = useRef<(() => void) | null>(null);
  const ringTimeoutRef = useRef<number | null>(null);
  const connectTimeoutRef = useRef<number | null>(null);
  const disconnectTimerRef = useRef<number | null>(null);
  const iceConfigRef = useRef<RTCIceServer[]>(DEFAULT_ICE);
  const iceLoadedRef = useRef(false);
  const iceFetchRef = useRef<Promise<void> | null>(null);
  const partnerRef = useRef<Member | null>(partner);
  const onlineRef = useRef(partnerOnline);

  partnerRef.current = partner;
  onlineRef.current = partnerOnline;

  const applyCall = useCallback((next: CallState | null) => {
    callRef.current = next;
    setCall(next);
  }, []);

  // Fetch ICE config (supports TURN via SOTTO_ICE_SERVERS on the server).
  // Retries on demand before each call so a transient failure at page load
  // never leaves the session stuck on STUN-only defaults.
  const loadIceConfig = useCallback(async () => {
    if (iceLoadedRef.current) return;
    if (!iceFetchRef.current) {
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), 8000);
      iceFetchRef.current = api<{ iceServers: RTCIceServer[] }>('/rtc-config', { signal: controller.signal })
        .then((res) => {
          if (Array.isArray(res.iceServers) && res.iceServers.length) {
            iceConfigRef.current = res.iceServers;
            iceLoadedRef.current = true;
          }
        })
        .catch(() => undefined)
        .finally(() => {
          window.clearTimeout(timer);
          iceFetchRef.current = null;
        });
    }
    await iceFetchRef.current;
  }, []);

  useEffect(() => {
    void loadIceConfig();
  }, [loadIceConfig]);

  const sendRtc = useCallback(async (payload: Omit<RtcPayload, 't'>) => {
    if (!socket || !pairKey || !socket.connected) return;
    try {
      const sealed = await sealSignal(pairKey, { t: 'rtc', ...payload });
      socket.emit('rtc', { payload: sealed });
    } catch {
      /* transient signaling errors are handled by timeouts */
    }
  }, [socket, pairKey]);

  const updatePreview = useCallback(() => {
    const active = screenTrackRef.current || cameraTrackRef.current;
    setLocalPreview(active ? new MediaStream([active]) : null);
  }, []);

  const cleanup = useCallback(() => {
    clearTimer(ringTimeoutRef);
    clearTimer(connectTimeoutRef);
    clearTimer(disconnectTimerRef);
    if (ringStopRef.current) {
      try { ringStopRef.current(); } catch { /* ignore */ }
      ringStopRef.current = null;
    }
    const pc = pcRef.current;
    pcRef.current = null;
    if (pc) {
      pc.onnegotiationneeded = null;
      pc.onicecandidate = null;
      pc.ontrack = null;
      pc.onconnectionstatechange = null;
      try { pc.getSenders().forEach((s) => { try { void s.replaceTrack(null); } catch { /* ignore */ } }); } catch { /* ignore */ }
      try { pc.close(); } catch { /* ignore */ }
    }
    for (const track of [audioTrackRef.current, cameraTrackRef.current, screenTrackRef.current]) {
      if (track) {
        try { track.onended = null; track.stop(); } catch { /* ignore */ }
      }
    }
    audioTrackRef.current = null;
    cameraTrackRef.current = null;
    screenTrackRef.current = null;
    videoSenderRef.current = null;
    pendingCandidatesRef.current = [];
    makingOfferRef.current = false;
    ignoreOfferRef.current = false;
    acceptingRef.current = false;
    const rs = remoteStreamRef.current;
    remoteStreamRef.current = null;
    if (rs) rs.getTracks().forEach((t) => { try { t.stop(); } catch { /* ignore */ } });
    setRemoteStream(null);
    setLocalPreview(null);
  }, []);

  const finishCall = useCallback((message?: string | null, connectedAt?: number | null, kind: 'info' | 'warning' | 'success' | 'error' = 'info') => {
    cleanup();
    applyCall(null);
    if (message) {
      const detail = connectedAt ? `Duration ${formatDuration((Date.now() - connectedAt) / 1000)}` : undefined;
      toast({ kind, title: message, detail });
    }
  }, [applyCall, cleanup, toast]);

  const flushCandidates = useCallback(async (pc: RTCPeerConnection) => {
    const queued = pendingCandidatesRef.current;
    pendingCandidatesRef.current = [];
    for (const candidate of queued) {
      try { await pc.addIceCandidate(candidate); } catch { /* stale candidate */ }
    }
  }, []);

  const createPeer = useCallback(async (callId: string, polite: boolean) => {
    const audio = audioTrackRef.current;
    if (!audio) throw new Error('NO_AUDIO');
    const pc = new RTCPeerConnection({ iceServers: iceConfigRef.current });
    pcRef.current = pc;
    politeRef.current = polite;
    const remote = new MediaStream();
    remoteStreamRef.current = remote;

    pc.ontrack = (ev) => {
      if (pcRef.current !== pc || !remoteStreamRef.current) return;
      try { remoteStreamRef.current.addTrack(ev.track); } catch { /* already added */ }
      setRemoteStream(new MediaStream(remoteStreamRef.current.getTracks()));
    };
    pc.onicecandidate = (ev) => {
      if (ev.candidate && pcRef.current === pc) {
        void sendRtc({ kind: 'ice', callId, candidate: ev.candidate.toJSON() });
      }
    };
    pc.onnegotiationneeded = async () => {
      if (pcRef.current !== pc) return;
      // Only the caller (impolite peer) creates the offer. The callee waits
      // for that offer and answers it, so the two sides never collide with
      // simultaneous offers (rollback is unreliable on some mobile browsers).
      if (politeRef.current) return;
      try {
        makingOfferRef.current = true;
        await pc.setLocalDescription();
        if (pc.localDescription && pcRef.current === pc) {
          await sendRtc({ kind: 'description', callId, description: pc.localDescription.toJSON() });
        }
      } catch (err) {
        console.warn('[sotto] negotiation failed', err);
      } finally {
        if (pcRef.current === pc) makingOfferRef.current = false;
      }
    };
    pc.onconnectionstatechange = () => {
      if (pcRef.current !== pc) return;
      const cur = callRef.current;
      if (!cur || cur.callId !== callId) return;
      const state = pc.connectionState;
      if (state === 'connected') {
        clearTimer(disconnectTimerRef);
        clearTimer(connectTimeoutRef);
        if (ringTimeoutRef.current !== null) {
          window.clearTimeout(ringTimeoutRef.current);
          ringTimeoutRef.current = null;
        }
        if (ringStopRef.current) { try { ringStopRef.current(); } catch { /* ignore */ } ringStopRef.current = null; }
        if (cur.phase !== 'active') {
          playConnect();
          applyCall({ ...cur, phase: 'active', connectedAt: Date.now() });
        }
      } else if (state === 'failed') {
        void sendRtc({ kind: 'end', callId, reason: 'connection' });
        finishCall(cur.connectedAt ? 'Call dropped' : 'Could not connect the call', cur.connectedAt);
      } else if (state === 'disconnected') {
        if (disconnectTimerRef.current === null) {
          disconnectTimerRef.current = window.setTimeout(() => {
            disconnectTimerRef.current = null;
            if (pcRef.current === pc && pc.connectionState === 'disconnected') {
              const latest = callRef.current;
              if (latest && latest.callId === callId) {
                void sendRtc({ kind: 'end', callId, reason: 'connection' });
                finishCall('Call ended — connection lost', latest.connectedAt);
              }
            }
          }, 5000);
        }
      }
    };

    // The caller creates the transceivers and the offer. The callee waits for
    // that offer and attaches its own tracks to the offered transceivers, so
    // there is never an offer collision and both sides send media.
    if (!polite) {
      pc.addTransceiver(audio, { direction: 'sendrecv' });
      const videoTransceiver = pc.addTransceiver('video', { direction: 'sendrecv' });
      videoSenderRef.current = videoTransceiver.sender;
      if (cameraTrackRef.current) {
        try { await videoTransceiver.sender.replaceTrack(cameraTrackRef.current); } catch { /* ignore */ }
      }
    }
  }, [applyCall, finishCall, sendRtc]);

  const notifyMedia = useCallback(() => {
    const cur = callRef.current;
    if (!cur) return;
    void sendRtc({
      kind: 'media',
      callId: cur.callId,
      videoOn: !!(cameraTrackRef.current || screenTrackRef.current),
      screenOn: !!screenTrackRef.current,
    });
  }, [sendRtc]);

  const stopScreenShareInternal = useCallback(async () => {
    const track = screenTrackRef.current;
    if (!track) return;
    screenTrackRef.current = null;
    track.onended = null;
    try { track.stop(); } catch { /* ignore */ }
    try { await videoSenderRef.current?.replaceTrack(cameraTrackRef.current ?? null); } catch { /* ignore */ }
    updatePreview();
    const cur = callRef.current;
    if (cur) {
      applyCall({ ...cur, sharing: false, cameraOn: !!cameraTrackRef.current });
      notifyMedia();
    }
  }, [applyCall, notifyMedia, updatePreview]);

  const handleDescription = useCallback(async (callId: string, description: RTCSessionDescriptionInit) => {
    const pc = pcRef.current;
    if (!pc || pcRef.current !== pc) return;
    const offerCollision = description.type === 'offer' && (makingOfferRef.current || pc.signalingState !== 'stable');
    ignoreOfferRef.current = !politeRef.current && offerCollision;
    if (ignoreOfferRef.current) return;
    try {
      if (offerCollision) {
        await Promise.all([
          pc.setLocalDescription({ type: 'rollback' }),
          pc.setRemoteDescription(description),
        ]);
      } else {
        await pc.setRemoteDescription(description);
      }
      await flushCandidates(pc);
      if (description.type === 'offer' && pcRef.current === pc) {
        // Callee: wire local audio/camera/screen tracks into the transceivers
        // created by the caller's offer before answering so both sides send.
        if (politeRef.current) {
          for (const tr of pc.getTransceivers()) {
            const kind = tr.receiver.track?.kind;
            if (kind === 'audio' && audioTrackRef.current) {
              tr.direction = 'sendrecv';
              try { await tr.sender.replaceTrack(audioTrackRef.current); } catch { /* ignore */ }
            } else if (kind === 'video') {
              tr.direction = 'sendrecv';
              if (!videoSenderRef.current) videoSenderRef.current = tr.sender;
              const localVideo = screenTrackRef.current ?? cameraTrackRef.current ?? null;
              try { await tr.sender.replaceTrack(localVideo); } catch { /* ignore */ }
            }
          }
        }
        await pc.setLocalDescription();
        if (pc.localDescription && pcRef.current === pc) {
          await sendRtc({ kind: 'description', callId, description: pc.localDescription.toJSON() });
        }
      }
    } catch (err) {
      console.warn('[sotto] description handling failed', err);
    }
  }, [flushCandidates, sendRtc]);

  const handleIce = useCallback(async (callId: string, candidate: RTCIceCandidateInit | undefined) => {
    if (!candidate) return;
    const pc = pcRef.current;
    if (!pc) return;
    const cur = callRef.current;
    if (!cur || cur.callId !== callId) return;
    if (pc.remoteDescription) {
      try { await pc.addIceCandidate(candidate); } catch { /* ignore */ }
    } else {
      pendingCandidatesRef.current.push(candidate);
    }
  }, []);

  const handleRtc = useCallback(async (data: RtcPayload) => {
    const cur = callRef.current;
    const partnerName = displayName(partnerRef.current?.username || 'They');

    switch (data.kind) {
      case 'invite': {
        if (!data.callId) return;
        const mode: 'audio' | 'video' = data.mode === 'video' ? 'video' : 'audio';
        if (cur) {
          if (cur.phase === 'outgoing' && cur.callId !== data.callId) {
            if (myUserId < (partnerRef.current?.id || '')) {
              void sendRtc({ kind: 'busy', callId: data.callId });
              return;
            }
            // Lost the call collision: drop our outgoing attempt and take theirs.
            void sendRtc({ kind: 'end', callId: cur.callId, reason: 'glare' });
            cleanup();
            applyCall(null);
          } else {
            void sendRtc({ kind: 'busy', callId: data.callId });
            return;
          }
        }
        ringStopRef.current?.();
        ringStopRef.current = startRingtone();
        applyCall({
          phase: 'incoming',
          callId: data.callId,
          mode,
          direction: 'incoming',
          muted: false,
          cameraOn: mode === 'video',
          sharing: false,
          remoteVideoOn: mode === 'video',
          connectedAt: null,
        });
        clearTimer(ringTimeoutRef);
        ringTimeoutRef.current = window.setTimeout(() => {
          ringTimeoutRef.current = null;
          const latest = callRef.current;
          if (latest && latest.callId === data.callId && latest.phase === 'incoming') {
            void sendRtc({ kind: 'decline', callId: data.callId, reason: 'missed' });
            finishCall(`Missed call from ${partnerName}`, null, 'warning');
          }
        }, 35_000);
        return;
      }
      case 'accept': {
        if (!cur || cur.callId !== data.callId || cur.phase !== 'outgoing') return;
        clearTimer(ringTimeoutRef);
        if (ringStopRef.current) { try { ringStopRef.current(); } catch { /* ignore */ } ringStopRef.current = null; }
        applyCall({ ...cur, phase: 'connecting' });
        try {
          await loadIceConfig();
          await createPeer(cur.callId, false);
          connectTimeoutRef.current = window.setTimeout(() => {
            connectTimeoutRef.current = null;
            const latest = callRef.current;
            if (latest && latest.callId === data.callId && latest.phase === 'connecting') {
              void sendRtc({ kind: 'end', callId: data.callId, reason: 'timeout' });
              finishCall('Could not connect the call', null, 'warning');
            }
          }, 25_000);
        } catch {
          void sendRtc({ kind: 'end', callId: data.callId, reason: 'connection' });
          finishCall('Could not start the call', null, 'error');
        }
        return;
      }
      case 'decline':
      case 'busy':
      case 'end': {
        if (!cur || cur.callId !== data.callId) return;
        if (data.kind === 'decline') {
          finishCall(cur.phase === 'outgoing' ? `${partnerName} declined the call` : 'Call ended', cur.connectedAt, 'info');
        } else if (data.kind === 'busy') {
          finishCall(`${partnerName} is on another call`, null, 'info');
        } else {
          const label = cur.phase === 'active' ? 'Call ended' : cur.phase === 'incoming' ? 'Call cancelled' : cur.connectedAt ? 'Call ended' : 'Call cancelled';
          finishCall(label, cur.connectedAt, 'info');
        }
        return;
      }
      case 'description': {
        if (!cur || cur.callId !== data.callId || !data.description) return;
        await handleDescription(data.callId, data.description);
        return;
      }
      case 'ice': {
        if (!cur || cur.callId !== data.callId) return;
        await handleIce(data.callId, data.candidate);
        return;
      }
      case 'media': {
        if (!cur || cur.callId !== data.callId) return;
        if (typeof data.videoOn === 'boolean') {
          const latest = callRef.current;
          if (latest && latest.callId === data.callId) {
            applyCall({ ...latest, remoteVideoOn: data.videoOn });
          }
        }
        return;
      }
    }
  }, [applyCall, cleanup, createPeer, finishCall, handleDescription, handleIce, loadIceConfig, myUserId, sendRtc]);

  // Incoming encrypted RTC signals.
  useEffect(() => {
    if (!socket || !pairKey) return;
    const onRtc = async (msg: { payload?: SealedSignal }) => {
      if (!msg?.payload) return;
      const data = await openSignal<RtcPayload>(pairKey, msg.payload);
      if (data && data.t === 'rtc' && typeof data.callId === 'string') {
        void handleRtc(data);
      }
    };
    const onDisconnect = () => {
      if (callRef.current) finishCall('Call ended — connection lost', callRef.current.connectedAt, 'warning');
    };
    socket.on('rtc', onRtc);
    socket.on('disconnect', onDisconnect);
    return () => {
      socket.off('rtc', onRtc);
      socket.off('disconnect', onDisconnect);
    };
  }, [socket, pairKey, handleRtc, finishCall]);

  // Tear everything down if the component unmounts mid-call.
  useEffect(() => () => { cleanup(); }, [cleanup]);

  const startCall = useCallback(async (mode: 'audio' | 'video') => {
    if (callRef.current) return;
    const p = partnerRef.current;
    if (!p) return;
    if (!socket?.connected) {
      toast({ kind: 'warning', title: 'Still connecting', detail: 'Give it a second and try again.' });
      return;
    }
    if (!onlineRef.current) {
      toast({ kind: 'info', title: `${displayName(p.username)} is offline`, detail: 'Calls need both of you online.' });
      return;
    }
    try {
      void loadIceConfig();
      const stream = await acquireMedia(mode);
      if (callRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      const audio = stream.getAudioTracks()[0];
      const video = stream.getVideoTracks()[0] || null;
      if (!audio) {
        stream.getTracks().forEach((t) => t.stop());
        throw new Error('NO_AUDIO');
      }
      audioTrackRef.current = audio;
      if (mode === 'video' && video) {
        cameraTrackRef.current = video;
      } else if (video) {
        video.stop();
      }
      const callId = globalThis.crypto.randomUUID();
      applyCall({
        phase: 'outgoing',
        callId,
        mode,
        direction: 'outgoing',
        muted: false,
        cameraOn: !!cameraTrackRef.current,
        sharing: false,
        remoteVideoOn: mode === 'video',
        connectedAt: null,
      });
      updatePreview();
      ringStopRef.current = startRingback();
      void sendRtc({ kind: 'invite', callId, mode });
      ringTimeoutRef.current = window.setTimeout(() => {
        ringTimeoutRef.current = null;
        const latest = callRef.current;
        if (latest && latest.callId === callId && latest.phase === 'outgoing') {
          void sendRtc({ kind: 'end', callId, reason: 'timeout' });
          finishCall('No answer', null, 'info');
        }
      }, 35_000);
    } catch (err) {
      cleanup();
      applyCall(null);
      toast({
        kind: 'error',
        title: (err as Error)?.message === 'NO_AUDIO' ? 'No microphone was found' : mediaErrorMessage(err),
        detail: mode === 'video' ? 'Allow microphone and camera access, then try again.' : 'Allow microphone access, then try again.',
      });
    }
  }, [applyCall, cleanup, finishCall, loadIceConfig, sendRtc, socket, toast, updatePreview]);

  const acceptCall = useCallback(async () => {
    const cur = callRef.current;
    if (!cur || cur.phase !== 'incoming' || acceptingRef.current) return;
    acceptingRef.current = true;
    clearTimer(ringTimeoutRef);
    if (ringStopRef.current) { try { ringStopRef.current(); } catch { /* ignore */ } ringStopRef.current = null; }
    try {
      const stream = await acquireMedia(cur.mode);
      const audio = stream.getAudioTracks()[0];
      const video = stream.getVideoTracks()[0] || null;
      if (!audio) {
        stream.getTracks().forEach((t) => t.stop());
        throw new Error('NO_AUDIO');
      }
      const latest = callRef.current;
      if (!latest || latest.callId !== cur.callId || latest.phase !== 'incoming') {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      audioTrackRef.current = audio;
      if (cur.mode === 'video' && video) cameraTrackRef.current = video;
      else if (video) video.stop();
      applyCall({ ...latest, phase: 'connecting', cameraOn: !!cameraTrackRef.current });
      updatePreview();
      await loadIceConfig();
      await createPeer(cur.callId, true);
      await sendRtc({ kind: 'accept', callId: cur.callId });
      notifyMedia();
      clearTimer(connectTimeoutRef);
      connectTimeoutRef.current = window.setTimeout(() => {
        connectTimeoutRef.current = null;
        const c = callRef.current;
        if (c && c.callId === cur.callId && c.phase === 'connecting') {
          void sendRtc({ kind: 'end', callId: cur.callId, reason: 'timeout' });
          finishCall('Could not connect the call', null, 'warning');
        }
      }, 25_000);
    } catch (err) {
      acceptingRef.current = false;
      void sendRtc({ kind: 'decline', callId: cur.callId, reason: 'error' });
      cleanup();
      applyCall(null);
      toast({
        kind: 'error',
        title: (err as Error)?.message === 'NO_AUDIO' ? 'No microphone was found' : mediaErrorMessage(err),
        detail: 'Allow microphone and camera access to take the call.',
      });
    } finally {
      acceptingRef.current = false;
    }
  }, [applyCall, cleanup, createPeer, finishCall, loadIceConfig, notifyMedia, sendRtc, toast, updatePreview]);

  const declineCall = useCallback(() => {
    const cur = callRef.current;
    if (!cur) return;
    if (cur.phase === 'incoming' || cur.phase === 'outgoing') {
      void sendRtc({ kind: cur.phase === 'incoming' ? 'decline' : 'end', callId: cur.callId });
    } else {
      void sendRtc({ kind: 'end', callId: cur.callId });
    }
    cleanup();
    applyCall(null);
  }, [applyCall, cleanup, sendRtc]);

  const endCall = useCallback(() => {
    const cur = callRef.current;
    if (!cur) return;
    const connectedAt = cur.connectedAt;
    const wasActive = cur.phase === 'active' || !!connectedAt;
    if (cur.phase === 'incoming') {
      void sendRtc({ kind: 'decline', callId: cur.callId });
      cleanup();
      applyCall(null);
      return;
    }
    void sendRtc({ kind: 'end', callId: cur.callId });
    finishCall(wasActive ? 'Call ended' : 'Call cancelled', connectedAt, 'info');
  }, [applyCall, cleanup, finishCall, sendRtc]);

  const toggleMute = useCallback(() => {
    const cur = callRef.current;
    const track = audioTrackRef.current;
    if (!cur || !track) return;
    track.enabled = !track.enabled;
    applyCall({ ...cur, muted: !track.enabled });
  }, [applyCall]);

  const toggleCamera = useCallback(async () => {
    const cur = callRef.current;
    if (!cur || !pcRef.current) return;
    if (screenTrackRef.current) {
      toast({ kind: 'info', title: 'Stop sharing first', detail: 'Your camera returns when screen sharing ends.' });
      return;
    }
    if (cameraTrackRef.current) {
      try { cameraTrackRef.current.stop(); } catch { /* ignore */ }
      cameraTrackRef.current = null;
    } else {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' },
          audio: false,
        });
        const latest = callRef.current;
        if (!latest || !pcRef.current) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        cameraTrackRef.current = stream.getVideoTracks()[0] || null;
      } catch (err) {
        toast({ kind: 'error', title: mediaErrorMessage(err) });
        return;
      }
    }
    const latest = callRef.current;
    if (!latest) {
      cameraTrackRef.current?.stop();
      cameraTrackRef.current = null;
      return;
    }
    try { await videoSenderRef.current?.replaceTrack(screenTrackRef.current ?? cameraTrackRef.current ?? null); } catch { /* ignore */ }
    updatePreview();
    applyCall({ ...latest, cameraOn: !!cameraTrackRef.current });
    notifyMedia();
  }, [applyCall, notifyMedia, toast, updatePreview]);

  const toggleScreenShare = useCallback(async () => {
    const cur = callRef.current;
    if (!cur || !pcRef.current) return;
    if (screenTrackRef.current) {
      await stopScreenShareInternal();
      return;
    }
    if (!videoSenderRef.current) {
      toast({ kind: 'info', title: 'Hang on a moment', detail: 'You can share your screen as soon as the call is ready.' });
      return;
    }
    if (!navigator.mediaDevices?.getDisplayMedia) {
      toast({ kind: 'warning', title: 'Screen sharing is not supported in this browser' });
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      const track = stream.getVideoTracks()[0];
      const latest = callRef.current;
      if (!track || !latest || latest.callId !== cur.callId || !videoSenderRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      screenTrackRef.current = track;
      track.onended = () => {
        const c = callRef.current;
        if (c && screenTrackRef.current === track) void stopScreenShareInternal();
      };
      await videoSenderRef.current.replaceTrack(track);
      updatePreview();
      applyCall({ ...latest, sharing: true, cameraOn: !!cameraTrackRef.current });
      notifyMedia();
      toast({ kind: 'info', title: 'Screen sharing is live', detail: 'Messages stay shielded while you share.' });
    } catch (err) {
      const name = (err as Error)?.name;
      if (name !== 'NotAllowedError' && name !== 'AbortError') {
        toast({ kind: 'error', title: mediaErrorMessage(err, true) });
      }
    }
  }, [applyCall, notifyMedia, stopScreenShareInternal, toast, updatePreview]);

  return {
    call,
    localPreview,
    remoteStream,
    localVideoRef,
    remoteVideoRef,
    startCall,
    acceptCall,
    declineCall,
    endCall,
    toggleMute,
    toggleCamera,
    toggleScreenShare,
  };
}

export type UseCallReturn = ReturnType<typeof useCall>;
export type { RefObject };
