import { useEffect, useMemo, useState } from 'react';
import {
  LoaderCircle, Mic, MicOff, MonitorOff, MonitorUp, Phone, PhoneOff, ShieldCheck, Video, VideoOff,
} from 'lucide-react';
import { avatarGradient, displayName, formatDuration, initialOf } from '../lib/format';
import type { UseCallReturn } from '../hooks/useCall';
import type { Member } from '../types';
import { BrandMark } from './BrandMark';

interface CallOverlayProps {
  callApi: UseCallReturn;
  partner: Member;
  meUsername: string;
}

export function CallOverlay({ callApi, partner, meUsername }: CallOverlayProps) {
  const { call, localPreview, remoteStream, localVideoRef, remoteVideoRef } = callApi;
  const [seconds, setSeconds] = useState(0);
  const [gradA, gradB] = useMemo(() => avatarGradient(partner.username), [partner.username]);
  const [myGradA, myGradB] = useMemo(() => avatarGradient(meUsername), [meUsername]);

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

  // Local camera / screen preview.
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
            <div className="avatar call-avatar" style={{ background: `linear-gradient(140deg, ${gradA}, ${gradB})` }}>
              {initialOf(partner.username)}
            </div>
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
                <div className="avatar call-avatar call-avatar--inner" style={{ background: `linear-gradient(140deg, ${gradA}, ${gradB})` }}>
                  {initialOf(partner.username)}
                </div>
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
              <span>{call.remoteVideoOn ? 'Camera or screen' : 'Voice'} · {formatDuration(seconds)}</span>
            </div>
          )}

          {call.sharing && (
            <div className="call-sharing-banner">
              <MonitorUp size={15} /> <span>You&apos;re sharing your screen — messages are shielded</span>
            </div>
          )}

          <div className={`call-pip ${call.sharing ? 'call-pip--sharing' : ''} ${localPreview ? 'is-on' : ''}`}>
            <video
              ref={localVideoRef}
              className={`call-local-video ${call.sharing ? 'is-sharing' : ''}`}
              autoPlay
              playsInline
              muted
            />
            {!localPreview && (
              <div className="avatar call-pip-avatar" style={{ background: `linear-gradient(140deg, ${myGradA}, ${myGradB})` }}>
                {initialOf(meUsername)}
              </div>
            )}
            <span className="call-pip-label">{call.sharing ? 'Your screen' : call.cameraOn ? 'You' : 'You · camera off'}</span>
          </div>

          <div className="call-controls" role="group" aria-label="Call controls">
            <button
              className={`call-ctrl ${call.muted ? 'is-off' : ''}`}
              onClick={callApi.toggleMute}
              aria-pressed={call.muted}
              aria-label={call.muted ? 'Unmute microphone' : 'Mute microphone'}
              title={call.muted ? 'Unmute' : 'Mute'}
            >
              {call.muted ? <MicOff size={21} /> : <Mic size={21} />}
              <span>{call.muted ? 'Unmute' : 'Mute'}</span>
            </button>
            <button
              className={`call-ctrl ${call.cameraOn && !call.sharing ? 'is-on' : ''}`}
              onClick={() => void callApi.toggleCamera()}
              aria-pressed={call.cameraOn}
              aria-label={call.cameraOn ? 'Turn camera off' : 'Turn camera on'}
              title={call.cameraOn ? 'Camera off' : 'Camera on'}
            >
              {call.cameraOn && !call.sharing ? <Video size={21} /> : <VideoOff size={21} />}
              <span>{call.cameraOn || call.sharing ? 'Camera off' : 'Camera on'}</span>
            </button>
            <button
              className={`call-ctrl ${call.sharing ? 'is-on' : ''}`}
              onClick={() => void callApi.toggleScreenShare()}
              aria-pressed={call.sharing}
              aria-label={call.sharing ? 'Stop sharing screen' : 'Share screen'}
              title={call.sharing ? 'Stop sharing' : 'Share screen'}
            >
              {call.sharing ? <MonitorOff size={21} /> : <MonitorUp size={21} />}
              <span>{call.sharing ? 'Stop share' : 'Share'}</span>
            </button>
            <button className="call-ctrl call-ctrl--end" onClick={callApi.endCall} aria-label="End call" title="End call">
              <PhoneOff size={22} />
              <span>End</span>
            </button>
          </div>
        </>
      )}
    </div>
  );
}
