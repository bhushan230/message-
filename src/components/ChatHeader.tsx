import { useMemo } from 'react';
import { LockKeyhole, Menu, Phone, ShieldCheck, Video } from 'lucide-react';
import { avatarGradient, displayName, initialOf } from '../lib/format';
import type { Member } from '../types';

interface ChatHeaderProps {
  partner: Member;
  online: boolean;
  connected: boolean;
  typing: boolean;
  secondsAgoLabel: string;
  onOpenMenu: () => void;
  onOpenSecurity: () => void;
  onAudioCall: () => void;
  onVideoCall: () => void;
  onLock: () => void;
}

export function ChatHeader({
  partner,
  online,
  connected,
  typing,
  secondsAgoLabel,
  onOpenMenu,
  onOpenSecurity,
  onAudioCall,
  onVideoCall,
  onLock,
}: ChatHeaderProps) {
  const [gradA, gradB] = useMemo(() => avatarGradient(partner.username), [partner.username]);

  let status = secondsAgoLabel;
  let statusClass = 'is-offline';
  if (!connected) {
    status = 'Reconnecting to the encrypted relay…';
    statusClass = 'is-connecting';
  } else if (typing) {
    status = 'typing…';
    statusClass = 'is-typing';
  } else if (online) {
    status = 'Online · end-to-end encrypted';
    statusClass = 'is-online';
  }

  return (
    <header className="chat-header">
      <button
        type="button"
        className="icon-btn icon-btn--ghost chat-header-menu"
        onClick={onOpenMenu}
        aria-label="Open room details"
        title="Room details"
      >
        <Menu size={20} />
      </button>

      <div className="chat-person">
        <span
          className="avatar chat-person-avatar"
          style={{ background: `linear-gradient(140deg, ${gradA}, ${gradB})` }}
          aria-hidden="true"
        >
          {initialOf(partner.username)}
          <span className={`presence-dot ${online && connected ? 'is-online' : ''}`} />
        </span>
        <div className="chat-person-copy">
          <strong className="chat-person-name">{displayName(partner.username)}</strong>
          <span className={`chat-person-status ${statusClass}`}>
            {typing && connected ? (
              <span className="typing-dots" aria-hidden="true"><i /><i /><i /></span>
            ) : (
              <span className="status-dot" aria-hidden="true" />
            )}
            <span className="typing-text">{status}</span>
          </span>
        </div>
      </div>

      <div className="chat-actions">
        <button
          type="button"
          className="safety-pill"
          onClick={onOpenSecurity}
          title="Safety number & security center"
          aria-label="Open security center"
          data-testid="open-security"
        >
          <ShieldCheck size={15} />
          <span className="safety-pill-text">Safety number</span>
        </button>
        <span className="chat-actions-divider" aria-hidden="true" />
        <button
          type="button"
          className="icon-btn icon-btn--call"
          onClick={onAudioCall}
          disabled={!connected}
          aria-label={`Voice call ${displayName(partner.username)}`}
          title="Voice call"
          data-testid="call-audio"
        >
          <Phone size={19} />
        </button>
        <button
          type="button"
          className="icon-btn icon-btn--call"
          onClick={onVideoCall}
          disabled={!connected}
          aria-label={`Video call ${displayName(partner.username)}`}
          title="Video call"
          data-testid="call-video"
        >
          <Video size={19} />
        </button>
        <span className="chat-actions-divider" aria-hidden="true" />
        <button
          type="button"
          className="icon-btn icon-btn--ghost chat-lock-btn"
          onClick={onLock}
          aria-label="Lock vault"
          title="Lock vault"
          data-testid="lock-vault"
        >
          <LockKeyhole size={18} />
        </button>
      </div>
    </header>
  );
}
