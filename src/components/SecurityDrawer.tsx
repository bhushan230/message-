import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import {
  Camera, Check, Copy, EyeOff, Flame, KeyRound, LoaderCircle, LockKeyhole, LogOut, ShieldAlert, ShieldCheck, Trash2, Unlink, X,
} from 'lucide-react';
import { copyText } from '../lib/clipboard';
import { displayName } from '../lib/format';
import type { Member, Room, ToastFn } from '../types';
import { Avatar } from './Avatar';

interface SecurityDrawerProps {
  open: boolean;
  onClose: () => void;
  myUsername: string;
  myAvatarUrl: string | null;
  partnerAvatarUrl: string | null;
  avatarBusy: boolean;
  onAvatarFile: (file: File) => void | Promise<void>;
  onAvatarRemove: () => void | Promise<void>;
  partner: Member;
  room: Room;
  safetyNumber: string | null;
  online: boolean;
  leaving: boolean;
  onLeave: () => void;
  onLock: () => void;
  onSignOut: () => void;
  toast: ToastFn;
}

export function SecurityDrawer({
  open,
  onClose,
  myUsername,
  myAvatarUrl,
  partnerAvatarUrl,
  avatarBusy,
  onAvatarFile,
  onAvatarRemove,
  partner,
  room,
  safetyNumber,
  online,
  leaving,
  onLeave,
  onLock,
  onSignOut,
  toast,
}: SecurityDrawerProps) {
  const [copied, setCopied] = useState(false);
  const [armed, setArmed] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const armedTimerRef = useRef<number | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  const groups = safetyNumber ? safetyNumber.split(' ') : Array.from({ length: 12 }, () => null);

  function handleAvatarInput(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) void onAvatarFile(file);
  }

  // Reset transient state whenever the drawer opens or closes.
  useEffect(() => {
    setArmed(false);
    setCopied(false);
    if (armedTimerRef.current !== null) {
      window.clearTimeout(armedTimerRef.current);
      armedTimerRef.current = null;
    }
    if (open) {
      const t = window.setTimeout(() => closeRef.current?.focus(), 60);
      return () => window.clearTimeout(t);
    }
    return undefined;
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    if (armedTimerRef.current !== null) window.clearTimeout(armedTimerRef.current);
  }, []);

  if (!open) return null;

  async function copySafety() {
    if (!safetyNumber) return;
    const ok = await copyText(safetyNumber);
    if (!ok) {
      toast({ kind: 'warning', title: 'Clipboard blocked', detail: 'Select the digits and copy them manually.' });
      return;
    }
    setCopied(true);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => setCopied(false), 2000);
    toast({ kind: 'success', title: 'Safety number copied', detail: 'Compare it with your partner in person or on a call you trust.' });
  }

  function handleDissolve() {
    if (leaving) return;
    if (!armed) {
      setArmed(true);
      if (armedTimerRef.current !== null) window.clearTimeout(armedTimerRef.current);
      armedTimerRef.current = window.setTimeout(() => {
        armedTimerRef.current = null;
        setArmed(false);
      }, 4500);
      return;
    }
    if (armedTimerRef.current !== null) {
      window.clearTimeout(armedTimerRef.current);
      armedTimerRef.current = null;
    }
    setArmed(false);
    onLeave();
  }

  return (
    <>
      <button type="button" className="drawer-scrim" onClick={onClose} aria-label="Close security center" tabIndex={-1} />
      <aside
        className="security-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="Security Center"
        data-testid="security-drawer"
      >
        <header className="drawer-head">
          <span className="drawer-head-icon"><ShieldCheck size={20} /></span>
          <div className="drawer-head-copy">
            <h2>Security Center</h2>
            <p>Verify who you&apos;re talking to, and see exactly how Sotto protects this room.</p>
          </div>
          <button
            ref={closeRef}
            type="button"
            className="icon-btn icon-btn--ghost"
            onClick={onClose}
            aria-label="Close security center"
            data-testid="close-security"
          >
            <X size={18} />
          </button>
        </header>

        <div className="drawer-body">
          <section className="drawer-section">
            <div className="drawer-section-head">
              <span className="drawer-eyebrow">Safety number</span>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => void copySafety()}
                disabled={!safetyNumber}
              >
                {copied ? <Check size={14} /> : <Copy size={14} />}
                {copied ? 'Copied' : 'Copy'}
              </button>
            </div>
            <p className="drawer-copy">
              Compare these digits with {displayName(partner.username)} in person or over a channel you already trust.
              If they match on both devices, nobody is sitting in the middle.
            </p>
            <div className={`safety-grid ${safetyNumber ? '' : 'is-loading'}`} data-testid="safety-number">
              {groups.map((group, i) => (
                <span key={i} className="safety-group">
                  <small>{String(i + 1).padStart(2, '0')}</small>
                  <code>{group ?? '•••••'}</code>
                </span>
              ))}
            </div>
            <div className="safety-note">
              <KeyRound size={14} />
              <span>Derived on your device from both identity keys. If it ever changes, stop and re-verify.</span>
            </div>
          </section>

          <section className="drawer-section">
            <span className="drawer-eyebrow">People in this room</span>
            <div className="ident-list">
              <div className="ident-row ident-row--me" data-testid="ident-self">
                <Avatar username={myUsername} src={myAvatarUrl} className="avatar--sm" />
                <div className="ident-copy">
                  <strong>{displayName(myUsername)} <small>@{myUsername}</small></strong>
                  <span>You · this device</span>
                </div>
                <span className="ident-tag">You</span>
              </div>
              <div className="avatar-controls">
                <label className={`btn btn-ghost btn-sm avatar-upload ${avatarBusy ? 'is-busy' : ''}`}>
                  {avatarBusy ? <LoaderCircle size={14} className="spin" /> : <Camera size={14} />}
                  {myAvatarUrl ? 'Change photo' : 'Add photo'}
                  <input
                    type="file"
                    className="sr-only"
                    accept="image/png,image/jpeg,image/webp,image/gif,image/avif"
                    onChange={handleAvatarInput}
                    disabled={avatarBusy}
                    aria-label="Upload profile photo"
                    data-testid="avatar-input"
                  />
                </label>
                {myAvatarUrl && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => void onAvatarRemove()}
                    disabled={avatarBusy}
                    data-testid="avatar-remove"
                  >
                    <Trash2 size={14} /> Remove
                  </button>
                )}
                <span className="avatar-hint">Encrypted end to end · only you two can see it</span>
              </div>
              <div className="ident-row ident-row--partner" data-testid="ident-partner">
                <Avatar username={partner.username} src={partnerAvatarUrl} className="avatar--sm" />
                <div className="ident-copy">
                  <strong>{displayName(partner.username)} <small>@{partner.username}</small></strong>
                  <span>{online ? 'Online now' : 'Offline'} · paired</span>
                </div>
                <span className="ident-tag">Partner</span>
              </div>
            </div>
            <div className="room-meta-line">
              Room opened {new Date(room.createdAt).toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' })}
              {' · '}2 of 2 seats filled
            </div>
          </section>

          <section className="drawer-section">
            <span className="drawer-eyebrow">How Sotto protects you</span>
            <ul className="shield-list">
              <li>
                <span className="shield-list-icon"><LockKeyhole size={16} /></span>
                <div>
                  <strong>End-to-end encryption</strong>
                  <p>Every message, reaction GIF, image and profile photo is sealed with AES-256-GCM on your device before it reaches the relay. Only you and {displayName(partner.username)} hold the keys.</p>
                </div>
              </li>
              <li>
                <span className="shield-list-icon shield-list-icon--ember"><Flame size={16} /></span>
                <div>
                  <strong>Vanish on read</strong>
                  <p>Ten seconds after the blue ticks appear, the message and any attachment are deleted from both devices and from the server. Nothing is kept for later.</p>
                </div>
              </li>
              <li>
                <span className="shield-list-icon shield-list-icon--iris"><EyeOff size={16} /></span>
                <div>
                  <strong>Privacy shield</strong>
                  <p>The conversation hides the moment Sotto loses focus or a tab goes to the background — message rows leave the DOM, not just the screen.</p>
                </div>
              </li>
              <li>
                <span className="shield-list-icon"><ShieldAlert size={16} /></span>
                <div>
                  <strong>Screenshot deterrence</strong>
                  <p>Capture shortcuts are intercepted, printing and saving are blocked, the chat blacks out, the clipboard is wiped and {displayName(partner.username)} is warned instantly. Copying, dragging and selecting messages is disabled.</p>
                </div>
              </li>
              <li>
                <span className="shield-list-icon"><ShieldAlert size={16} /></span>
                <div>
                  <strong>Screen sharing disabled</strong>
                  <p>Screen capture is switched off at the relay (<code>display-capture=()</code>) and disabled in the app, so neither side can share a screen or window during a call.</p>
                </div>
              </li>
            </ul>
            <div className="drawer-honesty">
              <ShieldAlert size={15} />
              <p>
                <strong>Honest limit:</strong> Sotto runs inside your browser, so it cannot physically stop a camera pointed at
                your screen or an OS-level capture tool running outside the browser. Treat the shield as a strong deterrent
                and a warning system — not a guarantee.
              </p>
            </div>
          </section>

          <section className="drawer-section drawer-session">
            <span className="drawer-eyebrow">This session</span>
            <div className="drawer-session-actions">
              <button type="button" className="btn btn-ghost" onClick={onLock}>
                <LockKeyhole size={15} /> Lock vault
              </button>
              <button type="button" className="btn btn-ghost" onClick={onSignOut}>
                <LogOut size={15} /> Sign out
              </button>
            </div>
          </section>

          <section className="drawer-danger">
            <h3><Unlink size={16} /> Dissolve this room</h3>
            <p>
              Erases every message, attachment and profile photo for both of you, unpairs your accounts, and closes this room for good.
              Either of you can do this. It cannot be undone.
            </p>
            <button
              type="button"
              className={`btn btn-danger ${armed ? 'is-armed' : ''}`}
              onClick={handleDissolve}
              disabled={leaving}
              data-testid="dissolve-room"
            >
              {leaving ? <LoaderCircle size={15} className="spin" /> : armed ? <ShieldAlert size={15} /> : <Flame size={15} />}
              {leaving ? 'Dissolving…' : armed ? 'Tap again to dissolve forever' : 'Dissolve private room'}
            </button>
          </section>
        </div>
      </aside>
    </>
  );
}
