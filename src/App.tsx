import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { LoaderCircle, RefreshCw, ShieldAlert } from 'lucide-react';
import { ApiError, api } from './lib/api';
import { extractInviteCode } from './lib/clipboard';
import type { Identity } from './lib/crypto';
import type { Room, SessionInfo, ToastInput, ToastItem } from './types';
import { AuthScreen } from './components/AuthScreen';
import { BrandMark } from './components/BrandMark';
import { ChatShell } from './components/ChatShell';
import { LockedScreen } from './components/LockedScreen';
import { PairScreen } from './components/PairScreen';
import { ToastHost } from './components/ToastHost';

type BootState = 'loading' | 'ready' | 'error';

function readInitialInvite(): string {
  try {
    const raw = new URLSearchParams(window.location.search).get('invite');
    return raw ? extractInviteCode(raw).trim() : '';
  } catch {
    return '';
  }
}

function clearInviteFromUrl(): void {
  try {
    const url = new URL(window.location.href);
    if (url.searchParams.has('invite')) {
      url.searchParams.delete('invite');
      window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`);
    }
  } catch {
    /* history is best-effort */
  }
}

export default function App() {
  const [boot, setBoot] = useState<BootState>('loading');
  const [bootError, setBootError] = useState<string | null>(null);
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [identity, setIdentity] = useState<Identity | null>(null);
  const [invite, setInvite] = useState<string>(() => readInitialInvite());
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastSeq = useRef(0);
  const toastTimers = useRef<Set<number>>(new Set());

  const dismissToast = useCallback((id: number) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const toast = useCallback((input: ToastInput) => {
    const id = ++toastSeq.current;
    const duration = input.duration ?? (input.kind === 'error' ? 5600 : 4400);
    setToasts((prev) => [...prev.slice(-3), { ...input, id }]);
    const timer = window.setTimeout(() => {
      toastTimers.current.delete(timer);
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, duration);
    toastTimers.current.add(timer);
  }, []);

  useEffect(() => () => {
    for (const timer of toastTimers.current) window.clearTimeout(timer);
    toastTimers.current.clear();
  }, []);

  const bootApp = useCallback(async () => {
    setBoot('loading');
    setBootError(null);
    try {
      const info = await api<SessionInfo>('/me', { suppressUnauthorized: true });
      setSession(info);
      setIdentity(null);
      setBoot('ready');
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.code === 'UNAUTHENTICATED')) {
        setSession(null);
        setIdentity(null);
        setBoot('ready');
        return;
      }
      setBootError(err instanceof ApiError ? err.message : 'Something went wrong while opening Sotto.');
      setBoot('error');
    }
  }, []);

  useEffect(() => {
    void bootApp();
  }, [bootApp]);

  // Any API call that comes back 401 ends the local session cleanly.
  useEffect(() => {
    const onUnauthorized = () => {
      setIdentity(null);
      setSession(null);
      setBoot('ready');
      setInvite('');
      toast({ kind: 'warning', title: 'Session ended', detail: 'Please sign in again to continue.' });
    };
    window.addEventListener('sotto:unauthorized', onUnauthorized);
    return () => window.removeEventListener('sotto:unauthorized', onUnauthorized);
  }, [toast]);

  const handleAuthed = useCallback((info: SessionInfo, id: Identity) => {
    setSession(info);
    setIdentity(id);
    toast({
      kind: 'success',
      title: 'Private keys unsealed',
      detail: 'Your vault opened locally on this device.',
    });
  }, [toast]);

  const handleUnlocked = useCallback((id: Identity) => {
    setIdentity(id);
  }, []);

  const handleLock = useCallback(() => {
    setIdentity(null);
  }, []);

  const handleSignOut = useCallback(async () => {
    try {
      await api('/auth/logout', { method: 'POST', suppressUnauthorized: true });
    } catch {
      /* signing out locally still works */
    }
    setIdentity(null);
    setSession(null);
    setInvite('');
    clearInviteFromUrl();
    toast({ kind: 'info', title: 'Signed out', detail: 'Your private keys were removed from this window.' });
  }, [toast]);

  const handleRoomReady = useCallback((room: Room) => {
    setSession((prev) => (prev ? { ...prev, room } : prev));
    setInvite('');
    clearInviteFromUrl();
    toast({
      kind: 'success',
      title: 'Private room sealed',
      detail: 'You and your person are now connected end to end.',
    });
  }, [toast]);

  const handleRoomDissolved = useCallback(() => {
    setSession((prev) => (prev ? { ...prev, room: null } : prev));
  }, []);

  if (boot === 'loading') {
    return (
      <div className="boot-screen">
        <div className="aurora" aria-hidden="true">
          <span className="aurora-blob aurora-blob--mint" />
          <span className="aurora-blob aurora-blob--iris" />
          <span className="aurora-grain" />
        </div>
        <div className="boot-core" role="status" aria-live="polite">
          <BrandMark size={58} />
          <div className="boot-word">sotto</div>
          <div className="boot-status"><LoaderCircle size={15} className="spin" /> Opening your private room…</div>
        </div>
      </div>
    );
  }

  if (boot === 'error') {
    return (
      <div className="boot-screen">
        <div className="aurora" aria-hidden="true">
          <span className="aurora-blob aurora-blob--mint" />
          <span className="aurora-blob aurora-blob--iris" />
          <span className="aurora-grain" />
        </div>
        <div className="boot-core boot-core--error">
          <span className="boot-error-icon"><ShieldAlert size={28} /></span>
          <div className="boot-word">sotto</div>
          <h1>We couldn&apos;t reach the relay.</h1>
          <p>{bootError || 'Check that the Sotto server is running and try again.'}</p>
          <button type="button" className="btn btn-primary" onClick={() => void bootApp()}>
            <RefreshCw size={16} /> Try again
          </button>
        </div>
      </div>
    );
  }

  let screen: ReactNode;
  if (!session) {
    screen = <AuthScreen initialInvite={invite || undefined} onAuthed={handleAuthed} />;
  } else if (!identity) {
    screen = (
      <LockedScreen
        session={session}
        onUnlocked={handleUnlocked}
        onSignOut={() => { void handleSignOut(); }}
      />
    );
  } else if (!session.room || session.room.members.length < 2) {
    screen = (
      <PairScreen
        session={session}
        initialInvite={invite || undefined}
        onRoomReady={handleRoomReady}
        onLock={handleLock}
        onSignOut={() => { void handleSignOut(); }}
        toast={toast}
      />
    );
  } else {
    screen = (
      <ChatShell
        key={session.room.id}
        session={session}
        identity={identity}
        onLock={handleLock}
        onSignOut={() => { void handleSignOut(); }}
        onRoomDissolved={handleRoomDissolved}
        toast={toast}
      />
    );
  }

  return (
    <>
      {screen}
      <ToastHost toasts={toasts} onDismiss={dismissToast} />
    </>
  );
}
