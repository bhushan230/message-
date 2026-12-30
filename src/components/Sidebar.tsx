import { useMemo } from 'react';
import {
  ChevronRight, Clock3, Flame, KeyRound, LockKeyhole, LogOut, ShieldCheck, Users, X,
} from 'lucide-react';
import { avatarGradient, displayName, initialOf } from '../lib/format';
import type { Member, Room } from '../types';
import { BrandMark, BrandWord } from './BrandMark';

interface SidebarProps {
  open: boolean;
  onClose: () => void;
  partner: Member;
  room: Room;
  online: boolean;
  connected: boolean;
  typing: boolean;
  partnerStatus: string;
  safetyNumber: string | null;
  onOpenSecurity: () => void;
  onLock: () => void;
  onSignOut: () => void;
}

export function Sidebar({
  open,
  onClose,
  partner,
  room,
  online,
  connected,
  typing,
  partnerStatus,
  safetyNumber,
  onOpenSecurity,
  onLock,
  onSignOut,
}: SidebarProps) {
  const [gradA, gradB] = useMemo(() => avatarGradient(partner.username), [partner.username]);
  const roomOpened = new Date(room.createdAt).toLocaleDateString(undefined, {
    month: 'short', day: 'numeric', year: 'numeric',
  });

  return (
    <aside className={`sidebar ${open ? 'is-open' : ''}`} aria-label="Room details" data-testid="sidebar">
      <div className="sidebar-head">
        <div className="brand-lockup">
          <BrandMark size={34} />
          <BrandWord />
        </div>
        <button
          type="button"
          className="icon-btn icon-btn--ghost sidebar-close"
          onClick={onClose}
          aria-label="Close room details"
        >
          <X size={18} />
        </button>
      </div>

      <div className="side-person">
        <div className="side-person-aura" aria-hidden="true" style={{ background: `radial-gradient(circle at 50% 40%, ${gradA}55, transparent 68%)` }} />
        <span
          className="avatar avatar--xl side-person-avatar"
          style={{ background: `linear-gradient(140deg, ${gradA}, ${gradB})` }}
        >
          {initialOf(partner.username)}
          <span className={`presence-dot presence-dot--lg ${online && connected ? 'is-online' : ''}`} />
        </span>
        <h2 className="side-person-name">{displayName(partner.username)}</h2>
        <span className="side-person-handle">@{partner.username}</span>
        <span className={`side-person-status ${typing ? 'is-typing' : online && connected ? 'is-online' : ''}`}>
          {typing ? (
            <span className="typing-dots" aria-hidden="true"><i /><i /><i /></span>
          ) : (
            <span className="status-dot" />
          )}
          {typing ? 'typing…' : partnerStatus}
        </span>
      </div>

      <div className="side-scroll">
        <button
          type="button"
          className="side-safety"
          onClick={() => {
            onClose();
            onOpenSecurity();
          }}
          aria-label="Open security center and view safety number"
        >
          <span className="side-safety-icon"><ShieldCheck size={18} /></span>
          <span className="side-safety-copy">
            <strong>Safety number</strong>
            <code>{safetyNumber ? `${safetyNumber.split(' ').slice(0, 4).join(' ')} ···` : 'Deriving…'}</code>
          </span>
          <ChevronRight size={16} className="side-safety-chevron" />
        </button>

        <div className="side-section-label">Private room</div>
        <ul className="side-facts">
          <li>
            <span className="side-fact-icon"><Users size={15} /></span>
            <span className="side-fact-copy"><small>People in room</small><strong>Exactly two</strong></span>
          </li>
          <li>
            <span className="side-fact-icon"><Clock3 size={15} /></span>
            <span className="side-fact-copy"><small>Room opened</small><strong>{roomOpened}</strong></span>
          </li>
          <li>
            <span className="side-fact-icon side-fact-icon--ember"><Flame size={15} /></span>
            <span className="side-fact-copy"><small>Burn on read</small><strong>3 seconds after blue ticks</strong></span>
          </li>
          <li>
            <span className="side-fact-icon side-fact-icon--iris"><KeyRound size={15} /></span>
            <span className="side-fact-copy"><small>Messages &amp; media</small><strong>Sealed end to end</strong></span>
          </li>
        </ul>

        <div className="side-section-label">Session</div>
        <div className="side-actions">
          <button type="button" className="side-action" onClick={onOpenSecurity}>
            <span className="side-action-icon"><ShieldCheck size={17} /></span>
            <span className="side-action-copy">
              <strong>Security Center</strong>
              <small>Safety number, privacy, dissolve</small>
            </span>
            <ChevronRight size={15} className="side-action-chevron" />
          </button>
          <button type="button" className="side-action" onClick={onLock} data-testid="sidebar-lock">
            <span className="side-action-icon"><LockKeyhole size={17} /></span>
            <span className="side-action-copy">
              <strong>Lock vault</strong>
              <small>Seal your keys until password</small>
            </span>
            <ChevronRight size={15} className="side-action-chevron" />
          </button>
          <button type="button" className="side-action" onClick={onSignOut} data-testid="sidebar-signout">
            <span className="side-action-icon"><LogOut size={17} /></span>
            <span className="side-action-copy">
              <strong>Sign out</strong>
              <small>End this session on this device</small>
            </span>
            <ChevronRight size={15} className="side-action-chevron" />
          </button>
        </div>
      </div>

      <div className="side-foot">
        <em>Say it. Then let it vanish.</em>
        <span>Sotto 1.0 · zero-knowledge relay</span>
      </div>
    </aside>
  );
}
