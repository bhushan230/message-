import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  ArrowRight, Check, Clock3, Copy, KeyRound, Link2, LoaderCircle, LockKeyhole, LogOut,
  RefreshCw, ShieldCheck, Sparkles, UserPlus, Users, Wifi,
} from 'lucide-react';
import { ApiError, api } from '../lib/api';
import { avatarGradient, displayName, initialOf } from '../lib/format';
import { copyText, extractInviteCode } from '../lib/clipboard';
import { BrandMark, BrandWord } from './BrandMark';
import type { Room, SessionInfo } from '../types';

interface PairScreenProps {
  session: SessionInfo;
  initialInvite?: string;
  onRoomReady: (room: Room) => void;
  onLock: () => void;
  onSignOut: () => void;
  toast: (t: { kind: 'info' | 'success' | 'warning' | 'error'; title: string; detail?: string }) => void;
}

type Tab = 'create' | 'join';

interface InviteState {
  code: string;
  expiresAt: number;
}

function formatCodeInput(raw: string): string {
  const cleaned = raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  return cleaned.length > 4 ? `${cleaned.slice(0, 4)}-${cleaned.slice(4)}` : cleaned;
}

export function PairScreen({ session, initialInvite, onRoomReady, onLock, onSignOut, toast }: PairScreenProps) {
  const [tab, setTab] = useState<Tab>(initialInvite ? 'join' : 'create');
  const [invite, setInvite] = useState<InviteState | null>(null);
  const [creating, setCreating] = useState(false);
  const [codeInput, setCodeInput] = useState(initialInvite ? formatCodeInput(initialInvite) : '');
  const [joining, setJoining] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [copied, setCopied] = useState<'code' | 'link' | null>(null);
  const acceptedRef = useRef(false);

  const [gradA, gradB] = useMemo(() => avatarGradient(session.user.username), [session.user.username]);
  const remaining = invite ? Math.max(0, Math.floor((invite.expiresAt - nowTick) / 1000)) : 0;
  const expired = !!invite && remaining <= 0;

  // Tick the invite countdown.
  useEffect(() => {
    const timer = window.setInterval(() => setNowTick(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, []);

  const acceptRoom = useCallback((room: Room) => {
    if (acceptedRef.current) return;
    acceptedRef.current = true;
    onRoomReady(room);
  }, [onRoomReady]);

  // Poll for the partner joining (also catches a room created in another tab).
  useEffect(() => {
    let cancelled = false;
    const check = async () => {
      try {
        const res = await api<{ room: Room | null }>('/room');
        if (!cancelled && res.room && res.room.members.length >= 2) acceptRoom(res.room);
      } catch {
        /* transient errors are fine; the poll retries */
      }
    };
    void check();
    const timer = window.setInterval(check, 1500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [acceptRoom]);

  async function createInvite() {
    if (creating) return;
    setCreating(true);
    setNowTick(Date.now());
    try {
      const res = await api<{ code: string; expiresAt: number }>('/pair/invite', { method: 'POST' });
      setInvite(res);
      setCopied(null);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'ALREADY_PAIRED') {
        const res = await api<{ room: Room | null }>('/room');
        if (res.room) acceptRoom(res.room);
      } else {
        toast({ kind: 'error', title: 'Could not create invite', detail: err instanceof Error ? err.message : undefined });
      }
    } finally {
      setCreating(false);
    }
  }

  async function copy(kind: 'code' | 'link') {
    if (!invite) return;
    const text = kind === 'code' ? invite.code : `${window.location.origin}/?invite=${invite.code}`;
    const ok = await copyText(text);
    if (ok) {
      setCopied(kind);
      window.setTimeout(() => setCopied((c) => (c === kind ? null : c)), 2000);
      toast({ kind: 'success', title: kind === 'code' ? 'Invite code copied' : 'Invite link copied', detail: 'It works once and expires in 10 minutes.' });
    } else {
      toast({ kind: 'warning', title: 'Copy blocked', detail: 'Select the code and copy it manually.' });
    }
  }

  async function handleJoin(e: FormEvent) {
    e.preventDefault();
    if (joining) return;
    setJoinError(null);
    const code = formatCodeInput(extractInviteCode(codeInput));
    if (code.length !== 9) {
      setJoinError('Enter the full 8-character code, like ABCD-2345.');
      return;
    }
    setJoining(true);
    try {
      const res = await api<{ room: Room }>('/pair/accept', { method: 'POST', body: { code } });
      acceptRoom(res.room);
    } catch (err) {
      setJoining(false);
      if (err instanceof ApiError) {
        if (err.code === 'INVITE_INVALID') setJoinError('That code is invalid, used, or has expired. Ask for a fresh one.');
        else if (err.code === 'SELF_PAIR') setJoinError('That is your own invite. Share it with your person instead.');
        else if (err.code === 'ALREADY_PAIRED') setJoinError('One of you is already in a private room.');
        else if (err.code === 'RATE_LIMITED') setJoinError('Too many attempts. Wait a few minutes and try again.');
        else setJoinError(err.message);
      } else {
        setJoinError('Could not join right now. Check your connection and try again.');
      }
    }
  }

  return (
    <div className="pair-page">
      <div className="aurora" aria-hidden="true">
        <span className="aurora-blob aurora-blob--mint" />
        <span className="aurora-blob aurora-blob--iris" />
        <span className="aurora-blob aurora-blob--ember" />
        <span className="aurora-grain" />
      </div>

      <header className="pair-top">
        <div className="brand-lockup">
          <BrandMark size={38} />
          <BrandWord />
        </div>
        <div className="user-chip">
          <span className="avatar avatar--sm" style={{ background: `linear-gradient(140deg, ${gradA}, ${gradB})` }}>
            {initialOf(session.user.username)}
          </span>
          <span className="user-chip-name">{displayName(session.user.username)}</span>
          <button className="icon-btn icon-btn--ghost" onClick={onLock} title="Lock vault" aria-label="Lock vault">
            <LockKeyhole size={16} />
          </button>
          <button className="icon-btn icon-btn--ghost" onClick={onSignOut} title="Sign out" aria-label="Sign out">
            <LogOut size={16} />
          </button>
        </div>
      </header>

      <main className="pair-main">
        <section className="pair-intro">
          <div className="eyebrow"><span className="eyebrow-dot" /> Pairing</div>
          <h1>Two people.<br /><em>One private room.</em></h1>
          <p>
            Pair with the one person you want to talk to. Once they join, your room is sealed with
            keys only your two devices hold.
          </p>
          <ol className="pair-steps">
            <li>
              <span className="pair-step-icon"><UserPlus size={17} /></span>
              <span><strong>Share a one-time code</strong><small>It expires in 10 minutes and works once.</small></span>
            </li>
            <li>
              <span className="pair-step-icon"><KeyRound size={17} /></span>
              <span><strong>Keys meet, server stays blind</strong><small>Both devices derive encrypted channels for messages and calls.</small></span>
            </li>
            <li>
              <span className="pair-step-icon"><ShieldCheck size={17} /></span>
              <span><strong>Talk, then let it vanish</strong><small>Every message burns 10 seconds after it&apos;s read.</small></span>
            </li>
          </ol>
          <div className="pair-safety">
            <ShieldCheck size={15} />
            <span>You can only belong to one room at a time. Either of you can dissolve it from the Security Center.</span>
          </div>
        </section>

        <section className="pair-card">
          <div className="pair-tabs" role="tablist" aria-label="Pairing method">
            <button type="button" role="tab" aria-selected={tab === 'create'} className={tab === 'create' ? 'is-active' : ''} onClick={() => setTab('create')}>
              <Sparkles size={15} /> Create invite
            </button>
            <button type="button" role="tab" aria-selected={tab === 'join'} className={tab === 'join' ? 'is-active' : ''} onClick={() => setTab('join')}>
              <Link2 size={15} /> Join with code
            </button>
          </div>

          {tab === 'create' ? (
            <div className="pair-pane">
              {!invite || expired ? (
                <div className="pair-empty">
                  <span className="pair-empty-icon"><Users size={26} /></span>
                  <h2>{invite && expired ? 'That invite has expired' : 'Invite your person'}</h2>
                  <p>
                    {invite && expired
                      ? 'Invite codes only live for 10 minutes. Generate a fresh one and share it right away.'
                      : 'Generate a single-use code, then send it to your person however you trust. Once they enter it, your room opens automatically.'}
                  </p>
                  <button className="btn btn-primary btn-lg" onClick={createInvite} disabled={creating}>
                    {creating ? <LoaderCircle size={18} className="spin" /> : invite ? <RefreshCw size={17} /> : <Sparkles size={17} />}
                    {creating ? 'Generating…' : invite ? 'Generate a new code' : 'Generate invite code'}
                  </button>
                </div>
              ) : (
                <div className="invite-live">
                  <div className="invite-label">Your one-time invite code</div>
                  <div className="invite-code" aria-label={`Invite code ${invite.code}`}>
                    {invite.code.split('').map((ch, i) => (
                      ch === '-' ? <span key={i} className="invite-dash">–</span> : <span key={i} className="invite-char">{ch}</span>
                    ))}
                  </div>
                  <div className="invite-actions">
                    <button className="btn btn-primary" onClick={() => copy('code')}>
                      {copied === 'code' ? <Check size={16} /> : <Copy size={16} />}
                      {copied === 'code' ? 'Copied' : 'Copy code'}
                    </button>
                    <button className="btn btn-ghost" onClick={() => copy('link')}>
                      {copied === 'link' ? <Check size={16} /> : <Link2 size={16} />}
                      {copied === 'link' ? 'Copied' : 'Copy invite link'}
                    </button>
                  </div>
                  <div className={`invite-expiry ${remaining <= 60 ? 'is-urgent' : ''}`}>
                    <Clock3 size={14} />
                    {expired ? 'Expired' : `Expires in ${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')}`}
                    <span className="invite-expiry-dot" />
                    single use
                  </div>
                  <div className="invite-waiting">
                    <span className="radar" aria-hidden="true"><i /><i /><i /><span /></span>
                    <div>
                      <strong>Waiting for your person…</strong>
                      <small>This page unlocks the instant they join. Keep it open.</small>
                    </div>
                  </div>
                </div>
              )}

              <div className="pair-share-tip">
                <Wifi size={14} />
                <span>They need a Sotto identity too. Send them your invite link — they can create one in seconds.</span>
              </div>
            </div>
          ) : (
            <form className="pair-pane" onSubmit={handleJoin}>
              <div className="pair-pane-head">
                <h2>Enter their invite code</h2>
                <p>Type the 8-character code or paste the full invite link.</p>
              </div>
              <label className="field">
                <span className="field-label">Invite code</span>
                <span className="field-control field-control--code">
                  <KeyRound size={17} className="field-icon" />
                  <input
                    type="text"
                    inputMode="text"
                    autoCapitalize="characters"
                    autoCorrect="off"
                    spellCheck={false}
                    autoComplete="off"
                    placeholder="ABCD-2345"
                    value={codeInput}
                    onChange={(e) => {
                      setJoinError(null);
                      setCodeInput(formatCodeInput(extractInviteCode(e.target.value)));
                    }}
                    maxLength={9}
                    disabled={joining}
                    aria-label="Invite code"
                    autoFocus
                  />
                </span>
              </label>
              {joinError && <div className="form-error" role="alert">{joinError}</div>}
              <button type="submit" className="btn btn-primary btn-auth" disabled={joining || codeInput.length !== 9}>
                {joining ? (
                  <><LoaderCircle size={18} className="spin" /><span>Sealing your room…</span></>
                ) : (
                  <><span>Join private room</span><ArrowRight size={18} /></>
                )}
              </button>
              <div className="pair-share-tip">
                <ShieldCheck size={14} />
                <span>Codes are single-use and expire after 10 minutes. Only two people can ever share a room.</span>
              </div>
            </form>
          )}
        </section>
      </main>

      <footer className="pair-foot">
        <span><LockKeyhole size={13} /> End-to-end encrypted pairing</span>
        <span>No phone number · No email · No address book</span>
      </footer>
    </div>
  );
}
