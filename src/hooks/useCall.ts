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
  remoteVideoOn: boolean;
  connectedAt: number | null;
  reconnecting: boolean;
}

type ToastFn = (t: { kind: 'info' | 'success' | 'warning' | 'error'; title: string; detail?: string }) => void;

interface RtcPayload {
  t: 'rtc';
  kind: 'invite' | 'accept' | 'decline' | 'busy' | 'end' | 'description' | 'ice' | 'media' | 'restart';
  callId: string;
  mode?: 'audio' | 'video';
  description?: RTCSessionDescriptionInit;
  candidate?: RTCIceCandidateInit;
  videoOn?: boolean;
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

function mediaErrorMessage(err: unknown): string {
  const name = (err as { name?: string })?.name || '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
    return 'Camera and microphone permission was denied';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return 'No microphone or camera was found';
  if (name === 'NotReadableError' || name === 'TrackStartError') return 'Your microphone or camera is busy in another app';
  return 'Could not access your microphone or camera';
}

type FacingMode = 'user' | 'environment';

// Ask for the sharpest camera feed the device can deliver. "ideal" falls back
// gracefully on cameras that top out at 720p or 4:3.
function videoConstraints(facingMode: FacingMode = 'user'): MediaTrackConstraints {
  return {
    width: { ideal: 1920 },
    height: { ideal: 1080 },
    frameRate: { ideal: 30, max: 30 },
    facingMode: { ideal: facingMode },
  };
}

function prepareCameraTrack(track: MediaStreamTrack | null): MediaStreamTrack | null {
  if (!track) return null;
  try { track.contentHint = 'motion'; } catch { /* not supported */ }
  return track;
}

// Give the encoder a high ceiling so good connections carry crisp full-HD
// detail, while "balanced" degradation lets WebRTC trade resolution for frame
// rate on tight mobile uplinks so the remote video keeps moving instead of
// freezing at a sharp but stalled frame.
const VIDEO_MAX_BITRATE = 8_000_000;
async function tuneVideoSender(sender: RTCRtpSender | null): Promise<void> {
  if (!sender) return;
  try {
    const params = sender.getParameters();
    if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
    const enc = params.encodings[0];
    enc.maxBitrate = VIDEO_MAX_BITRATE;
    enc.maxFramerate = 30;
    enc.scaleResolutionDownBy = 1;
    params.degradationPreference = 'balanced';
    await sender.setParameters(params);
  } catch {
    try {
      const params = sender.getParameters();
      if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
      const enc = params.encodings[0];
      enc.maxBitrate = VIDEO_MAX_BITRATE;
      enc.maxFramerate = 30;
      await sender.setParameters(params);
    } catch {
      /* browser does not allow tuning this sender — keep default encoding */
    }
  }
}

async function acquireMedia(mode: 'audio' | 'video', facingMode: FacingMode = 'user'): Promise<MediaStream> {
  return navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    video: mode === 'video' ? videoConstraints(facingMode) : false,
  });
}

export function useCall({ socket, pairKey, myUserId, partner, partnerOnline, toast }: UseCallOptions) {
  const [call, setCall] = useState<CallState | null>(null);
  const [localPreview, setLocalPreview] = useState<MediaStream | null>(null);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  // Bumped whenever the remote track list or mute state changes so the
  // overlay can re-assert playback without replacing the stream object.
  const [remoteTrackTick, setRemoteTrackTick] = useState(0);
  const [canSwitchCamera, setCanSwitchCamera] = useState(false);

  const localVideoRef = useRef<HTMLVideoElement>(null);
  const remoteVideoRef = useRef<HTMLVideoElement>(null);

  const callRef = useRef<CallState | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const audioTrackRef = useRef<MediaStreamTrack | null>(null);
  const cameraTrackRef = useRef<MediaStreamTrack | null>(null);
  const videoSenderRef = useRef<RTCRtpSender | null>(null);
  const remoteStreamRef = useRef<MediaStream | null>(null);
  const pendingCandidatesRef = useRef<RTCIceCandidateInit[]>([]);
  const makingOfferRef = useRef(false);
  const politeRef = useRef(false);
  const ignoreOfferRef = useRef(false);
  const acceptingRef = useRef(false);
  const switchingCameraRef = useRef(false);
  const facingModeRef = useRef<FacingMode>('user');
  const ringStopRef = useRef<(() => void) | null>(null);
  const ringTimeoutRef = useRef<number | null>(null);
  const connectTimeoutRef = useRef<number | null>(null);
  const disconnectTimerRef = useRef<number | null>(null);
  const lastRestartRef = useRef(0);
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
    const active = cameraTrackRef.current;
    setLocalPreview(active ? new MediaStream([active]) : null);
  }, []);

  const refreshCameraCount = useCallback(async () => {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      setCanSwitchCamera(devices.filter((d) => d.kind === 'videoinput').length > 1);
    } catch {
      setCanSwitchCamera(false);
    }
  }, []);

  useEffect(() => {
    void refreshCameraCount();
    const media = navigator.mediaDevices;
    if (!media?.addEventListener) return undefined;
    const onChange = () => { void refreshCameraCount(); };
    media.addEventListener('devicechange', onChange);
    return () => media.removeEventListener('devicechange', onChange);
  }, [refreshCameraCount]);

  const cleanup = useCallback(() => {
    clearTimer(ringTimeoutRef);
    clearTimer(connectTimeoutRef);
    clearTimer(disconnectTimerRef);
    lastRestartRef.current = 0;
    facingModeRef.current = 'user';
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
    for (const track of [audioTrackRef.current, cameraTrackRef.current]) {
      if (track) {
        try { track.onended = null; track.stop(); } catch { /* ignore */ }
      }
    }
    audioTrackRef.current = null;
    cameraTrackRef.current = null;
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
    // One stable MediaStream for the whole call. New tracks are added to it
    // in place so the <video> never has its srcObject swapped mid-call (which
    // pauses playback and shows a frozen frame on mobile browsers).
    const remote = new MediaStream();
    remoteStreamRef.current = remote;
    setRemoteStream(remote);

    pc.ontrack = (ev) => {
      if (pcRef.current !== pc || remoteStreamRef.current !== remote) return;
      try {
        if (!remote.getTracks().some((t) => t.id === ev.track.id)) remote.addTrack(ev.track);
      } catch { /* already added */ }
      try {
        ev.track.addEventListener('unmute', () => setRemoteTrackTick((n) => n + 1));
      } catch { /* ignore */ }
      setRemoteTrackTick((n) => n + 1);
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
        await tuneVideoSender(videoSenderRef.current);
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
        lastRestartRef.current = 0;
        if (ringTimeoutRef.current !== null) {
          window.clearTimeout(ringTimeoutRef.current);
          ringTimeoutRef.current = null;
        }
        if (ringStopRef.current) { try { ringStopRef.current(); } catch { /* ignore */ } ringStopRef.current = null; }
        if (cur.phase !== 'active') {
          playConnect();
          applyCall({ ...cur, phase: 'active', connectedAt: Date.now(), reconnecting: false });
        } else if (cur.reconnecting) {
          applyCall({ ...cur, reconnecting: false });
        }
      } else if (state === 'failed' || state === 'disconnected') {
        if (cur.phase !== 'active' && cur.phase !== 'connecting') return;
        if (cur.phase === 'active' && !cur.reconnecting) {
          applyCall({ ...cur, reconnecting: true });
        }
        // Try to recover before giving up: the caller renegotiates with an ICE
        // restart; the callee asks the caller to restart over the sealed
        // signaling channel. Covers mobile network switches and NAT rebinds.
        const now = Date.now();
        if (now - lastRestartRef.current > 3000) {
          lastRestartRef.current = now;
          if (politeRef.current) {
            void sendRtc({ kind: 'restart', callId });
          } else {
            try { pc.restartIce(); } catch { /* ignore */ }
          }
        }
        if (disconnectTimerRef.current === null) {
          disconnectTimerRef.current = window.setTimeout(() => {
            disconnectTimerRef.current = null;
            if (pcRef.current === pc && pc.connectionState !== 'connected') {
              const latest = callRef.current;
              if (latest && latest.callId === callId) {
                void sendRtc({ kind: 'end', callId, reason: 'connection' });
                const label = latest.connectedAt ? 'Call ended — connection lost' : 'Could not connect the call';
                finishCall(label, latest.connectedAt, latest.connectedAt ? 'warning' : 'info');
              }
            }
          }, cur.connectedAt ? 10_000 : 6_000);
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
      await tuneVideoSender(videoTransceiver.sender);
    }
  }, [applyCall, finishCall, sendRtc]);

  const notifyMedia = useCallback(() => {
    const cur = callRef.current;
    if (!cur) return;
    void sendRtc({
      kind: 'media',
      callId: cur.callId,
      videoOn: !!cameraTrackRef.current,
    });
  }, [sendRtc]);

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
        // Callee: wire local audio/camera tracks into the transceivers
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
              const localVideo = cameraTrackRef.current ?? null;
              try { await tr.sender.replaceTrack(localVideo); } catch { /* ignore */ }
            }
          }
        }
        await pc.setLocalDescription();
        await tuneVideoSender(videoSenderRef.current);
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
          remoteVideoOn: mode === 'video',
          connectedAt: null,
          reconnecting: false,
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
      case 'restart': {
        if (!cur || cur.callId !== data.callId) return;
        const pc = pcRef.current;
        if (!pc || politeRef.current) return;
        try { pc.restartIce(); } catch { /* ignore */ }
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
      const cur = callRef.current;
      if (!cur) return;
      // An active call runs peer-to-peer: a brief signaling drop must not kill
      // live media. Ringing/connecting calls still need signaling to proceed.
      if (cur.phase !== 'active') {
        finishCall('Call ended — connection lost', cur.connectedAt, 'warning');
      }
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
        cameraTrackRef.current = prepareCameraTrack(video);
        void refreshCameraCount();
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
        remoteVideoOn: mode === 'video',
        connectedAt: null,
        reconnecting: false,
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
  }, [applyCall, cleanup, finishCall, loadIceConfig, refreshCameraCount, sendRtc, socket, toast, updatePreview]);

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
      if (cur.mode === 'video' && video) {
        cameraTrackRef.current = prepareCameraTrack(video);
        void refreshCameraCount();
      } else if (video) {
        video.stop();
      }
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
  }, [applyCall, cleanup, createPeer, finishCall, loadIceConfig, notifyMedia, refreshCameraCount, sendRtc, toast, updatePreview]);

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
    if (cameraTrackRef.current) {
      try { cameraTrackRef.current.stop(); } catch { /* ignore */ }
      cameraTrackRef.current = null;
    } else {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: videoConstraints(facingModeRef.current),
          audio: false,
        });
        const latest = callRef.current;
        if (!latest || !pcRef.current) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        cameraTrackRef.current = prepareCameraTrack(stream.getVideoTracks()[0] || null);
        void refreshCameraCount();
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
    try { await videoSenderRef.current?.replaceTrack(cameraTrackRef.current ?? null); } catch { /* ignore */ }
    await tuneVideoSender(videoSenderRef.current);
    updatePreview();
    applyCall({ ...latest, cameraOn: !!cameraTrackRef.current });
    notifyMedia();
  }, [applyCall, notifyMedia, refreshCameraCount, toast, updatePreview]);

  const switchCamera = useCallback(async () => {
    const cur = callRef.current;
    if (!cur || !pcRef.current || !cameraTrackRef.current || switchingCameraRef.current) return;
    switchingCameraRef.current = true;
    const nextMode: FacingMode = facingModeRef.current === 'user' ? 'environment' : 'user';
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: videoConstraints(nextMode),
        audio: false,
      });
      const nextTrack = prepareCameraTrack(stream.getVideoTracks()[0] || null);
      const latest = callRef.current;
      if (!nextTrack || !latest || !pcRef.current || latest.callId !== cur.callId) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      const previous = cameraTrackRef.current;
      facingModeRef.current = nextMode;
      cameraTrackRef.current = nextTrack;
      try { await videoSenderRef.current?.replaceTrack(nextTrack); } catch { /* ignore */ }
      try { previous?.stop(); } catch { /* ignore */ }
      await tuneVideoSender(videoSenderRef.current);
      updatePreview();
    } catch (err) {
      const name = (err as { name?: string })?.name || '';
      if (name === 'NotFoundError' || name === 'OverconstrainedError') {
        toast({ kind: 'info', title: nextMode === 'environment' ? 'No rear camera available' : 'No front camera available' });
      } else if (name !== 'NotAllowedError' && name !== 'PermissionDeniedError') {
        toast({ kind: 'error', title: mediaErrorMessage(err) });
      }
    } finally {
      switchingCameraRef.current = false;
    }
  }, [toast, updatePreview]);

  return {
    call,
    localPreview,
    remoteStream,
    remoteTrackTick,
    localVideoRef,
    remoteVideoRef,
    canSwitchCamera,
    startCall,
    acceptCall,
    declineCall,
    endCall,
    toggleMute,
    toggleCamera,
    switchCamera,
  };
}

export type UseCallReturn = ReturnType<typeof useCall>;
export type { RefObject };
