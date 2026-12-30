import {
  useCallback, useEffect, useMemo, useRef, useState,
  type CSSProperties, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  LoaderCircle, Mic, MicOff, Phone, PhoneOff, ShieldCheck, SwitchCamera, Video, VideoOff, ZoomIn,
} from 'lucide-react';
import { avatarGradient, displayName, formatDuration } from '../lib/format';
import type { UseCallReturn } from '../hooks/useCall';
import type { Member } from '../types';
import { Avatar } from './Avatar';
import { BrandMark } from './BrandMark';

interface CallOverlayProps {
  callApi: UseCallReturn;
  partner: Member;
  meUsername: string;
  partnerAvatarUrl: string | null;
  myAvatarUrl: string | null;
}

// The first level crops slightly closer than raw camera framing (phone front
// cameras are wide-angle, so faces otherwise look distant); repeated taps zoom
// further and then return to the uncropped view.
const ZOOM_LEVELS = [1.12, 1.35, 1.65, 1] as const;

export function CallOverlay({ callApi, partner, meUsername, partnerAvatarUrl, myAvatarUrl }: CallOverlayProps) {
  const {
    call, localPreview, remoteStream, remoteTrackTick, localVideoRef, remoteVideoRef,
    canSwitchCamera, switchCamera,
  } = callApi;
  const [seconds, setSeconds] = useState(0);
  const [zoomIdx, setZoomIdx] = useState(0);
  const [needsPlaybackTap, setNeedsPlaybackTap] = useState(false);
  const lastTapRef = useRef(0);
  const [gradA, gradB] = useMemo(() => avatarGradient(partner.username), [partner.username]);

  useEffect(() => {
    if (!call?.connectedAt) {
      setSeconds(0);
      return;
    }
    const update = () => setSeconds(Math.floor((Date.now() - call.connectedAt!) / 1000));
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [call?.connectedAt]);

  useEffect(() => {
    setZoomIdx(0);
    setNeedsPlaybackTap(false);
    lastTapRef.current = 0;
  }, [call?.callId]);

  const attemptRemotePlay = useCallback(() => {
    const el = remoteVideoRef.current;
    if (!el || !el.srcObject) return;
    try {
      const p = el.play();
      if (p && typeof p.then === 'function') {
        void p.then(() => setNeedsPlaybackTap(false)).catch(() => {
          if (remoteVideoRef.current?.srcObject) setNeedsPlaybackTap(true);
        });
      }
    } catch {
      if (el.srcObject) setNeedsPlaybackTap(true);
    }
  }, [remoteVideoRef]);

  // Remote stream (also carries audio) lives on the always-mounted video
  // element. Tracks are added to the same stable MediaStream in place, so the
  // element is never torn down mid-call.
  useEffect(() => {
    const el = remoteVideoRef.current;
    if (!el) return;
    if (remoteStream) {
      if (el.srcObject !== remoteStream) el.srcObject = remoteStream;
      attemptRemotePlay();
    } else if (el.srcObject) {
      el.srcObject = null;
    }
  }, [remoteStream, remoteTrackTick, call?.remoteVideoOn, call?.phase, attemptRemotePlay, remoteVideoRef]);

  // Local camera preview.
  useEffect(() => {
    const el = localVideoRef.current;
    if (!el) return;
    if (el.srcObject !== localPreview) el.srcObject = localPreview;
    if (localPreview) {
      void el.play().catch(() => undefined);
    }
  }, [localPreview, call?.phase, localVideoRef]);

  // Mobile browsers pause or refuse unmuted playback after backgrounding,
  // network changes or an async accept. Re-assert playback on the next tap,
  // focus, visibility change or page restore instead of silently staying
  // frozen on a black/still frame.
  useEffect(() => {
    if (!call) return undefined;
    const resume = () => {
      const remote = remoteVideoRef.current;
      if (remote && remote.srcObject && (remote.paused || needsPlaybackTap)) attemptRemotePlay();
      const local = localVideoRef.current;
      if (local && local.srcObject && local.paused) void local.play().catch(() => undefined);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') resume();
    };
    window.addEventListener('focus', resume);
    window.addEventListener('pageshow', resume);
    window.addEventListener('pointerdown', resume, true);
    window.addEventListener('touchstart', resume, { capture: true, passive: true });
    window.addEventListener('keydown', resume, true);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('focus', resume);
      window.removeEventListener('pageshow', resume);
      window.removeEventListener('pointerdown', resume, true);
      window.removeEventListener('touchstart', resume, true);
      window.removeEventListener('keydown', resume, true);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [call, needsPlaybackTap, attemptRemotePlay, remoteVideoRef, localVideoRef]);

  // Escape declines/cancels a ringing or connecting call.
  useEffect(() => {
    if (!call) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (call.phase === 'incoming') callApi.declineCall();
      else if (call.phase === 'outgoing') callApi.endCall();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [call, callApi]);

  if (!call) return null;

  const partnerName = displayName(partner.username);
  const isVideo = call.mode === 'video';
  const phase = call.phase;
  const active = phase === 'active';
  const showRemoteVideo = active && call.remoteVideoOn;
  const zoom = ZOOM_LEVELS[zoomIdx] ?? 1;
  const cycleZoom = () => setZoomIdx((i) => (i + 1) % ZOOM_LEVELS.length);
  const zoomLabel = `${Number(zoom.toFixed(2))}×`;

  const isControlTarget = (target: EventTarget | null) =>
    target instanceof Element && !!target.closest('button, a, input, .call-pip');

  const handleOverlayDoubleClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (!showRemoteVideo || isControlTarget(e.target)) return;
    cycleZoom();
  };

  const handleOverlayPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!showRemoteVideo || e.pointerType === 'mouse' || isControlTarget(e.target)) return;
    const now = Date.now();
    if (now - lastTapRef.current < 300) {
      lastTapRef.current = 0;
      cycleZoom();
    } else {
      lastTapRef.current = now;
    }
  };

  return (
    <div
      className={`call-overlay call-overlay--${phase} ${isVideo ? 'call-overlay--video' : 'call-overlay--voice'} ${showRemoteVideo ? 'has-remote-video' : ''}`}
      style={{ '--call-zoom': String(zoom) } as CSSProperties}
      role="dialog"
      aria-modal="true"
      aria-label={`Call with ${partnerName}`}
      onDoubleClick={handleOverlayDoubleClick}
      onPointerDown={handleOverlayPointerDown}
    >
      <div className="call-backdrop" aria-hidden="true">
        <span className="call-blob call-blob--one" />
        <span className="call-blob call-blob--two" />
        {showRemoteVideo && (
          <div className="call-remote-blur" style={{ backgroundImage: `linear-gradient(140deg, ${gradA}, ${gradB})` }} />
        )}
      </div>

      {/* Always mounted so remote audio plays in every phase. */}
      <div className={`call-remote-stage ${showRemoteVideo ? 'is-visible' : ''}`}>
        <video
          ref={remoteVideoRef}
          className="call-remote-video"
          autoPlay
          playsInline
          disablePictureInPicture
          onLoadedMetadata={attemptRemotePlay}
          onCanPlay={attemptRemotePlay}
          onPlaying={() => setNeedsPlaybackTap(false)}
        />
      </div>

      <header className="call-topbar">
        <div className="brand-lockup brand-lockup--sm">
          <BrandMark size={30} />
          <span className="brand-word-name">sotto</span>
        </div>
        {active && (
          <div className="call-mobile-title" aria-hidden="true">
            <strong>{partnerName}</strong>
            <span>
              {call.reconnecting
                ? <><LoaderCircle size={11} className="spin" /> Reconnecting…</>
                : <><ShieldCheck size={11} /> {formatDuration(seconds)}</>}
            </span>
          </div>
        )}
        {active && (
          <div className="call-top-pills">
            {call.reconnecting ? (
              <span className="call-pill call-pill--warn">
                <LoaderCircle size={13} className="spin" /> Reconnecting…
              </span>
            ) : (
              <span className="call-pill"><ShieldCheck size={13} /> End-to-end encrypted media</span>
            )}
            <span className="call-timer">{formatDuration(seconds)}</span>
          </div>
        )}
      </header>

      {showRemoteVideo && (
        <button
          className="call-zoom-btn"
          onClick={cycleZoom}
          aria-label={`Zoom video (currently ${zoomLabel})`}
          title="Zoom video — or double-tap the video"
        >
          <ZoomIn size={15} />
          <span>{zoomLabel}</span>
        </button>
      )}

      {active && needsPlaybackTap && (
        <button className="call-tap-play" onClick={attemptRemotePlay}>
          <Video size={16} />
          <span>{showRemoteVideo ? 'Tap to resume video & sound' : 'Tap to enable sound'}</span>
        </button>
      )}

      {(phase === 'incoming' || phase === 'outgoing' || phase === 'connecting') && (
        <div className="call-ringing">
          <div className="call-avatar-stage">
            <span className="call-ripple call-ripple--1" />
            <span className="call-ripple call-ripple--2" />
            <span className="call-ripple call-ripple--3" />
            <Avatar username={partner.username} src={partnerAvatarUrl} className="call-avatar" decorative />
            {phase === 'connecting' && <span className="call-connecting-spinner"><LoaderCircle size={26} className="spin" /></span>}
          </div>
          <div className="call-eyebrow">
            {phase === 'incoming' ? (isVideo ? 'Incoming encrypted video call' : 'Incoming encrypted voice call')
              : phase === 'outgoing' ? (isVideo ? 'Video calling…' : 'Calling…')
                : 'Connecting securely…'}
          </div>
          <h2 className="call-name">{partnerName}</h2>
          <p className="call-sub">
            {phase === 'incoming' && 'Your call signal and media are sealed end to end.'}
            {phase === 'outgoing' && 'Ringing over an encrypted line.'}
            {phase === 'connecting' && 'Negotiating your private media channel.'}
          </p>

          <div className="call-actions">
            {phase === 'incoming' ? (
              <>
                <div className="call-action">
                  <button className="call-btn call-btn--decline" onClick={callApi.declineCall} aria-label="Decline call">
                    <PhoneOff size={26} />
                  </button>
                  <span>Decline</span>
                </div>
                <div className="call-action">
                  <button
                    className="call-btn call-btn--accept"
                    onClick={() => { attemptRemotePlay(); void callApi.acceptCall(); }}
                    aria-label="Accept call"
                  >
                    {isVideo ? <Video size={26} /> : <Phone size={26} />}
                  </button>
                  <span>Accept</span>
                </div>
              </>
            ) : (
              <div className="call-action">
                <button className="call-btn call-btn--decline" onClick={callApi.endCall} aria-label="Cancel call">
                  <PhoneOff size={26} />
                </button>
                <span>Cancel</span>
              </div>
            )}
          </div>
        </div>
      )}

      {active && (
        <>
          {!showRemoteVideo && (
            <div className="call-audio-stage">
              <div className="call-audio-orb" style={{ background: `radial-gradient(circle at 35% 30%, ${gradA}, ${gradB})` }}>
                <Avatar username={partner.username} src={partnerAvatarUrl} className="call-avatar call-avatar--inner" decorative />
                <span className="call-wave call-wave--1" />
                <span className="call-wave call-wave--2" />
                <span className="call-wave call-wave--3" />
              </div>
              <h2 className="call-name">{partnerName}</h2>
              <p className="call-sub call-sub--active">
                <ShieldCheck size={14} /> Encrypted {call.remoteVideoOn ? 'call' : isVideo ? 'video call' : 'voice call'} · {formatDuration(seconds)}
              </p>
              <div className="call-eq" aria-hidden="true">
                {Array.from({ length: 24 }).map((_, i) => <i key={i} style={{ animationDelay: `${(i % 7) * 0.11}s` }} />)}
              </div>
            </div>
          )}

          {showRemoteVideo && (
            <div className="call-remote-meta">
              <strong>{partnerName}</strong>
              <span>{call.remoteVideoOn ? 'Camera' : 'Voice'} · {formatDuration(seconds)}</span>
            </div>
          )}

          <div className={`call-pip ${localPreview ? 'is-on' : ''} ${call.mode === 'audio' && !call.cameraOn ? 'call-pip--idle' : ''}`}>
            <video
              ref={localVideoRef}
              className="call-local-video"
              autoPlay
              playsInline
              muted
              disablePictureInPicture
              onLoadedMetadata={() => {
                const el = localVideoRef.current;
                if (el) void el.play().catch(() => undefined);
              }}
            />
            {!localPreview && (
              <Avatar username={meUsername} src={myAvatarUrl} className="call-pip-avatar" decorative />
            )}
            <span className="call-pip-label">{call.cameraOn ? 'You' : 'You · camera off'}</span>
          </div>

          <div className="call-controls" role="group" aria-label="Call controls">
            <button
              className={`call-ctrl ${call.muted ? 'is-off' : ''}`}
              onClick={callApi.toggleMute}
              aria-pressed={call.muted}
              aria-label={call.muted ? 'Unmute microphone' : 'Mute microphone'}
              title={call.muted ? 'Unmute' : 'Mute'}
            >
              <span className="call-ctrl-icon">{call.muted ? <MicOff size={20} /> : <Mic size={20} />}</span>
              <span className="call-ctrl-label">{call.muted ? 'Unmute' : 'Mute'}</span>
            </button>
            <button
              className={`call-ctrl ${call.cameraOn ? 'is-on' : ''}`}
              onClick={() => void callApi.toggleCamera()}
              aria-pressed={call.cameraOn}
              aria-label={call.cameraOn ? 'Turn camera off' : 'Turn camera on'}
              title={call.cameraOn ? 'Camera off' : 'Camera on'}
            >
              <span className="call-ctrl-icon">{call.cameraOn ? <Video size={20} /> : <VideoOff size={20} />}</span>
              <span className="call-ctrl-label">{call.cameraOn ? 'Camera off' : 'Camera on'}</span>
            </button>
            {call.cameraOn && canSwitchCamera && (
              <button
                className="call-ctrl"
                onClick={() => void switchCamera()}
                aria-label="Switch camera"
                title="Switch camera"
              >
                <span className="call-ctrl-icon"><SwitchCamera size={20} /></span>
                <span className="call-ctrl-label">Flip</span>
              </button>
            )}
            <button
              className="call-ctrl call-ctrl--end"
              onClick={callApi.endCall}
              aria-label="End call"
              title="End call"
            >
              <span className="call-ctrl-icon"><PhoneOff size={21} /></span>
              <span className="call-ctrl-label">End</span>
            </button>
          </div>
        </>
      )}
    </div>
  );
}
