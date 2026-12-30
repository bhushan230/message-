import { useState, type FormEvent } from 'react';
import { ArrowRight, Eye, EyeOff, LoaderCircle, LockKeyhole, LogOut, ShieldCheck } from 'lucide-react';
import { unlockWithPassword, type Identity } from '../lib/crypto';
import { BrandMark, BrandWord } from './BrandMark';
import type { SessionInfo } from '../types';
import { displayName, initialOf, avatarGradient } from '../lib/format';

interface LockedScreenProps {
  session: SessionInfo;
  onUnlocked: (identity: Identity) => void;
  onSignOut: () => void;
}

export function LockedScreen({ session, onUnlocked, onSignOut }: LockedScreenProps) {
  const [password, setPassword] = useState('');
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [gradA, gradB] = avatarGradient(session.user.username);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (busy || !password) return;
    setError(null);
    setBusy(true);
    await new Promise((r) => setTimeout(r, 50));
    try {
      const { identity } = await unlockWithPassword(
        password,
        {
          authSalt: session.user.authSalt,
          authIter: session.user.authIter,
          wrapSalt: session.user.wrapSalt,
          wrapIter: session.user.wrapIter,
        },
        session.user.keyBundle,
      );
      onUnlocked(identity);
    } catch (err) {
      setBusy(false);
      setPassword('');
      setError((err as Error)?.message === 'WRONG_PASSWORD' ? 'Incorrect password. Your vault stays locked.' : 'Could not unlock your vault on this device.');
    }
  }

  return (
    <div className="lock-page">
      <div className="aurora" aria-hidden="true">
        <span className="aurora-blob aurora-blob--mint" />
        <span className="aurora-blob aurora-blob--iris" />
        <span className="aurora-grain" />
      </div>
      <div className="lock-top">
        <div className="brand-lockup">
          <BrandMark size={38} />
          <BrandWord />
        </div>
      </div>
      <div className="lock-card">
        <div
          className="avatar avatar--xl lock-avatar"
          style={{ background: `linear-gradient(140deg, ${gradA}, ${gradB})` }}
        >
          {initialOf(session.user.username)}
          <span className="lock-avatar-badge"><LockKeyhole size={16} /></span>
        </div>
        <div className="lock-eyebrow">Vault locked</div>
        <h1>Welcome back, {displayName(session.user.username)}.</h1>
        <p className="lock-sub">
          This browser session is still signed in, but your private keys are sealed. Enter your password
          to unlock them locally — we&apos;ll take it from here.
        </p>

        <form className="lock-form" onSubmit={handleSubmit}>
          <label className="field">
            <span className="field-label">Password</span>
            <span className="field-control">
              <LockKeyhole size={17} className="field-icon" />
              <input
                type={show ? 'text' : 'password'}
                autoFocus
                autoComplete="current-password"
                placeholder="Unlock with your password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                disabled={busy}
                maxLength={128}
                aria-label="Password"
              />
              <button
                type="button" className="field-reveal"
                onClick={() => setShow((v) => !v)}
                aria-label={show ? 'Hide password' : 'Show password'}
                tabIndex={-1}
              >
                {show ? <EyeOff size={16} /> : <Eye size={16} />}
              </button>
            </span>
          </label>
          {error && <div className="form-error" role="alert">{error}</div>}
          <button type="submit" className="btn btn-primary btn-auth" disabled={busy || !password}>
            {busy ? (
              <><LoaderCircle size={18} className="spin" /><span>Unsealing your keys…</span></>
            ) : (
              <><span>Unlock Sotto</span><ArrowRight size={18} /></>
            )}
          </button>
        </form>

        <div className="lock-foot">
          <span><ShieldCheck size={14} /> Decryption happens only on this device</span>
          <button type="button" className="text-btn" onClick={onSignOut}>
            <LogOut size={14} /> Not you? Sign out
          </button>
        </div>
      </div>
    </div>
  );
}
