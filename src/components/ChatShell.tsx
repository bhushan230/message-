import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { io, type Socket } from 'socket.io-client';
import {
  ArrowDown, EyeOff, Flame, LoaderCircle, LockKeyhole, ShieldAlert, ShieldCheck, X,
} from 'lucide-react';
import { ApiError, api, fetchEncryptedAvatar, fetchEncryptedBlob } from '../lib/api';
import {
  computeSafetyNumber, decryptAttachment, derivePairKey, encryptAttachment, openAvatar, openMessage, openSignal,
  sealAvatar, sealMessage, sealSignal, type Identity, type MediaPayload, type MessagePayload,
} from '../lib/crypto';
import { avatarErrorMessage, processAvatarImage } from '../lib/avatar';
import { dayKey, displayName, formatClock, formatDayLabel, formatLastSeen, uid } from '../lib/format';
import { playMessagePop, playSendTick, playVanish } from '../lib/tones';
import { useCall } from '../hooks/useCall';
import type {
  AvatarMeta, ChatMessage, ClientStatus, GifItem, Member, Room, ServerMessage, ServerStatus, SessionInfo, ToastFn,
} from '../types';
import { CallOverlay } from './CallOverlay';
import { ChatHeader } from './ChatHeader';
import { Composer } from './Composer';
import { MessageBubble } from './MessageBubble';
import { SecurityDrawer } from './SecurityDrawer';
import { Sidebar } from './Sidebar';

interface ChatShellProps {
  session: SessionInfo;
  identity: Identity;
  onLock: () => void;
  onSignOut: () => void;
  onRoomDissolved: () => void;
  toast: ToastFn;
}

interface VanishNotice {
  id: string;
  at: number;
}

type TimelineItem =
  | { kind: 'msg'; id: string; at: number; msg: ChatMessage }
  | { kind: 'notice'; id: string; at: number };

const RANK: Record<ClientStatus, number> = { failed: 0, sending: 0, sent: 1, delivered: 2, read: 3 };
const RASTER_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif']);
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;

function applyServerStatus(
  m: ChatMessage,
  status: ServerStatus,
  deliveredAt: number | null,
  readAt: number | null,
  vanishAt: number | null,
): ChatMessage {
  if (RANK[status] <= RANK[m.status]) {
    // Never downgrade (read → delivered); still fill in missing timestamps.
    if (
      (deliveredAt ?? m.deliveredAt) === m.deliveredAt &&
      (readAt ?? m.readAt) === m.readAt &&
      (vanishAt ?? m.vanishAt) === m.vanishAt
    ) {
      return m;
    }
    return {
      ...m,
      deliveredAt: deliveredAt ?? m.deliveredAt,
      readAt: readAt ?? m.readAt,
      vanishAt: vanishAt ?? m.vanishAt,
    };
  }
  return {
    ...m,
    status,
    deliveredAt: deliveredAt ?? m.deliveredAt,
    readAt: readAt ?? m.readAt,
    vanishAt: vanishAt ?? m.vanishAt,
  };
}

export function ChatShell({ session, identity, onLock, onSignOut, onRoomDissolved, toast }: ChatShellProps) {
  const room = session.room as Room;
  const me = useMemo<Member>(
    () => room.members.find((m) => m.id === session.user.id) as Member,
    [room.members, session.user.id],
  );
  const partner = useMemo<Member>(
    () => room.members.find((m) => m.id !== session.user.id) as Member,
    [room.members, session.user.id],
  );
  const myUsername = session.user.username;

  // ---- Core state ---------------------------------------------------------
  const [pairKey, setPairKey] = useState<CryptoKey | null>(null);
  const [safetyNumber, setSafetyNumber] = useState<string | null>(null);
  const [avatarMeta, setAvatarMeta] = useState<Record<string, AvatarMeta | null>>(
    () => Object.fromEntries(room.members.map((m) => [m.id, m.avatar ?? null] as const)),
  );
  const [avatarUrls, setAvatarUrls] = useState<Record<string, string | null>>({});
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [gifs, setGifs] = useState<GifItem[] | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [notices, setNotices] = useState<VanishNotice[]>([]);
  const [socket, setSocket] = useState<Socket | null>(null);
  const [connected, setConnected] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [partnerOnline, setPartnerOnline] = useState(false);
  const [partnerLastSeen, setPartnerLastSeen] = useState<number | null>(partner.lastSeen);
  const [partnerTyping, setPartnerTyping] = useState(false);
  const [hasFocus, setHasFocus] = useState<boolean>(() => document.hasFocus());
  const [visible, setVisible] = useState<boolean>(() => document.visibilityState === 'visible');
  const [manualShield, setManualShield] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [lightbox, setLightbox] = useState<{ url: string; mime: string; title: string } | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [atBottom, setAtBottom] = useState(true);
  const [, setClockTick] = useState(0);

  // ---- Refs ---------------------------------------------------------------
  const messagesRef = useRef<ChatMessage[]>([]);
  const socketRef = useRef<Socket | null>(null);
  const loadedRef = useRef(false);
  const objectUrlsRef = useRef<Map<string, string>>(new Map());
  const avatarUrlsRef = useRef<Map<string, string>>(new Map());
  const mediaLoadingRef = useRef<Set<string>>(new Set());
  const ackedRef = useRef<Set<string>>(new Set());
  const readSentRef = useRef<Set<string>>(new Set());
  const vanishingRef = useRef<Set<string>>(new Set());
  const vanishedRef = useRef<Set<string>>(new Set());
  const fallbackTimersRef = useRef<Map<string, number>>(new Map());
  const noticeTimersRef = useRef<Set<number>>(new Set());
  const shieldTimerRef = useRef<number | null>(null);
  const lastShotRef = useRef(0);
  const emitEphRef = useRef<(payload: unknown) => void>(() => undefined);
  const typingActiveRef = useRef(false);
  const typingTimerRef = useRef<number | null>(null);
  const partnerTypingTimerRef = useRef<number | null>(null);
  const leavingRef = useRef(false);
  const onRoomDissolvedRef = useRef(onRoomDissolved);
  onRoomDissolvedRef.current = onRoomDissolved;
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const streamRef = useRef<HTMLDivElement | null>(null);
  const atBottomRef = useRef(true);
  const autoFollowRef = useRef(true);
  const didInitialScrollRef = useRef(false);
  const copiedWarnedRef = useRef(false);

  const commitMessages = useCallback((updater: (prev: ChatMessage[]) => ChatMessage[]) => {
    const next = updater(messagesRef.current);
    messagesRef.current = next;
    setMessages(next);
  }, []);

  const myAvatarMeta = avatarMeta[me.id] ?? null;
  const partnerAvatarMeta = avatarMeta[partner.id] ?? null;
  const myAvatarUrl = avatarUrls[me.id] ?? null;
  const partnerAvatarUrl = avatarUrls[partner.id] ?? null;

  // ---- Pair key + safety number ------------------------------------------
  useEffect(() => {
    let cancelled = false;
    setPairKey(null);
    setSafetyNumber(null);
    derivePairKey(identity, me.id, partner.id, partner.encPub)
      .then((key) => {
        if (!cancelled) setPairKey(key);
      })
      .catch((err) => console.warn('[sotto] could not derive pair key', err));
    computeSafetyNumber(
      { id: me.id, encPub: me.encPub, sigPub: me.sigPub },
      { id: partner.id, encPub: partner.encPub, sigPub: partner.sigPub },
    )
      .then((value) => {
        if (!cancelled) setSafetyNumber(value);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [identity, me, partner]);

  // ---- Encrypted profile photos ------------------------------------------
  useEffect(() => {
    if (!pairKey) return undefined;
    let cancelled = false;
    let committed = false;
    const created: string[] = [];
    const targets: Array<{ id: string; meta: AvatarMeta | null }> = [
      { id: me.id, meta: myAvatarMeta },
      { id: partner.id, meta: partnerAvatarMeta },
    ];

    void (async () => {
      const next: Record<string, string | null> = {};
      const nextMap = new Map<string, string>();
      for (const target of targets) {
        if (cancelled) return;
        if (!target.meta) {
          next[target.id] = null;
          continue;
        }
        try {
          const packed = await fetchEncryptedAvatar(target.id);
          if (cancelled) return;
          const plain = await openAvatar(pairKey, packed);
          if (cancelled) return;
          const url = URL.createObjectURL(new Blob([plain as unknown as BlobPart], { type: 'image/jpeg' }));
          created.push(url);
          next[target.id] = url;
          nextMap.set(target.id, url);
        } catch {
          if (cancelled) return;
          next[target.id] = null;
        }
      }
      if (cancelled) return;
      committed = true;
      for (const old of avatarUrlsRef.current.values()) {
        try { URL.revokeObjectURL(old); } catch { /* ignore */ }
      }
      avatarUrlsRef.current = nextMap;
      setAvatarUrls(next);
    })();

    return () => {
      cancelled = true;
      if (!committed) {
        for (const url of created) {
          try { URL.revokeObjectURL(url); } catch { /* ignore */ }
        }
      }
    };
  }, [pairKey, me.id, partner.id, myAvatarMeta, partnerAvatarMeta]);

  // ---- Local GIF library (served from our own origin) --------------------
  useEffect(() => {
    let cancelled = false;
    fetch('/gifs/manifest.json', { cache: 'force-cache' })
      .then((res) => {
        if (!res.ok) throw new Error('manifest');
        return res.json() as Promise<Record<string, GifItem> | GifItem[]>;
      })
      .then((data) => {
        if (cancelled) return;
        const list = Array.isArray(data) ? data : Object.values(data);
        setGifs(list.filter((g) => g && typeof g.file === 'string' && g.file.startsWith('/gifs/')));
      })
      .catch(() => {
        if (cancelled) return;
        setGifs([]);
        toast({ kind: 'warning', title: 'Reaction GIFs unavailable', detail: 'The local GIF library could not be loaded.' });
      });
    return () => {
      cancelled = true;
    };
  }, [toast]);

  // ---- Focus / visibility tracking ---------------------------------------
  useEffect(() => {
    const onFocus = () => setHasFocus(true);
    const onBlur = () => setHasFocus(false);
    const onVis = () => setVisible(document.visibilityState === 'visible');
    window.addEventListener('focus', onFocus);
    window.addEventListener('blur', onBlur);
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, []);

  // Keep relative "last seen" labels fresh.
  useEffect(() => {
    const timer = window.setInterval(() => setClockTick((v) => v + 1), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  // ---- Vanishing ----------------------------------------------------------
  const finalizeVanish = useCallback((id: string, playSound = true) => {
    if (vanishingRef.current.has(id) || vanishedRef.current.has(id)) return;
    const existing = messagesRef.current.find((m) => m.id === id);
    if (!existing) {
      vanishedRef.current.add(id);
      return;
    }
    vanishingRef.current.add(id);
    const url = objectUrlsRef.current.get(id);
    if (url) {
      try { URL.revokeObjectURL(url); } catch { /* ignore */ }
      objectUrlsRef.current.delete(id);
      setLightbox((prev) => (prev && prev.url === url ? null : prev));
    }
    mediaLoadingRef.current.delete(id);
    commitMessages((prev) => prev.map((m) => (m.id === id
      ? { ...m, vanishing: true, payload: { kind: 'text', text: '' }, mediaUrl: null, mediaLoading: false, reactions: {} }
      : m)));
    if (playSound) playVanish();

    const at = existing.createdAt;
    const t1 = window.setTimeout(() => {
      noticeTimersRef.current.delete(t1);
      vanishedRef.current.add(id);
      commitMessages((prev) => prev.filter((m) => m.id !== id));
      setNotices((prev) => (prev.some((n) => n.id === id) ? prev : [...prev, { id, at }]));
      const t2 = window.setTimeout(() => {
        noticeTimersRef.current.delete(t2);
        setNotices((prev) => prev.filter((n) => n.id !== id));
      }, 9000);
      noticeTimersRef.current.add(t2);
    }, 640);
    noticeTimersRef.current.add(t1);
  }, [commitMessages]);

  const scheduleFallbackVanish = useCallback((id: string, vanishAt: number) => {
    if (fallbackTimersRef.current.has(id)) return;
    const delay = Math.max(0, vanishAt - Date.now()) + 1400;
    const timer = window.setTimeout(() => {
      fallbackTimersRef.current.delete(id);
      finalizeVanish(id);
    }, delay);
    fallbackTimersRef.current.set(id, timer);
  }, [finalizeVanish]);

  // ---- Encrypted media ----------------------------------------------------
  const loadMedia = useCallback(async (id: string, media: MediaPayload) => {
    if (objectUrlsRef.current.has(id) || mediaLoadingRef.current.has(id)) return;
    mediaLoadingRef.current.add(id);
    try {
      const ciphertext = await fetchEncryptedBlob(media.blobId);
      const bytes = await decryptAttachment(ciphertext, media.key, media.iv);
      const target = messagesRef.current.find((m) => m.id === id);
      if (!target || target.vanishing || vanishingRef.current.has(id) || vanishedRef.current.has(id)) return;
      const url = URL.createObjectURL(new Blob([bytes as unknown as BlobPart], { type: media.mime }));
      objectUrlsRef.current.set(id, url);
      commitMessages((prev) => prev.map((m) => (m.id === id ? { ...m, mediaUrl: url, mediaLoading: false } : m)));
    } catch {
      commitMessages((prev) => prev.map((m) => (m.id === id && !m.vanishing ? { ...m, mediaLoading: false, mediaUrl: null } : m)));
    } finally {
      mediaLoadingRef.current.delete(id);
    }
  }, [commitMessages]);

  // ---- Message ingestion --------------------------------------------------
  const ackDelivered = useCallback((id: string) => {
    const s = socketRef.current;
    if (!s || !s.connected || ackedRef.current.has(id)) return;
    ackedRef.current.add(id);
    s.emit('message:delivered', { id }, (ack?: { ok?: boolean }) => {
      if (!ack?.ok) ackedRef.current.delete(id);
    });
  }, []);

  const ingestServerMessages = useCallback(async (
    list: ServerMessage[],
    opts: { ack?: boolean; silent?: boolean } = {},
  ) => {
    for (const sm of list) {
      const existing = messagesRef.current.find((m) => m.id === sm.id);
      if (existing) {
        commitMessages((prev) => prev.map((m) => (m.id === sm.id
          ? applyServerStatus(m, sm.status, sm.deliveredAt, sm.readAt, sm.vanishAt)
          : m)));
        if (sm.status === 'read' && sm.vanishAt) scheduleFallbackVanish(sm.id, sm.vanishAt);
        if (opts.ack && sm.senderId !== me.id && sm.status === 'sent') ackDelivered(sm.id);
        continue;
      }
      if (sm.senderId !== me.id && (vanishingRef.current.has(sm.id) || vanishedRef.current.has(sm.id))) continue;

      let payload: MessagePayload;
      try {
        payload = await openMessage({
          identity,
          myUserId: me.id,
          envelope: sm.envelope,
          roomId: room.id,
          peerSigPub: partner.sigPub,
        });
      } catch (err) {
        console.warn('[sotto] could not open message', sm.id, err);
        continue;
      }

      // Another path (socket vs. sync) may have inserted it while we awaited.
      const raced = messagesRef.current.find((m) => m.id === sm.id);
      if (raced) {
        commitMessages((prev) => prev.map((m) => (m.id === sm.id
          ? applyServerStatus(m, sm.status, sm.deliveredAt, sm.readAt, sm.vanishAt)
          : m)));
        if (sm.status === 'read' && sm.vanishAt) scheduleFallbackVanish(sm.id, sm.vanishAt);
        continue;
      }
      if (vanishingRef.current.has(sm.id) || vanishedRef.current.has(sm.id)) continue;

      const isMedia = payload.kind === 'gif' || payload.kind === 'image';
      const msg: ChatMessage = {
        id: sm.id,
        senderId: sm.senderId,
        createdAt: sm.createdAt,
        status: sm.status,
        deliveredAt: sm.deliveredAt,
        readAt: sm.readAt,
        vanishAt: sm.vanishAt,
        payload,
        mediaUrl: undefined,
        mediaLoading: isMedia,
        reactions: {},
      };
      commitMessages((prev) => {
        if (prev.some((m) => m.id === msg.id)) return prev;
        return [...prev, msg].sort((a, b) => a.createdAt - b.createdAt);
      });
      if (payload.kind !== 'text') void loadMedia(sm.id, payload.media);
      if (sm.status === 'read' && sm.vanishAt) scheduleFallbackVanish(sm.id, sm.vanishAt);
      if (sm.senderId !== me.id) {
        if (opts.ack) ackDelivered(sm.id);
        if (!opts.silent) playMessagePop();
      }
    }
  }, [identity, me.id, partner.sigPub, room.id, commitMessages, loadMedia, scheduleFallbackVanish, ackDelivered]);

  // ---- Socket lifecycle ---------------------------------------------------
  useEffect(() => {
    const s = io({
      withCredentials: true,
      autoConnect: false,
      transports: ['websocket', 'polling'],
      reconnectionDelay: 600,
      reconnectionDelayMax: 4000,
    });
    socketRef.current = s;
    setSocket(s);
    let syncing = false;
    let retryTimer: number | null = null;

    const sync = async () => {
      if (syncing || socketRef.current !== s) return;
      syncing = true;
      try {
        const res = await api<{ messages: ServerMessage[] }>('/messages');
        if (socketRef.current !== s) return;
        const serverIds = new Set(res.messages.map((m) => m.id));
        for (const m of [...messagesRef.current]) {
          if (!serverIds.has(m.id) && m.status !== 'sending' && m.status !== 'failed') {
            finalizeVanish(m.id);
          }
        }
        await ingestServerMessages(res.messages, { ack: true, silent: true });
        if (socketRef.current !== s) return;
        if (!loadedRef.current) {
          loadedRef.current = true;
          didInitialScrollRef.current = false;
          setLoaded(true);
        }
      } catch (err) {
        if (err instanceof ApiError) {
          if (err.code === 'NO_ROOM') {
            onRoomDissolvedRef.current();
            return;
          }
          if (err.code === 'UNAUTHENTICATED') return;
        }
        retryTimer = window.setTimeout(() => {
          retryTimer = null;
          if (socketRef.current === s && s.connected) void sync();
        }, 2500);
      } finally {
        syncing = false;
      }
    };

    const onConnect = () => {
      setConnected(true);
      ackedRef.current.clear();
      readSentRef.current.clear();
      void sync();
    };

    const onDisconnect = () => {
      setConnected(false);
      setPartnerTyping(false);
      ackedRef.current.clear();
      readSentRef.current.clear();
      typingActiveRef.current = false;
      if (typingTimerRef.current !== null) {
        window.clearTimeout(typingTimerRef.current);
        typingTimerRef.current = null;
      }
    };

    const onConnectError = (err: Error) => {
      if (String(err?.message || '').includes('UNAUTHENTICATED')) {
        window.dispatchEvent(new CustomEvent('sotto:unauthorized'));
      }
    };

    const onNew = (sm: ServerMessage) => {
      if (!sm || typeof sm.id !== 'string') return;
      if (sm.senderId !== me.id) {
        setPartnerTyping(false);
        if (partnerTypingTimerRef.current !== null) {
          window.clearTimeout(partnerTypingTimerRef.current);
          partnerTypingTimerRef.current = null;
        }
      }
      void ingestServerMessages([sm], { ack: true, silent: false });
    };

    const onStatus = (data: {
      id?: string; status?: ServerStatus; deliveredAt?: number | null; readAt?: number | null; vanishAt?: number | null;
    }) => {
      if (!data || typeof data.id !== 'string' || !data.status) return;
      const { id, status } = data;
      const deliveredAt = data.deliveredAt ?? null;
      const readAt = data.readAt ?? null;
      const vanishAt = data.vanishAt ?? null;
      commitMessages((prev) => prev.map((m) => (m.id === id
        ? applyServerStatus(m, status, deliveredAt, readAt, vanishAt)
        : m)));
      if (status === 'read' && vanishAt) scheduleFallbackVanish(id, vanishAt);
    };

    const onVanished = (data: { id?: string }) => {
      if (data && typeof data.id === 'string') finalizeVanish(data.id);
    };

    const onPresence = (data: { online?: string[]; lastSeen?: Record<string, number | null> }) => {
      if (!data) return;
      setPartnerOnline(Array.isArray(data.online) && data.online.includes(partner.id));
      const seen = data.lastSeen?.[partner.id];
      if (typeof seen === 'number' || seen === null) setPartnerLastSeen(seen ?? null);
    };

    const onProfileUpdate = (data: { userId?: string; avatar?: { updatedAt?: number; size?: number } | null }) => {
      if (!data || typeof data.userId !== 'string') return;
      if (data.userId !== me.id && data.userId !== partner.id) return;
      const meta = data.avatar && typeof data.avatar.updatedAt === 'number' && typeof data.avatar.size === 'number'
        ? { updatedAt: data.avatar.updatedAt, size: data.avatar.size }
        : null;
      setAvatarMeta((prev) => ({ ...prev, [data.userId as string]: meta }));
    };

    const onDissolved = () => {
      if (leavingRef.current) return;
      leavingRef.current = true;
      toast({
        kind: 'warning',
        title: `${displayName(partner.username)} dissolved the room`,
        detail: 'Every message and attachment was erased for both of you.',
      });
      onRoomDissolvedRef.current();
    };

    s.on('connect', onConnect);
    s.on('disconnect', onDisconnect);
    s.on('connect_error', onConnectError);
    s.on('message:new', onNew);
    s.on('message:status', onStatus);
    s.on('message:vanished', onVanished);
    s.on('presence:state', onPresence);
    s.on('profile:update', onProfileUpdate);
    s.on('pair:dissolved', onDissolved);
    s.connect();

    return () => {
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      s.removeAllListeners();
      s.disconnect();
      if (socketRef.current === s) socketRef.current = null;
    };
  }, [ingestServerMessages, finalizeVanish, scheduleFallbackVanish, commitMessages, toast, me.id, partner.id, partner.username]);

  useEffect(() => {
    if (!sidebarOpen) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSidebarOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [sidebarOpen]);

  // ---- Ephemeral encrypted events (typing, reactions, screenshot alerts) --
  const emitEphemeral = useCallback((payload: unknown) => {
    if (!socket || !pairKey || !socket.connected) return;
    void sealSignal(pairKey, payload)
      .then((sealed) => {
        if (socket.connected) socket.emit('eph', { payload: sealed });
      })
      .catch(() => undefined);
  }, [socket, pairKey]);

  useEffect(() => {
    emitEphRef.current = emitEphemeral;
    return () => { emitEphRef.current = () => undefined; };
  }, [emitEphemeral]);

  useEffect(() => {
    if (!socket || !pairKey) return undefined;
    const onEph = async (msg: { from?: string; payload?: { iv?: string; ct?: string } }) => {
      if (!msg || msg.from !== partner.id || !msg.payload?.iv || !msg.payload?.ct) return;
      const data = await openSignal<Record<string, unknown>>(pairKey, { iv: msg.payload.iv, ct: msg.payload.ct });
      if (!data || typeof data !== 'object') return;
      if (data.t === 'typing') {
        const on = data.on === true;
        setPartnerTyping(on);
        if (partnerTypingTimerRef.current !== null) {
          window.clearTimeout(partnerTypingTimerRef.current);
          partnerTypingTimerRef.current = null;
        }
        if (on) {
          partnerTypingTimerRef.current = window.setTimeout(() => {
            partnerTypingTimerRef.current = null;
            setPartnerTyping(false);
          }, 3500);
        }
      } else if (data.t === 'reaction') {
        const messageId = typeof data.messageId === 'string' ? data.messageId : '';
        const emoji = typeof data.emoji === 'string' ? data.emoji : '';
        if (!messageId) return;
        commitMessages((prev) => prev.map((m) => {
          if (m.id !== messageId || m.vanishing) return m;
          const reactions = { ...m.reactions };
          if (emoji) reactions.peer = emoji;
          else delete reactions.peer;
          return { ...m, reactions };
        }));
      } else if (data.t === 'screenshot') {
        setPartnerTyping(false);
        toast({
          kind: 'warning',
          title: `${displayName(partner.username)} tried to take a screenshot`,
          detail: 'It was blocked on their device and their chat was shielded.',
          duration: 6500,
        });
      }
    };
    socket.on('eph', onEph);
    return () => {
      socket.off('eph', onEph);
    };
  }, [socket, pairKey, partner.id, partner.username, commitMessages, toast]);

  // ---- Typing signals -----------------------------------------------------
  const stopTyping = useCallback(() => {
    if (typingTimerRef.current !== null) {
      window.clearTimeout(typingTimerRef.current);
      typingTimerRef.current = null;
    }
    if (!typingActiveRef.current) return;
    typingActiveRef.current = false;
    emitEphRef.current({ t: 'typing', on: false });
  }, []);

  const onTypingActivity = useCallback(() => {
    if (!typingActiveRef.current) {
      typingActiveRef.current = true;
      emitEphRef.current({ t: 'typing', on: true });
    }
    if (typingTimerRef.current !== null) window.clearTimeout(typingTimerRef.current);
    typingTimerRef.current = window.setTimeout(() => {
      typingTimerRef.current = null;
      if (typingActiveRef.current) {
        typingActiveRef.current = false;
        emitEphRef.current({ t: 'typing', on: false });
      }
    }, 2600);
  }, []);

  // ---- Sending ------------------------------------------------------------
  const sendPrepared = useCallback(async (
    payload: MessagePayload,
    opts: { localUrl?: string; blobId?: string; keepFailed?: boolean } = {},
  ): Promise<boolean> => {
    const id = uid();
    const createdAt = Date.now();
    let envelope;
    try {
      envelope = await sealMessage({
        identity,
        senderId: me.id,
        peerEncPub: partner.encPub,
        roomId: room.id,
        id,
        createdAt,
        payload,
      });
    } catch (err) {
      console.warn('[sotto] could not seal message', err);
      if (opts.localUrl) {
        try { URL.revokeObjectURL(opts.localUrl); } catch { /* ignore */ }
      }
      toast({ kind: 'error', title: 'Could not encrypt that message', detail: 'Please try again.' });
      return false;
    }
    if (opts.localUrl) objectUrlsRef.current.set(id, opts.localUrl);
    const optimistic: ChatMessage = {
      id,
      senderId: me.id,
      createdAt,
      status: 'sending',
      deliveredAt: null,
      readAt: null,
      vanishAt: null,
      payload,
      mediaUrl: opts.localUrl,
      mediaLoading: false,
      reactions: {},
    };
    commitMessages((prev) => [...prev, optimistic]);
    try {
      const res = await api<{ message: ServerMessage }>('/messages', {
        method: 'POST',
        body: { id, envelope, blobId: opts.blobId },
      });
      commitMessages((prev) => prev.map((m) => (m.id === id
        ? applyServerStatus(m, res.message.status, res.message.deliveredAt, res.message.readAt, res.message.vanishAt)
        : m)));
      playSendTick();
      return true;
    } catch (err) {
      const detail = err instanceof ApiError ? err.message : 'Check your connection and try again.';
      if (opts.keepFailed) {
        commitMessages((prev) => prev.map((m) => (m.id === id ? { ...m, status: 'failed', mediaLoading: false } : m)));
      } else {
        commitMessages((prev) => prev.filter((m) => m.id !== id));
        if (opts.localUrl) {
          try { URL.revokeObjectURL(opts.localUrl); } catch { /* ignore */ }
          objectUrlsRef.current.delete(id);
        }
      }
      toast({ kind: 'error', title: 'Message not sent', detail });
      return false;
    }
  }, [identity, me.id, partner.encPub, room.id, commitMessages, toast]);

  const handleSendText = useCallback(async (text: string): Promise<boolean> => {
    const ok = await sendPrepared({ kind: 'text', text });
    if (ok) stopTyping();
    return ok;
  }, [sendPrepared, stopTyping]);

  const handleSendImage = useCallback(async (file: File): Promise<boolean> => {
    if (!RASTER_TYPES.has(file.type)) {
      toast({ kind: 'warning', title: 'Unsupported image type', detail: 'Send a PNG, JPEG, WebP, GIF or AVIF image.' });
      return false;
    }
    if (file.size > MAX_IMAGE_BYTES) {
      toast({ kind: 'warning', title: 'Image is too large', detail: 'Keep encrypted images under 12 MB.' });
      return false;
    }
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await file.arrayBuffer());
    } catch {
      toast({ kind: 'error', title: 'Could not read that image' });
      return false;
    }
    if (bytes.byteLength === 0) {
      toast({ kind: 'warning', title: 'That image is empty' });
      return false;
    }
    let encrypted: { ciphertext: Uint8Array; key: string; iv: string };
    try {
      encrypted = await encryptAttachment(bytes);
    } catch {
      toast({ kind: 'error', title: 'Could not encrypt that image' });
      return false;
    }
    let uploaded: { id: string; size: number };
    try {
      uploaded = await api<{ id: string; size: number }>('/blobs', { method: 'POST', body: encrypted.ciphertext });
    } catch (err) {
      toast({
        kind: 'error',
        title: 'Image upload failed',
        detail: err instanceof ApiError ? err.message : 'Check your connection and try again.',
      });
      return false;
    }
    const localUrl = URL.createObjectURL(new Blob([bytes as unknown as BlobPart], { type: file.type }));
    const payload: MessagePayload = {
      kind: 'image',
      media: {
        blobId: uploaded.id,
        key: encrypted.key,
        iv: encrypted.iv,
        mime: file.type,
        name: file.name || 'image',
        size: bytes.byteLength,
      },
    };
    const ok = await sendPrepared(payload, { localUrl, blobId: uploaded.id, keepFailed: true });
    if (ok) stopTyping();
    return ok;
  }, [sendPrepared, stopTyping, toast]);

  const handleSendGif = useCallback(async (gif: GifItem): Promise<boolean> => {
    try {
      const res = await fetch(gif.file);
      if (!res.ok) throw new Error('GIF_UNAVAILABLE');
      const bytes = new Uint8Array(await res.arrayBuffer());
      const encrypted = await encryptAttachment(bytes);
      const uploaded = await api<{ id: string; size: number }>('/blobs', { method: 'POST', body: encrypted.ciphertext });
      const localUrl = URL.createObjectURL(new Blob([bytes as unknown as BlobPart], { type: 'image/webp' }));
      const payload: MessagePayload = {
        kind: 'gif',
        title: gif.title,
        media: {
          blobId: uploaded.id,
          key: encrypted.key,
          iv: encrypted.iv,
          mime: 'image/webp',
          name: `${gif.id}.webp`,
          size: bytes.byteLength,
          width: gif.width,
          height: gif.height,
        },
      };
      const ok = await sendPrepared(payload, { localUrl, blobId: uploaded.id, keepFailed: true });
      if (ok) stopTyping();
      return ok;
    } catch (err) {
      toast({
        kind: 'error',
        title: 'Could not send that GIF',
        detail: err instanceof ApiError ? err.message : 'Check your connection and try again.',
      });
      return false;
    }
  }, [sendPrepared, stopTyping, toast]);

  const handleReact = useCallback((id: string, emoji: string) => {
    const msg = messagesRef.current.find((m) => m.id === id);
    if (!msg || msg.vanishing) return;
    const current = msg.reactions.me;
    const next = !emoji || current === emoji ? undefined : emoji;
    commitMessages((prev) => prev.map((m) => {
      if (m.id !== id) return m;
      const reactions = { ...m.reactions };
      if (next) reactions.me = next;
      else delete reactions.me;
      return { ...m, reactions };
    }));
    emitEphRef.current({ t: 'reaction', messageId: id, emoji: next ?? '' });
  }, [commitMessages]);

  // ---- Profile photo upload / removal -------------------------------------
  const handleAvatarFile = useCallback(async (file: File) => {
    if (avatarBusy) return;
    if (!pairKey) {
      toast({ kind: 'warning', title: 'Encryption is still starting', detail: 'Try again in a moment.' });
      return;
    }
    setAvatarBusy(true);
    try {
      const bytes = await processAvatarImage(file);
      const sealed = await sealAvatar(pairKey, bytes);
      const res = await api<{ avatar: AvatarMeta }>('/profile/avatar', { method: 'PUT', body: sealed });
      setAvatarMeta((prev) => ({ ...prev, [me.id]: res.avatar }));
      toast({
        kind: 'success',
        title: 'Profile photo updated',
        detail: 'Sealed on your device — only your partner can see it.',
      });
    } catch (err) {
      toast({
        kind: 'error',
        title: 'Could not update profile photo',
        detail: err instanceof ApiError ? err.message : avatarErrorMessage(err),
      });
    } finally {
      setAvatarBusy(false);
    }
  }, [avatarBusy, pairKey, me.id, toast]);

  const handleAvatarRemove = useCallback(async () => {
    if (avatarBusy) return;
    setAvatarBusy(true);
    try {
      await api('/profile/avatar', { method: 'DELETE' });
      setAvatarMeta((prev) => ({ ...prev, [me.id]: null }));
      toast({ kind: 'success', title: 'Profile photo removed', detail: 'It was erased for both of you.' });
    } catch (err) {
      toast({
        kind: 'error',
        title: 'Could not remove profile photo',
        detail: err instanceof ApiError ? err.message : 'Check your connection and try again.',
      });
    } finally {
      setAvatarBusy(false);
    }
  }, [avatarBusy, me.id, toast]);

  // ---- Calls --------------------------------------------------------------
  const callApi = useCall({
    socket,
    pairKey,
    myUserId: me.id,
    partner,
    partnerOnline: partnerOnline && connected,
    toast,
  });
  const activeCall = callApi.call;
  const softShield = !hasFocus || !visible;
  // While veiled (unfocused, hidden tab or screenshot shield) the message rows
  // are not just covered — they are removed from the DOM entirely so no
  // plaintext lingers behind the overlay.
  const veiled = manualShield || softShield;

  useEffect(() => {
    if (veiled) setLightbox(null);
  }, [veiled]);

  useEffect(() => {
    if (activeCall) stopTyping();
  }, [activeCall, stopTyping]);

  // ---- Read receipts ------------------------------------------------------
  useEffect(() => {
    if (!socket || !connected || !loaded) return undefined;
    if (!hasFocus || !visible || manualShield || activeCall) return undefined;
    const pending = messages.filter((m) => (
      m.senderId === partner.id &&
      m.status !== 'read' &&
      !m.vanishing &&
      !readSentRef.current.has(m.id)
    ));
    if (pending.length === 0) return undefined;
    const timer = window.setTimeout(() => {
      for (const m of pending) {
        if (!socket.connected || readSentRef.current.has(m.id)) continue;
        readSentRef.current.add(m.id);
        socket.emit('message:read', { id: m.id }, (ack?: { ok?: boolean }) => {
          if (!ack?.ok) readSentRef.current.delete(m.id);
        });
      }
    }, 450);
    return () => window.clearTimeout(timer);
  }, [messages, socket, connected, loaded, hasFocus, visible, manualShield, activeCall, partner.id]);

  // ---- Screenshot deterrence + clipboard hygiene --------------------------
  const triggerScreenshot = useCallback(() => {
    const now = Date.now();
    if (now - lastShotRef.current < 900) return;
    lastShotRef.current = now;
    setManualShield(true);
    if (shieldTimerRef.current !== null) window.clearTimeout(shieldTimerRef.current);
    shieldTimerRef.current = window.setTimeout(() => {
      shieldTimerRef.current = null;
      setManualShield(false);
    }, 2200);
    emitEphRef.current({ t: 'screenshot', at: now });
    try {
      if (navigator.clipboard?.writeText) void navigator.clipboard.writeText('').catch(() => undefined);
    } catch { /* clipboard is best-effort */ }
    try { window.getSelection()?.removeAllRanges(); } catch { /* ignore */ }
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'PrintScreen') {
        e.preventDefault();
        triggerScreenshot();
        return;
      }
      if (e.metaKey && e.shiftKey && !e.altKey && !e.ctrlKey) {
        // macOS screenshots (⌘⇧3/4/5) and Windows Snipping Tool (Win+Shift+S).
        if (e.code === 'Digit3' || e.code === 'Digit4' || e.code === 'Digit5' || e.code === 'KeyS') {
          e.preventDefault();
          triggerScreenshot();
          return;
        }
      }
      // Block browser print / save dialogs so plaintext cannot be printed or
      // saved as a page. Menu-triggered printing is blanked by @media print.
      const mod = e.ctrlKey || e.metaKey;
      if (mod && !e.altKey) {
        const key = e.key.toLowerCase();
        if (key === 'p' || key === 's') {
          e.preventDefault();
          if (e.repeat) return;
          toast({
            kind: 'info',
            title: key === 'p' ? 'Printing is disabled' : 'Saving is disabled',
            detail: 'Messages stay inside Sotto so they can vanish without a trace.',
          });
        }
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'PrintScreen') {
        e.preventDefault();
        triggerScreenshot();
      }
    };
    const onBeforePrint = () => triggerScreenshot();
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('beforeprint', onBeforePrint);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('beforeprint', onBeforePrint);
    };
  }, [triggerScreenshot, toast]);

  useEffect(() => {
    const isEditable = (target: EventTarget | null, allowDrawer = false) => {
      const el = target as HTMLElement | null;
      if (!el || typeof el.closest !== 'function') return false;
      if (el.closest('input, textarea, [contenteditable="true"]')) return true;
      return allowDrawer && !!el.closest('.security-drawer, .lightbox');
    };
    const onCopy = (e: ClipboardEvent) => {
      if (isEditable(e.target, true)) return;
      e.preventDefault();
      if (!copiedWarnedRef.current) {
        copiedWarnedRef.current = true;
        toast({
          kind: 'info',
          title: 'Copying is disabled',
          detail: 'Messages stay inside Sotto so they can vanish without a trace.',
        });
      }
    };
    const onContextMenu = (e: MouseEvent) => {
      if (isEditable(e.target)) return;
      e.preventDefault();
    };
    const onDragStart = (e: DragEvent) => {
      const el = e.target as HTMLElement | null;
      if (!el || typeof el.closest !== 'function') return;
      if (el.closest('.chat-shell img, .chat-shell .bubble, .lightbox')) e.preventDefault();
    };
    const onSelectStart = (e: Event) => {
      const el = e.target as HTMLElement | null;
      if (!el || typeof el.closest !== 'function') return;
      if (el.closest('input, textarea, [contenteditable="true"], .security-drawer')) return;
      if (el.closest('.chat-shell')) e.preventDefault();
    };
    document.addEventListener('copy', onCopy);
    document.addEventListener('contextmenu', onContextMenu);
    document.addEventListener('dragstart', onDragStart);
    document.addEventListener('selectstart', onSelectStart);
    return () => {
      document.removeEventListener('copy', onCopy);
      document.removeEventListener('contextmenu', onContextMenu);
      document.removeEventListener('dragstart', onDragStart);
      document.removeEventListener('selectstart', onSelectStart);
    };
  }, [toast]);

  // Close lightbox on Escape.
  useEffect(() => {
    if (!lightbox) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setLightbox(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightbox]);

  // ---- Leaving / dissolving the room --------------------------------------
  const handleLeave = useCallback(async () => {
    if (leavingRef.current) return;
    leavingRef.current = true;
    setLeaving(true);
    try {
      await api('/pair/leave', { method: 'POST' });
      setDrawerOpen(false);
      toast({
        kind: 'success',
        title: 'Room dissolved',
        detail: 'Every message and attachment was erased for both of you.',
      });
      onRoomDissolvedRef.current();
    } catch (err) {
      leavingRef.current = false;
      setLeaving(false);
      toast({
        kind: 'error',
        title: 'Could not dissolve the room',
        detail: err instanceof ApiError ? err.message : 'Check your connection and try again.',
      });
    }
  }, [toast]);

  // ---- Object URL + timer cleanup on unmount ------------------------------
  useEffect(() => () => {
    for (const url of objectUrlsRef.current.values()) {
      try { URL.revokeObjectURL(url); } catch { /* ignore */ }
    }
    objectUrlsRef.current.clear();
    for (const url of avatarUrlsRef.current.values()) {
      try { URL.revokeObjectURL(url); } catch { /* ignore */ }
    }
    avatarUrlsRef.current.clear();
    for (const timer of fallbackTimersRef.current.values()) window.clearTimeout(timer);
    fallbackTimersRef.current.clear();
    for (const timer of noticeTimersRef.current) window.clearTimeout(timer);
    noticeTimersRef.current.clear();
    if (shieldTimerRef.current !== null) window.clearTimeout(shieldTimerRef.current);
    if (typingTimerRef.current !== null) window.clearTimeout(typingTimerRef.current);
    if (partnerTypingTimerRef.current !== null) window.clearTimeout(partnerTypingTimerRef.current);
  }, []);

  // ---- Timeline + scrolling ----------------------------------------------
  const timeline = useMemo<TimelineItem[]>(() => {
    const items: TimelineItem[] = [
      ...messages.map((msg) => ({ kind: 'msg' as const, id: msg.id, at: msg.createdAt, msg })),
      ...notices.map((n) => ({ kind: 'notice' as const, id: n.id, at: n.at })),
    ];
    items.sort((a, b) => a.at - b.at);
    return items;
  }, [messages, notices]);

  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 96;
    atBottomRef.current = near;
    setAtBottom(near);
    if (near) autoFollowRef.current = true;
  }, []);

  const jumpToLatest = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    autoFollowRef.current = true;
    atBottomRef.current = true;
    setAtBottom(true);
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }, []);

  // Scrolling up by hand pauses auto-follow; returning to the bottom resumes it.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return undefined;
    let touchY: number | null = null;
    const onWheel = (e: WheelEvent) => { if (e.deltaY < 0) autoFollowRef.current = false; };
    const onTouchStart = (e: TouchEvent) => { touchY = e.touches[0]?.clientY ?? null; };
    const onTouchMove = (e: TouchEvent) => {
      const y = e.touches[0]?.clientY;
      if (touchY !== null && y !== undefined && y > touchY + 6) autoFollowRef.current = false;
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'PageUp' || e.key === 'ArrowUp' || e.key === 'Home') autoFollowRef.current = false;
    };
    el.addEventListener('wheel', onWheel, { passive: true });
    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: true });
    el.addEventListener('keydown', onKey);
    return () => {
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('keydown', onKey);
    };
  }, []);

  // Keep the newest message in view when media finishes decoding and grows the stream.
  useEffect(() => {
    if (!loaded) return undefined;
    const el = scrollRef.current;
    const stream = streamRef.current;
    if (!el || !stream || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => {
      if (autoFollowRef.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(stream);
    return () => observer.disconnect();
  }, [loaded]);

  useEffect(() => {
    if (!loaded || veiled) return;
    const el = scrollRef.current;
    if (!el) return;
    if (!didInitialScrollRef.current) {
      didInitialScrollRef.current = true;
      autoFollowRef.current = true;
      atBottomRef.current = true;
      setAtBottom(true);
      el.scrollTop = el.scrollHeight;
      return;
    }
    const last = timeline[timeline.length - 1];
    const lastIsSendingMine = last?.kind === 'msg' && last.msg.senderId === me.id && last.msg.status === 'sending';
    if (autoFollowRef.current || lastIsSendingMine) {
      autoFollowRef.current = true;
      atBottomRef.current = true;
      setAtBottom(true);
      el.scrollTop = el.scrollHeight;
    }
  }, [timeline, partnerTyping, loaded, me.id, veiled]);

  const openMedia = useCallback((url: string, mime: string, title: string) => {
    setLightbox({ url, mime, title });
  }, []);

  // ---- Derived display values --------------------------------------------
  const safePresence = connected && partnerOnline ? 'Online' : formatLastSeen(partnerLastSeen);

  return (
    <div className="chat-shell" data-connected={connected ? 'true' : 'false'} data-loaded={loaded ? 'true' : 'false'}>
      <Sidebar
        open={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
        partner={partner}
        partnerAvatarUrl={partnerAvatarUrl}
        room={room}
        online={partnerOnline}
        connected={connected}
        typing={partnerTyping}
        partnerStatus={safePresence}
        safetyNumber={safetyNumber}
        onOpenSecurity={() => {
          setSidebarOpen(false);
          setDrawerOpen(true);
        }}
        onLock={onLock}
        onSignOut={onSignOut}
      />
      {sidebarOpen && (
        <button
          type="button"
          className="sidebar-scrim"
          aria-label="Close room details"
          onClick={() => setSidebarOpen(false)}
        />
      )}

      <main className="chat-main">
        <ChatHeader
          partner={partner}
          partnerAvatarUrl={partnerAvatarUrl}
          online={partnerOnline}
          connected={connected}
          typing={partnerTyping}
          secondsAgoLabel={safePresence}
          onOpenMenu={() => setSidebarOpen(true)}
          onOpenSecurity={() => setDrawerOpen(true)}
          onAudioCall={() => { void callApi.startCall('audio'); }}
          onVideoCall={() => { void callApi.startCall('video'); }}
          onLock={onLock}
        />

        <div className="chat-body">
          <div className="chat-scroll" ref={scrollRef} onScroll={onScroll} data-testid="chat-scroll">
            <div className="chat-stream" ref={streamRef}>
              <div className="chat-intro">
                <span className="chat-intro-icon"><LockKeyhole size={15} /></span>
                <div>
                  <strong>End-to-end encrypted · vanishes on read</strong>
                  <span>
                    Messages, GIFs and images are sealed on your device. Each one dissolves 10 seconds after it&apos;s read —
                    here, there and on the server.
                  </span>
                </div>
              </div>

              {!loaded && (
                <div className="chat-loading" role="status">
                  <LoaderCircle size={18} className="spin" />
                  <span>Decrypting your conversation on this device…</span>
                </div>
              )}

              {loaded && !veiled && timeline.length === 0 && (
                <div className="chat-empty" data-testid="chat-empty">
                  <span className="chat-empty-orb"><Flame size={26} /></span>
                  <h3>The room is quiet.</h3>
                  <p>
                    Say something to {displayName(partner.username)}. It will exist only until they read it — then it
                    vanishes everywhere.
                  </p>
                </div>
              )}

              {!veiled && timeline.map((item, idx) => {
                const prev = idx > 0 ? timeline[idx - 1] : null;
                const showDay = !prev || dayKey(prev.at) !== dayKey(item.at);
                return (
                  <Fragment key={`${item.kind}-${item.id}`}>
                    {showDay && (
                      <div className="day-sep">
                        <span>{formatDayLabel(item.at)}</span>
                      </div>
                    )}
                    {item.kind === 'msg' ? (
                      <MessageBubble
                        message={item.msg}
                        isMine={item.msg.senderId === me.id}
                        onReact={handleReact}
                        onOpenMedia={openMedia}
                      />
                    ) : (
                      <div className="vanish-notice" data-vanish-id={item.id}>
                        <span className="vanish-notice-icon"><Flame size={13} /></span>
                        <span>Message vanished after read</span>
                        <time dateTime={new Date(item.at).toISOString()}>{formatClock(item.at)}</time>
                      </div>
                    )}
                  </Fragment>
                );
              })}

              {partnerTyping && loaded && (
                <div className="typing-bubble" aria-label={`${displayName(partner.username)} is typing`}>
                  <span /><span /><span />
                </div>
              )}
            </div>
          </div>

          {!atBottom && loaded && (
            <button type="button" className="jump-latest" onClick={jumpToLatest}>
              <ArrowDown size={15} /> Latest
            </button>
          )}

          <Composer
            partnerName={displayName(partner.username)}
            gifs={gifs}
            connected={connected}
            onSendText={handleSendText}
            onSendGif={handleSendGif}
            onSendImage={handleSendImage}
            onTypingActivity={onTypingActivity}
            onStopTyping={stopTyping}
            toast={toast}
          />
        </div>
      </main>

      {!manualShield && softShield && (
        <div className="privacy-shield privacy-shield--soft" aria-hidden="true" data-testid="privacy-veil">
          <div className="shield-core shield-core--soft">
            <span className="shield-emblem shield-emblem--soft"><EyeOff size={28} /></span>
            <span className="shield-eyebrow">Out of focus</span>
            <h2>Conversation hidden.</h2>
            <p>
              {!visible
                ? 'Sotto is in the background. Come back when you\u2019re ready to pick up where you left off.'
                : 'Click back into the window to bring your conversation back.'}
            </p>
          </div>
        </div>
      )}

      {manualShield && (
        <div
          className="privacy-shield privacy-shield--critical"
          role="alertdialog"
          aria-modal="true"
          aria-label="Screenshot blocked"
          data-testid="screenshot-shield"
        >
          <div className="shield-core">
            <span className="shield-emblem"><ShieldAlert size={34} /></span>
            <span className="shield-eyebrow">Privacy shield engaged</span>
            <h2>Screenshot blocked.</h2>
            <p>
              This conversation is hidden. {displayName(partner.username)} has been notified that a capture was attempted.
            </p>
            <div className="shield-chips">
              <span><EyeOff size={13} /> Clipboard wiped</span>
              <span><ShieldCheck size={13} /> Partner alerted</span>
            </div>
          </div>
        </div>
      )}

      <SecurityDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        myUsername={myUsername}
        myAvatarUrl={myAvatarUrl}
        partnerAvatarUrl={partnerAvatarUrl}
        avatarBusy={avatarBusy}
        onAvatarFile={handleAvatarFile}
        onAvatarRemove={handleAvatarRemove}
        partner={partner}
        room={room}
        safetyNumber={safetyNumber}
        online={partnerOnline}
        leaving={leaving}
        onLeave={() => void handleLeave()}
        onLock={onLock}
        onSignOut={onSignOut}
        toast={toast}
      />

      <CallOverlay
        callApi={callApi}
        partner={partner}
        meUsername={myUsername}
        partnerAvatarUrl={partnerAvatarUrl}
        myAvatarUrl={myAvatarUrl}
      />

      {lightbox && !veiled && (
        <div className="lightbox" role="dialog" aria-modal="true" aria-label={lightbox.title} data-testid="lightbox">
          <button
            type="button"
            className="lightbox-backdrop"
            aria-label="Close image"
            onClick={() => setLightbox(null)}
          />
          <figure className="lightbox-figure">
            <img src={lightbox.url} alt={lightbox.title} draggable={false} />
            <figcaption>
              <span>{lightbox.title}</span>
              <button type="button" className="lightbox-close" onClick={() => setLightbox(null)} aria-label="Close image">
                <X size={18} />
              </button>
            </figcaption>
          </figure>
        </div>
      )}
    </div>
  );
}
