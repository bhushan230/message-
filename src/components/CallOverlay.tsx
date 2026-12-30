import { useEffect, useMemo, useState } from 'react';
import {
  LoaderCircle, Mic, MicOff, Phone, PhoneOff, ShieldCheck, Video, VideoOff,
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

export function CallOverlay({ callApi, partner, meUsername, partnerAvatarUrl, myAvatarUrl }: CallOverlayProps) {
  const { call, localPreview, remoteStream, localVideoRef, remoteVideoRef } = callApi;
  const [seconds, setSeconds] = useState(0);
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

  // Remote stream (also carries audio) lives on the always-mounted video element.
  useEffect(() => {
    const el = remoteVideoRef.current;
    if (!el) return;
    if (el.srcObject !== remoteStream) el.srcObject = remoteStream;
    if (remoteStream) void el.play().catch(() => undefined);
  }, [remoteStream, call?.remoteVideoOn, call?.phase, remoteVideoRef]);

  // Local camera preview.
  useEffect(() => {
    const el = localVideoRef.current;
    if (!el) return;
    if (el.srcObject !== localPreview) el.srcObject = localPreview;
    if (localPreview) void el.play().catch(() => undefined);
  }, [localPreview, call?.phase, localVideoRef]);

  // Escape declines/cancels a ringing or connecting call.
  useEffect(() => {
    if (!call) return;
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

  return (
    <div
      className={`call-overlay call-overlay--${phase} ${isVideo ? 'call-overlay--video' : 'call-overlay--voice'} ${showRemoteVideo ? 'has-remote-video' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label={`Call with ${partnerName}`}
    >
      <div className="call-backdrop" aria-hidden="true">
        <span className="call-blob call-blob--one" />
        <span className="call-blob call-blob--two" />
        {showRemoteVideo && (
          <div className="call-remote-blur" style={{ backgroundImage: `linear-gradient(140deg, ${gradA}, ${gradB})` }} />
        )}
      </div>

      {/* Always mounted so remote audio plays in every phase. */}
      <video
        ref={remoteVideoRef}
        className={`call-remote-video ${showRemoteVideo ? 'is-visible' : ''}`}
        autoPlay
        playsInline
      />

      <header className="call-topbar">
        <div className="brand-lockup brand-lockup--sm">
          <BrandMark size={30} />
          <span className="brand-word-name">sotto</span>
        </div>
        {active && (
          <div className="call-mobile-title" aria-hidden="true">
            <strong>{partnerName}</strong>
            <span><ShieldCheck size={11} /> {formatDuration(seconds)}</span>
          </div>
        )}
        {active && (
          <div className="call-top-pills">
            <span className="call-pill"><ShieldCheck size={13} /> End-to-end encrypted media</span>
            <span className="call-timer">{formatDuration(seconds)}</span>
          </div>
        )}
      </header>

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
                  <button className="call-btn call-btn--accept" onClick={() => void callApi.acceptCall()} aria-label="Accept call">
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
