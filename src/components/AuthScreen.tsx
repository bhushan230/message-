import { useMemo, useState, type FormEvent } from 'react';
import {
  ArrowRight, Check, CheckCheck, Eye, EyeOff, Flame, Image as ImageIcon, KeyRound,
  LoaderCircle, LockKeyhole, Phone, ShieldCheck, Sparkles, UserRound,
} from 'lucide-react';
import { ApiError, api } from '../lib/api';
import {
  createSignupCrypto, decryptKeyBundle, deriveCredentials, KDF_ITERATIONS, type Identity,
} from '../lib/crypto';
import { BrandMark, BrandWord } from './BrandMark';
import type { SessionInfo } from '../types';

interface AuthScreenProps {
  initialInvite?: string;
  onAuthed: (info: SessionInfo, identity: Identity) => void;
}

type Mode = 'signin' | 'signup';

function passwordScore(pw: string): { score: number; label: string } {
  if (!pw) return { score: 0, label: '' };
  let score = 0;
  if (pw.length >= 10) score++;
  if (pw.length >= 14) score++;
  if (/[a-z]/.test(pw) && /[A-Z]/.test(pw)) score++;
  if (/\d/.test(pw) && /[^A-Za-z0-9]/.test(pw)) score++;
  const labels = ['Too weak', 'Weak', 'Fair', 'Strong', 'Vault-grade'];
  return { score: Math.max(1, Math.min(4, score)), label: labels[Math.max(1, Math.min(4, score))] };
}

export function AuthScreen({ initialInvite, onAuthed }: AuthScreenProps) {
  const [mode, setMode] = useState<Mode>('signin');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const strength = useMemo(() => passwordScore(password), [password]);

  const switchMode = (next: Mode) => {
    if (busy) return;
    setMode(next);
    setError(null);
    setPassword('');
    setConfirm('');
    setShowPassword(false);
  };

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setError(null);
    const u = username.trim().toLowerCase();

    if (!/^[a-z0-9_]{3,20}$/.test(u)) {
      setError('Choose a username with 3–20 characters: lowercase letters, numbers or underscore.');
      return;
    }
    if (!password) {
      setError('Enter your password.');
      return;
    }
    if (mode === 'signup') {
      if (password.length < 10) {
        setError('Use at least 10 characters for your password. A passphrase works beautifully.');
        return;
      }
      if (password !== confirm) {
        setError('Those passwords do not match.');
        return;
      }
    }

    try {
      if (mode === 'signup') {
        setBusy('Forging your private keys on this device…');
        await new Promise((r) => setTimeout(r, 60));
        const crypto = await createSignupCrypto(password);
        setBusy('Sealing your identity…');
        const info = await api<SessionInfo>('/auth/register', {
          method: 'POST',
          suppressUnauthorized: true,
          body: {
            username: u,
            authKey: crypto.authKey,
            authSalt: crypto.authSalt,
            authIter: crypto.authIter,
            wrapSalt: crypto.wrapSalt,
            wrapIter: crypto.wrapIter,
            keyBundle: crypto.keyBundle,
            encPub: crypto.encPub,
            sigPub: crypto.sigPub,
          },
        });
        onAuthed(info, crypto.identity);
      } else {
        setBusy('Deriving your keys on this device…');
        await new Promise((r) => setTimeout(r, 60));
        const params = await api<{ authSalt: string; authIter: number; wrapSalt: string; wrapIter: number }>(
          `/auth/params?username=${encodeURIComponent(u)}`,
          { suppressUnauthorized: true },
        );
        const creds = await deriveCredentials(password, params.authSalt, params.authIter, params.wrapSalt, params.wrapIter);
        setBusy('Opening your encrypted vault…');
        const info = await api<SessionInfo>('/auth/login', {
          method: 'POST',
          suppressUnauthorized: true,
          body: { username: u, authKey: creds.authKey },
        });
        let identity: Identity;
        try {
          identity = await decryptKeyBundle(info.user.keyBundle, creds.wrapKey);
        } catch {
          throw new Error('WRONG_BUNDLE');
        }
        onAuthed(info, identity);
      }
    } catch (err) {
      setBusy(null);
      if (err instanceof ApiError) {
        if (err.code === 'USERNAME_TAKEN') setError('That username is already taken. Try another.');
        else if (err.code === 'INVALID_CREDENTIALS') setError('Incorrect username or password.');
        else if (err.code === 'RATE_LIMITED') setError(err.message);
        else if (err.code === 'NETWORK') setError(err.message);
        else setError(err.message || 'Something went wrong. Try again.');
      } else if ((err as Error)?.message === 'WRONG_BUNDLE') {
        setError('Incorrect username or password.');
      } else {
        setError('Something went wrong on this device. Please try again.');
      }
    }
  }

  return (
    <div className="auth-page">
      <div className="aurora" aria-hidden="true">
        <span className="aurora-blob aurora-blob--mint" />
        <span className="aurora-blob aurora-blob--iris" />
        <span className="aurora-blob aurora-blob--ember" />
        <span className="aurora-grain" />
      </div>

      <header className="auth-top">
        <div className="brand-lockup">
          <BrandMark size={38} />
          <BrandWord />
        </div>
        <span className="auth-top-badge">
          <ShieldCheck size={14} />
          Zero-knowledge relay
        </span>
      </header>

      <main className="auth-grid">
        <section className="auth-hero">
          <div className="eyebrow">
            <span className="eyebrow-dot" />
            A room for exactly two
          </div>
          <h1 className="auth-headline">
            Say it. <em>Then let it vanish.</em>
          </h1>
          <p className="auth-lede">
            Sotto is a private, end-to-end encrypted messenger for two. Every word is sealed on your
            device, and the moment it&apos;s read, it dissolves — everywhere.
          </p>

          <div className="hero-stage" aria-hidden="true">
            <div className="hero-chat-card">
              <div className="hero-chat-top">
                <span className="hero-chat-person">
                  <span className="mini-avatar">M</span>
                  <span>
                    <strong>maya</strong>
                    <small>online · encrypted</small>
                  </span>
                </span>
                <span className="chip chip--tiny">
                  <LockKeyhole size={11} /> E2EE
                </span>
              </div>
              <div className="hero-bubble hero-bubble--in">Dinner tonight? I&apos;m buying. 🍜</div>
              <div className="hero-bubble hero-bubble--out">
                Only if you let me pick the playlist.
                <span className="hero-meta">
                  21:04 <CheckCheck size={14} className="tick-blue" />
                </span>
              </div>
              <div className="hero-bubble hero-bubble--in hero-bubble--burning">
                Deal. See you at eight.
                <span className="hero-meta">
                  21:04 <span className="burn-tag"><Flame size={11} /> vanishing</span>
                </span>
              </div>
              <div className="hero-vanished">
                <Flame size={12} /> Message vanished after read
              </div>
            </div>
            <div className="hero-float hero-float--gif">
              <span className="hero-float-icon"><ImageIcon size={15} /></span>
              <span>
                <strong>Reaction GIFs</strong>
                <small>encrypted before they leave</small>
              </span>
            </div>
            <div className="hero-float hero-float--call">
              <span className="hero-float-icon hero-float-icon--iris"><Phone size={15} /></span>
              <span>
                <strong>Private calls</strong>
                <small>DTLS-SRTP media</small>
              </span>
            </div>
          </div>

          <ul className="auth-features">
            <li><ShieldCheck size={16} /> End-to-end encrypted</li>
            <li><Flame size={16} /> Vanishes on blue tick</li>
            <li><EyeOff size={16} /> Screenshot shield</li>
          </ul>
        </section>

        <section className="auth-card-wrap">
          <div className="auth-card">
            <div className="auth-card-head">
              <span className="auth-card-icon"><KeyRound size={20} /></span>
              <div>
                <h2>{mode === 'signin' ? 'Welcome back' : 'Create your private identity'}</h2>
                <p>
                  {mode === 'signin'
                    ? 'Unlock your vault on this device to continue.'
                    : 'One username, one password, one person on the other end.'}
                </p>
              </div>
            </div>

            {initialInvite && (
              <div className="invite-banner">
                <Sparkles size={15} />
                <span>You&apos;ve been invited to a private room. {mode === 'signup' ? 'Create an identity' : 'Sign in'} to join.</span>
              </div>
            )}

            <div className="auth-tabs" role="tablist" aria-label="Authentication mode">
              <button
                type="button" role="tab" aria-selected={mode === 'signin'}
                className={mode === 'signin' ? 'is-active' : ''}
                onClick={() => switchMode('signin')}
              >
                Sign in
              </button>
              <button
                type="button" role="tab" aria-selected={mode === 'signup'}
                className={mode === 'signup' ? 'is-active' : ''}
                onClick={() => switchMode('signup')}
              >
                Create identity
              </button>
            </div>

            <form className="auth-form" onSubmit={handleSubmit} noValidate>
              <label className="field">
                <span className="field-label">Username</span>
                <span className="field-control">
                  <UserRound size={17} className="field-icon" />
                  <input
                    name="username"
                    type="text"
                    inputMode="text"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    autoComplete="username"
                    placeholder="e.g. maya"
                    value={username}
                    onChange={(e) => setUsername(e.target.value.replace(/[^a-zA-Z0-9_]/g, '').toLowerCase())}
                    maxLength={20}
                    disabled={!!busy}
                    aria-label="Username"
                  />
                </span>
              </label>

              <label className="field">
                <span className="field-label">
                  Password
                  {mode === 'signup' && <small>10+ characters</small>}
                </span>
                <span className="field-control">
                  <LockKeyhole size={17} className="field-icon" />
                  <input
                    name="password"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
                    placeholder={mode === 'signup' ? 'A phrase only you know' : 'Your password'}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    maxLength={128}
                    disabled={!!busy}
                    aria-label="Password"
                  />
                  <button
                    type="button" className="field-reveal"
                    onClick={() => setShowPassword((v) => !v)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    tabIndex={-1}
                  >
                    {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                  </button>
                </span>
              </label>

              {mode === 'signup' && (
                <>
                  <div className="strength" aria-live="polite">
                    <div className="strength-bars">
                      {[1, 2, 3, 4].map((n) => (
                        <span key={n} className={password && n <= strength.score ? `is-on strength-${strength.score}` : ''} />
                      ))}
                    </div>
                    <span className="strength-label">{password ? strength.label : 'Use a long passphrase'}</span>
                  </div>
                  <label className="field">
                    <span className="field-label">Confirm password</span>
                    <span className="field-control">
                      <LockKeyhole size={17} className="field-icon" />
                      <input
                        name="confirm"
                        type={showPassword ? 'text' : 'password'}
                        autoComplete="new-password"
                        placeholder="Type it once more"
                        value={confirm}
                        onChange={(e) => setConfirm(e.target.value)}
                        maxLength={128}
                        disabled={!!busy}
                        aria-label="Confirm password"
                      />
                      {confirm.length > 0 && password === confirm && (
                        <span className="field-ok"><Check size={15} /></span>
                      )}
                    </span>
                  </label>
                </>
              )}

              {error && (
                <div className="form-error" role="alert">
                  {error}
                </div>
              )}

              <button type="submit" className="btn btn-primary btn-auth" disabled={!!busy}>
                {busy ? (
                  <>
                    <LoaderCircle size={18} className="spin" />
                    <span>{busy}</span>
                  </>
                ) : (
                  <>
                    <span>{mode === 'signin' ? 'Unlock Sotto' : 'Create private identity'}</span>
                    <ArrowRight size={18} />
                  </>
                )}
              </button>
            </form>

            <div className="auth-trust">
              <div className="auth-trust-row">
                <ShieldCheck size={15} />
                <p>
                  Your password derives your keys <strong>on this device</strong> ({KDF_ITERATIONS.toLocaleString()} rounds of PBKDF2).
                  The server only sees a wrapped vault and sealed envelopes.
                </p>
              </div>
              <div className="auth-trust-row auth-trust-row--muted">
                <Flame size={15} />
                <p>There is no password reset. Nobody — including us — can read your messages.</p>
              </div>
            </div>

            <div className="auth-switch">
              {mode === 'signin' ? (
                <>New to Sotto? <button type="button" onClick={() => switchMode('signup')}>Create an identity</button></>
              ) : (
                <>Already have a vault? <button type="button" onClick={() => switchMode('signin')}>Sign in</button></>
              )}
            </div>
          </div>
        </section>
      </main>

      <footer className="auth-foot">
        <span>Built for two. Designed to leave no trace.</span>
        <span className="auth-foot-dots" aria-hidden="true"><i /><i /><i /></span>
        <span>Vanish-on-read · 10 second burn</span>
      </footer>
    </div>
  );
}
