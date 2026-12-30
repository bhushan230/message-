import type { Envelope, KeyBundle, MediaPayload, MessagePayload, PublicJwk } from './lib/crypto';

export interface User {
  id: string;
  username: string;
  createdAt: number;
}

export interface SessionUser extends User {
  authSalt: string;
  authIter: number;
  wrapSalt: string;
  wrapIter: number;
  keyBundle: KeyBundle;
}

export interface AvatarMeta {
  updatedAt: number;
  size: number;
}

export interface Member {
  id: string;
  username: string;
  encPub: PublicJwk;
  sigPub: PublicJwk;
  joinedAt: number;
  lastSeen: number | null;
  avatar: AvatarMeta | null;
}

export interface Room {
  id: string;
  createdAt: number;
  members: Member[];
}

export interface SessionInfo {
  user: SessionUser;
  room: Room | null;
}

export type ServerStatus = 'sent' | 'delivered' | 'read';

export interface ServerMessage {
  id: string;
  senderId: string;
  createdAt: number;
  envelope: Envelope;
  status: ServerStatus;
  deliveredAt: number | null;
  readAt: number | null;
  vanishAt: number | null;
}

export type ClientStatus = 'sending' | 'sent' | 'delivered' | 'read' | 'failed';

export interface ChatMessage {
  id: string;
  senderId: string;
  createdAt: number;
  status: ClientStatus;
  deliveredAt: number | null;
  readAt: number | null;
  vanishAt: number | null;
  payload: MessagePayload;
  mediaUrl?: string | null;
  mediaLoading?: boolean;
  reactions: { me?: string; peer?: string };
  vanishing?: boolean;
}

export interface GifItem {
  id: string;
  file: string;
  title: string;
  categories: string[];
  tags: string;
  width: number;
  height: number;
  credit: string;
}

export interface ToastInput {
  kind: 'info' | 'success' | 'warning' | 'error';
  title: string;
  detail?: string;
  duration?: number;
}

export interface ToastItem extends ToastInput {
  id: number;
}

export type ToastFn = (toast: ToastInput) => void;

export interface CallFingerprint {
  callId: string;
  mode: 'audio' | 'video';
  direction: 'incoming' | 'outgoing';
}

export type { Envelope, KeyBundle, MediaPayload, MessagePayload, PublicJwk };
