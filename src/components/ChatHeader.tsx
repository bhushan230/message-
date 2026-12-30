import { LockKeyhole, Menu, Phone, ShieldCheck, Video } from 'lucide-react';
import { displayName } from '../lib/format';
import type { Member } from '../types';
import { Avatar } from './Avatar';

interface ChatHeaderProps {
  partner: Member;
  partnerAvatarUrl: string | null;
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
  partnerAvatarUrl,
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
        <Avatar
          username={partner.username}
          src={partnerAvatarUrl}
          className="chat-person-avatar"
          decorative
        >
          <span className={`presence-dot ${online && connected ? 'is-online' : ''}`} />
        </Avatar>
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
