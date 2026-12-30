/**
 * Sotto server — zero-knowledge relay for two people.
 *
 * The server only ever sees:
 *   - usernames and scrypt-hashed login verifiers (never passwords)
 *   - password-wrapped private key bundles (it cannot decrypt them)
 *   - opaque, signed ciphertext envelopes
 *   - opaque encrypted attachments and profile photos
 *
 * It deletes every message (and its attachment) 10 seconds after the recipient
 * reads it, and broadcasts the deletion to both devices.
 */
import express from 'express';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Server as SocketServer } from 'socket.io';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
// Optional local config lives in .env (git-ignored). Real environment variables win.
try {
  process.loadEnvFile(path.join(ROOT, '.env'));
} catch {
  /* no .env file — use the process environment */
}
const DATA_DIR = process.env.SOTTO_DATA || path.join(ROOT, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const AVATAR_DIR = path.join(DATA_DIR, 'avatars');
const DIST_DIR = path.join(ROOT, 'dist');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
fs.mkdirSync(AVATAR_DIR, { recursive: true });

const PORT = Number(process.env.PORT || 8787);
const IS_PROD = process.env.NODE_ENV === 'production';
const SECURE_COOKIE = process.env.SOTTO_SECURE_COOKIE === '1';
const VANISH_MS = 10_000;
const INVITE_TTL_MS = 10 * 60 * 1000;
const SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_BLOB_BYTES = 16 * 1024 * 1024;
const MAX_AVATAR_BYTES = 2 * 1024 * 1024;
const MIN_AVATAR_BYTES = 28; // 12-byte IV + 16-byte GCM tag
const MAX_MESSAGES_PER_ROOM = 500;
const MAX_BLOBS_PER_ROOM = 120;
const COOKIE_NAME = 'sotto_session';
const B64U_RE = /^[A-Za-z0-9_-]+$/;
const USERNAME_RE = /^[a-z0-9_]{3,20}$/;
const INVITE_RE = /^[A-Z2-9]{4}-[A-Z2-9]{4}$/;
const INVITE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------
const db = new DatabaseSync(path.join(DATA_DIR, 'sotto.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    auth_hash TEXT NOT NULL,
    server_salt TEXT NOT NULL,
    auth_salt TEXT NOT NULL,
    auth_iter INTEGER NOT NULL,
    wrap_salt TEXT NOT NULL,
    wrap_iter INTEGER NOT NULL,
    key_bundle TEXT NOT NULL,
    enc_pub TEXT NOT NULL,
    sig_pub TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_seen INTEGER
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS invites (
    code TEXT PRIMARY KEY,
    creator_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_by TEXT
  );

  CREATE TABLE IF NOT EXISTS rooms (
    id TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS room_members (
    room_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    joined_at INTEGER NOT NULL,
    PRIMARY KEY (room_id, user_id)
  );

  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    sender_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    envelope TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'sent',
    delivered_at INTEGER,
    read_at INTEGER,
    vanish_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS blobs (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    uploader_id TEXT NOT NULL,
    message_id TEXT,
    size INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS avatars (
    user_id TEXT PRIMARY KEY,
    size INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
  CREATE INDEX IF NOT EXISTS idx_members_user ON room_members(user_id);
  CREATE INDEX IF NOT EXISTS idx_messages_room ON messages(room_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_messages_vanish ON messages(vanish_at);
  CREATE INDEX IF NOT EXISTS idx_blobs_message ON blobs(message_id);
  CREATE INDEX IF NOT EXISTS idx_blobs_room ON blobs(room_id);
  CREATE INDEX IF NOT EXISTS idx_invites_creator ON invites(creator_id);
`);

const q = {
  userById: db.prepare('SELECT * FROM users WHERE id = ?'),
  userByName: db.prepare('SELECT * FROM users WHERE username = ?'),
  insertUser: db.prepare(`INSERT INTO users
    (id, username, auth_hash, server_salt, auth_salt, auth_iter, wrap_salt, wrap_iter, key_bundle, enc_pub, sig_pub, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
  touchSeen: db.prepare('UPDATE users SET last_seen = ? WHERE id = ?'),

  insertSession: db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)'),
  sessionByHash: db.prepare('SELECT * FROM sessions WHERE token_hash = ?'),
  deleteSession: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
  purgeSessions: db.prepare('DELETE FROM sessions WHERE expires_at < ?'),

  insertInvite: db.prepare('INSERT INTO invites (code, creator_id, created_at, expires_at) VALUES (?, ?, ?, ?)'),
  inviteByCode: db.prepare('SELECT * FROM invites WHERE code = ?'),
  deleteInvitesByCreator: db.prepare('DELETE FROM invites WHERE creator_id = ?'),
  markInviteUsed: db.prepare('UPDATE invites SET used_by = ? WHERE code = ?'),
  purgeInvites: db.prepare('DELETE FROM invites WHERE expires_at < ?'),

  insertRoom: db.prepare('INSERT INTO rooms (id, created_at) VALUES (?, ?)'),
  roomById: db.prepare('SELECT * FROM rooms WHERE id = ?'),
  deleteRoom: db.prepare('DELETE FROM rooms WHERE id = ?'),
  insertMember: db.prepare('INSERT INTO room_members (room_id, user_id, joined_at) VALUES (?, ?, ?)'),
  memberByUser: db.prepare('SELECT * FROM room_members WHERE user_id = ?'),
  membersByRoom: db.prepare(`SELECT u.id, u.username, u.enc_pub, u.sig_pub, u.last_seen, rm.joined_at,
      a.size AS avatar_size, a.updated_at AS avatar_updated_at
    FROM room_members rm JOIN users u ON u.id = rm.user_id
    LEFT JOIN avatars a ON a.user_id = u.id
    WHERE rm.room_id = ? ORDER BY rm.joined_at ASC, u.username ASC`),
  deleteMembersByRoom: db.prepare('DELETE FROM room_members WHERE room_id = ?'),

  insertMessage: db.prepare(`INSERT INTO messages
    (id, room_id, sender_id, created_at, envelope, status) VALUES (?, ?, ?, ?, ?, 'sent')`),
  messageById: db.prepare('SELECT * FROM messages WHERE id = ?'),
  messagesByRoom: db.prepare(`SELECT * FROM messages WHERE room_id = ? AND (vanish_at IS NULL OR vanish_at > ?)
    ORDER BY created_at ASC`),
  countMessagesByRoom: db.prepare('SELECT COUNT(*) AS n FROM messages WHERE room_id = ?'),
  oldestMessageByRoom: db.prepare('SELECT id FROM messages WHERE room_id = ? ORDER BY created_at ASC LIMIT 1'),
  markDelivered: db.prepare("UPDATE messages SET status = 'delivered', delivered_at = ? WHERE id = ? AND status = 'sent'"),
  markRead: db.prepare("UPDATE messages SET status = 'read', read_at = ?, vanish_at = ? WHERE id = ?"),
  deleteMessage: db.prepare('DELETE FROM messages WHERE id = ?'),
  dueMessages: db.prepare('SELECT id FROM messages WHERE vanish_at IS NOT NULL AND vanish_at <= ?'),
  readMessages: db.prepare('SELECT id, vanish_at FROM messages WHERE vanish_at IS NOT NULL AND vanish_at > ?'),
  deleteMessagesByRoom: db.prepare('DELETE FROM messages WHERE room_id = ?'),

  insertBlob: db.prepare('INSERT INTO blobs (id, room_id, uploader_id, message_id, size, created_at) VALUES (?, ?, ?, NULL, ?, ?)'),
  blobById: db.prepare('SELECT * FROM blobs WHERE id = ?'),
  attachBlob: db.prepare('UPDATE blobs SET message_id = ? WHERE id = ? AND message_id IS NULL'),
  blobsByMessage: db.prepare('SELECT id FROM blobs WHERE message_id = ?'),
  blobsByRoom: db.prepare('SELECT id FROM blobs WHERE room_id = ?'),
  countBlobsByRoom: db.prepare('SELECT COUNT(*) AS n FROM blobs WHERE room_id = ?'),
  orphanBlobs: db.prepare('SELECT id FROM blobs WHERE message_id IS NULL AND created_at < ?'),
  deleteBlob: db.prepare('DELETE FROM blobs WHERE id = ?'),

  avatarByUser: db.prepare('SELECT * FROM avatars WHERE user_id = ?'),
  upsertAvatar: db.prepare(`INSERT INTO avatars (user_id, size, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET size = excluded.size, updated_at = excluded.updated_at`),
  deleteAvatar: db.prepare('DELETE FROM avatars WHERE user_id = ?'),
};

// A stable process secret used only to make unknown-user auth params
// indistinguishable from real ones.
const secretPath = path.join(DATA_DIR, 'secret.key');
let serverSecret;
try {
  serverSecret = fs.readFileSync(secretPath);
} catch {
  serverSecret = crypto.randomBytes(32);
  fs.writeFileSync(secretPath, serverSecret, { mode: 0o600 });
}

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------
const b64u = (buf) => Buffer.from(buf).toString('base64url');
const sha256hex = (value) => crypto.createHash('sha256').update(value).digest('hex');
const hmac = (label) => crypto.createHmac('sha256', serverSecret).update(label).digest();
const randomId = (prefix, bytes = 12) => `${prefix}_${b64u(crypto.randomBytes(bytes))}`;
const now = () => Date.now();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isB64u(value, min = 1, max = 100000) {
  return typeof value === 'string' && value.length >= min && value.length <= max && B64U_RE.test(value);
}

function isPublicJwk(jwk) {
  if (!jwk || typeof jwk !== 'object') return false;
  return (
    jwk.kty === 'EC' &&
    jwk.crv === 'P-256' &&
    typeof jwk.x === 'string' &&
    typeof jwk.y === 'string' &&
    jwk.x.length >= 40 && jwk.x.length <= 64 &&
    jwk.y.length >= 40 && jwk.y.length <= 64 &&
    B64U_RE.test(jwk.x) && B64U_RE.test(jwk.y) &&
    jwk.d === undefined
  );
}

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (!k) continue;
    try { out[k] = decodeURIComponent(v); } catch { out[k] = v; }
  }
  return out;
}

function scryptHash(authKey, saltHex) {
  return crypto.scryptSync(authKey, Buffer.from(saltHex, 'hex'), 32, {
    N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024,
  }).toString('hex');
}

// ---------------------------------------------------------------------------
// Rate limiting (in-memory, per process)
// ---------------------------------------------------------------------------
const buckets = new Map();
function rateLimit(key, limit, windowMs) {
  const t = now();
  let b = buckets.get(key);
  if (!b || t >= b.resetAt) {
    b = { count: 0, resetAt: t + windowMs };
    buckets.set(key, b);
  }
  b.count += 1;
  return b.count <= limit;
}
setInterval(() => {
  const t = now();
  for (const [k, b] of buckets) if (t >= b.resetAt) buckets.delete(k);
}, 60_000).unref();

// ---------------------------------------------------------------------------
// Serialization helpers
// ---------------------------------------------------------------------------
function avatarMetaFor(userId) {
  const row = q.avatarByUser.get(userId);
  return row ? { updatedAt: row.updated_at, size: row.size } : null;
}

function getRoomForUser(userId) {
  const member = q.memberByUser.get(userId);
  if (!member) return null;
  const room = q.roomById.get(member.room_id);
  if (!room) return null;
  const members = q.membersByRoom.all(room.id).map((m) => ({
    id: m.id,
    username: m.username,
    encPub: JSON.parse(m.enc_pub),
    sigPub: JSON.parse(m.sig_pub),
    joinedAt: m.joined_at,
    lastSeen: m.last_seen ?? null,
    avatar: m.avatar_updated_at != null ? { updatedAt: m.avatar_updated_at, size: m.avatar_size } : null,
  }));
  return { id: room.id, createdAt: room.created_at, members };
}

function sessionPayload(userId) {
  const u = q.userById.get(userId);
  if (!u) return null;
  return {
    user: {
      id: u.id,
      username: u.username,
      createdAt: u.created_at,
      authSalt: u.auth_salt,
      authIter: u.auth_iter,
      wrapSalt: u.wrap_salt,
      wrapIter: u.wrap_iter,
      keyBundle: JSON.parse(u.key_bundle),
    },
    room: getRoomForUser(userId),
  };
}

function serializeMessage(row) {
  return {
    id: row.id,
    senderId: row.sender_id,
    createdAt: row.created_at,
    envelope: JSON.parse(row.envelope),
    status: row.status,
    deliveredAt: row.delivered_at ?? null,
    readAt: row.read_at ?? null,
    vanishAt: row.vanish_at ?? null,
  };
}

// ---------------------------------------------------------------------------
// Express app
// ---------------------------------------------------------------------------
const app = express();
app.disable('x-powered-by');
if (process.env.SOTTO_TRUST_PROXY === '1') app.set('trust proxy', 1);

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), display-capture=(), geolocation=(), payment=(), usb=()');
  if (SECURE_COOKIE) res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains');
  next();
});

const api = express.Router();

// Every API response is private; mutations must carry a custom header, which
// cross-origin HTML forms cannot send. Combined with SameSite=Strict cookies
// and the absence of CORS headers, this blocks CSRF.
api.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.get('x-sotto-client') !== 'web') {
    return res.status(403).json({ error: 'Missing client header', code: 'CSRF' });
  }
  next();
});

const jsonBody = express.json({ limit: '128kb' });

function requireAuth(req, res, next) {
  const token = parseCookies(req.headers.cookie)[COOKIE_NAME];
  if (!token || typeof token !== 'string') {
    return res.status(401).json({ error: 'Not signed in', code: 'UNAUTHENTICATED' });
  }
  const session = q.sessionByHash.get(sha256hex(token));
  if (!session || session.expires_at < now()) {
    if (session) q.deleteSession.run(session.token_hash);
    return res.status(401).json({ error: 'Session expired', code: 'UNAUTHENTICATED' });
  }
  const user = q.userById.get(session.user_id);
  if (!user) return res.status(401).json({ error: 'Not signed in', code: 'UNAUTHENTICATED' });
  req.user = user;
  req.sessionHash = session.token_hash;
  next();
}

function requireRoom(req, res, next) {
  const room = getRoomForUser(req.user.id);
  if (!room) return res.status(409).json({ error: 'You have not paired with anyone yet', code: 'NO_ROOM' });
  req.room = room;
  next();
}

function issueSession(req, res, userId) {
  const token = b64u(crypto.randomBytes(32));
  const t = now();
  q.insertSession.run(sha256hex(token), userId, t, t + SESSION_TTL_MS);
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'strict',
    secure: SECURE_COOKIE,
    maxAge: SESSION_TTL_MS,
    path: '/',
  });
}

function clientIp(req) {
  return req.ip || req.socket.remoteAddress || 'unknown';
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------
api.get('/auth/params', (req, res) => {
  if (!rateLimit(`params:${clientIp(req)}`, 180, 10 * 60 * 1000)) {
    return res.status(429).json({ error: 'Too many requests', code: 'RATE_LIMITED' });
  }
  const username = String(req.query.username || '').trim().toLowerCase();
  if (!username || username.length > 64) {
    return res.status(400).json({ error: 'Username required', code: 'BAD_USERNAME' });
  }
  const u = q.userByName.get(username);
  if (u) {
    return res.json({
      authSalt: u.auth_salt, authIter: u.auth_iter,
      wrapSalt: u.wrap_salt, wrapIter: u.wrap_iter,
    });
  }
  // Indistinguishable fake params so this endpoint cannot enumerate users.
  res.json({
    authSalt: b64u(hmac(`fake-auth-salt:${username}`).subarray(0, 16)),
    authIter: 600000,
    wrapSalt: b64u(hmac(`fake-wrap-salt:${username}`).subarray(0, 16)),
    wrapIter: 600000,
  });
});

api.post('/auth/register', jsonBody, (req, res) => {
  if (!rateLimit(`register:${clientIp(req)}`, 20, 60 * 60 * 1000)) {
    return res.status(429).json({ error: 'Too many sign-ups from this address', code: 'RATE_LIMITED' });
  }
  const body = req.body || {};
  const username = String(body.username || '').trim().toLowerCase();
  if (!USERNAME_RE.test(username)) {
    return res.status(400).json({ error: 'Username must be 3–20 characters: a–z, 0–9 or underscore', code: 'BAD_USERNAME' });
  }
  if (!isB64u(body.authKey, 40, 64)) return res.status(400).json({ error: 'Invalid auth key', code: 'BAD_AUTH' });
  if (!isB64u(body.authSalt, 16, 64) || !isB64u(body.wrapSalt, 16, 64)) {
    return res.status(400).json({ error: 'Invalid salt', code: 'BAD_AUTH' });
  }
  const authIter = Number(body.authIter);
  const wrapIter = Number(body.wrapIter);
  if (!Number.isInteger(authIter) || authIter < 100000 || authIter > 2000000 ||
      !Number.isInteger(wrapIter) || wrapIter < 100000 || wrapIter > 2000000) {
    return res.status(400).json({ error: 'Invalid KDF parameters', code: 'BAD_AUTH' });
  }
  if (!isPublicJwk(body.encPub) || !isPublicJwk(body.sigPub)) {
    return res.status(400).json({ error: 'Invalid public identity key', code: 'BAD_KEYS' });
  }
  const kb = body.keyBundle;
  if (!kb || typeof kb !== 'object' || kb.v !== 1 || !isB64u(kb.iv, 12, 32) || !isB64u(kb.ct, 64, 20000)) {
    return res.status(400).json({ error: 'Invalid key bundle', code: 'BAD_KEYS' });
  }
  if (q.userByName.get(username)) {
    return res.status(409).json({ error: 'That username is already taken', code: 'USERNAME_TAKEN' });
  }
  const serverSalt = crypto.randomBytes(16);
  const userId = randomId('u', 9);
  try {
    q.insertUser.run(
      userId, username,
      scryptHash(body.authKey, serverSalt.toString('hex')), serverSalt.toString('hex'),
      body.authSalt, authIter, body.wrapSalt, wrapIter,
      JSON.stringify({ v: 1, iv: kb.iv, ct: kb.ct }),
      JSON.stringify({ kty: 'EC', crv: 'P-256', x: body.encPub.x, y: body.encPub.y }),
      JSON.stringify({ kty: 'EC', crv: 'P-256', x: body.sigPub.x, y: body.sigPub.y }),
      now(),
    );
  } catch (err) {
    if (String(err?.message || '').includes('UNIQUE')) {
      return res.status(409).json({ error: 'That username is already taken', code: 'USERNAME_TAKEN' });
    }
    throw err;
  }
  issueSession(req, res, userId);
  res.status(201).json(sessionPayload(userId));
});

api.post('/auth/login', jsonBody, (req, res) => {
  if (!rateLimit(`login:${clientIp(req)}`, 30, 10 * 60 * 1000)) {
    return res.status(429).json({ error: 'Too many attempts. Try again later.', code: 'RATE_LIMITED' });
  }
  const username = String(req.body?.username || '').trim().toLowerCase();
  const authKey = req.body?.authKey;
  if (!username || !isB64u(authKey, 40, 64)) {
    return res.status(401).json({ error: 'Incorrect username or password', code: 'INVALID_CREDENTIALS' });
  }
  const u = q.userByName.get(username);
  if (!u) {
    // Do equivalent work for unknown users.
    scryptHash('invalid-auth-key-placeholder-000000000000000000', '00'.repeat(16));
    return res.status(401).json({ error: 'Incorrect username or password', code: 'INVALID_CREDENTIALS' });
  }
  const candidate = Buffer.from(scryptHash(authKey, u.server_salt), 'hex');
  const expected = Buffer.from(u.auth_hash, 'hex');
  if (candidate.length !== expected.length || !crypto.timingSafeEqual(candidate, expected)) {
    return res.status(401).json({ error: 'Incorrect username or password', code: 'INVALID_CREDENTIALS' });
  }
  issueSession(req, res, u.id);
  res.json(sessionPayload(u.id));
});

api.post('/auth/logout', (req, res) => {
  const token = parseCookies(req.headers.cookie)[COOKIE_NAME];
  if (token) q.deleteSession.run(sha256hex(token));
  res.clearCookie(COOKIE_NAME, { path: '/', httpOnly: true, sameSite: 'strict', secure: SECURE_COOKIE });
  res.status(204).end();
});

api.get('/me', requireAuth, (req, res) => {
  res.json(sessionPayload(req.user.id));
});

api.get('/room', requireAuth, (req, res) => {
  res.json({ room: getRoomForUser(req.user.id) });
});

// ---------------------------------------------------------------------------
// Pairing
// ---------------------------------------------------------------------------
function newInviteCode() {
  for (let attempt = 0; attempt < 20; attempt++) {
    let raw = '';
    for (let i = 0; i < 8; i++) raw += INVITE_ALPHABET[crypto.randomInt(INVITE_ALPHABET.length)];
    const code = `${raw.slice(0, 4)}-${raw.slice(4)}`;
    if (!q.inviteByCode.get(code)) return code;
  }
  throw new Error('Could not allocate invite code');
}

api.post('/pair/invite', requireAuth, (req, res) => {
  if (getRoomForUser(req.user.id)) {
    return res.status(409).json({ error: 'You are already paired', code: 'ALREADY_PAIRED' });
  }
  q.deleteInvitesByCreator.run(req.user.id);
  const code = newInviteCode();
  const t = now();
  const expiresAt = t + INVITE_TTL_MS;
  q.insertInvite.run(code, req.user.id, t, expiresAt);
  res.status(201).json({ code, expiresAt });
});

api.post('/pair/accept', requireAuth, jsonBody, (req, res) => {
  if (!rateLimit(`accept:${clientIp(req)}`, 60, 10 * 60 * 1000)) {
    return res.status(429).json({ error: 'Too many attempts', code: 'RATE_LIMITED' });
  }
  let code = String(req.body?.code || '').trim().toUpperCase().replace(/\s+/g, '');
  if (/^[A-Z2-9]{8}$/.test(code)) code = `${code.slice(0, 4)}-${code.slice(4)}`;
  if (!INVITE_RE.test(code)) {
    return res.status(404).json({ error: 'That invite code is not valid', code: 'INVITE_INVALID' });
  }
  const invite = q.inviteByCode.get(code);
  const t = now();
  if (!invite || invite.used_by || invite.expires_at < t) {
    return res.status(404).json({ error: 'That invite code is invalid or has expired', code: 'INVITE_INVALID' });
  }
  const creatorId = invite.creator_id;
  if (creatorId === req.user.id) {
    return res.status(400).json({ error: 'You cannot pair with yourself', code: 'SELF_PAIR' });
  }
  if (getRoomForUser(creatorId) || getRoomForUser(req.user.id)) {
    return res.status(409).json({ error: 'One of you is already paired', code: 'ALREADY_PAIRED' });
  }
  const roomId = randomId('r', 9);
  db.exec('BEGIN IMMEDIATE');
  try {
    q.insertRoom.run(roomId, t);
    q.insertMember.run(roomId, creatorId, t);
    q.insertMember.run(roomId, req.user.id, t + 1);
    q.markInviteUsed.run(req.user.id, code);
    q.deleteInvitesByCreator.run(creatorId);
    q.deleteInvitesByCreator.run(req.user.id);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  const room = getRoomForUser(req.user.id);
  for (const uid of [creatorId, req.user.id]) {
    io.in(`user:${uid}`).socketsJoin(`room:${roomId}`);
    io.to(`user:${uid}`).emit('pair:ready', { roomId });
  }
  emitPresence(roomId);
  res.status(201).json({ room });
});

api.post('/pair/leave', requireAuth, (req, res) => {
  const member = q.memberByUser.get(req.user.id);
  if (!member) return res.status(204).end();
  const roomId = member.room_id;
  purgeRoom(roomId);
  io.to(`room:${roomId}`).emit('pair:dissolved', { roomId });
  io.in(`room:${roomId}`).socketsLeave(`room:${roomId}`);
  res.status(204).end();
});

// ---------------------------------------------------------------------------
// Messages & blobs
// ---------------------------------------------------------------------------
api.get('/messages', requireAuth, requireRoom, (req, res) => {
  purgeDue();
  const t = now();
  const rows = q.messagesByRoom.all(req.room.id, t).map(serializeMessage);
  res.json({ messages: rows });
});

api.post('/messages', requireAuth, requireRoom, jsonBody, (req, res) => {
  const { id, envelope, blobId } = req.body || {};
  if (typeof id !== 'string' || !UUID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid message id', code: 'BAD_MESSAGE' });
  }
  if (!envelope || typeof envelope !== 'object') {
    return res.status(400).json({ error: 'Missing envelope', code: 'BAD_MESSAGE' });
  }
  const t = now();
  const { v, roomId, senderId, createdAt, epk, content, selfWrap, peerWrap, sig } = envelope;
  if (
    v !== 1 ||
    roomId !== req.room.id ||
    senderId !== req.user.id ||
    envelope.id !== id ||
    !Number.isSafeInteger(createdAt) ||
    Math.abs(createdAt - t) > 10 * 60 * 1000 ||
    !isPublicJwk(epk) ||
    !content || !isB64u(content.iv, 12, 32) || !isB64u(content.ct, 16, 48000) ||
    !selfWrap || !isB64u(selfWrap.iv, 12, 32) || !isB64u(selfWrap.ct, 16, 128) ||
    !peerWrap || !isB64u(peerWrap.iv, 12, 32) || !isB64u(peerWrap.ct, 16, 128) ||
    !isB64u(sig, 80, 100)
  ) {
    return res.status(400).json({ error: 'Malformed or mismatched envelope', code: 'BAD_MESSAGE' });
  }
  const canonical = JSON.stringify({
    v, id: envelope.id, roomId, senderId, createdAt,
    epk: { kty: 'EC', crv: 'P-256', x: epk.x, y: epk.y },
    content: { iv: content.iv, ct: content.ct },
    selfWrap: { iv: selfWrap.iv, ct: selfWrap.ct },
    peerWrap: { iv: peerWrap.iv, ct: peerWrap.ct },
  });
  if (canonical.length > 64000) {
    return res.status(413).json({ error: 'Message too large', code: 'TOO_LARGE' });
  }
  if (q.messageById.get(id)) {
    return res.status(409).json({ error: 'Message already exists', code: 'DUPLICATE' });
  }

  // Keep per-room storage bounded: drop the oldest undelivered-ish messages if
  // an offline recipient has let hundreds pile up. (X25519/ECDH envelopes are
  // tiny; this is just abuse control.)
  if (q.countMessagesByRoom.get(req.room.id).n >= MAX_MESSAGES_PER_ROOM) {
    const oldest = q.oldestMessageByRoom.get(req.room.id);
    if (oldest) purgeMessage(oldest.id);
  }

  let blob = null;
  if (blobId !== undefined && blobId !== null) {
    blob = q.blobById.get(String(blobId));
    if (!blob || blob.room_id !== req.room.id || blob.uploader_id !== req.user.id || blob.message_id !== null) {
      return res.status(400).json({ error: 'Invalid attachment reference', code: 'BAD_BLOB' });
    }
  }

  const cleanEnvelope = {
    v: 1, id, roomId, senderId, createdAt,
    epk: { kty: 'EC', crv: 'P-256', x: epk.x, y: epk.y },
    content: { iv: content.iv, ct: content.ct },
    selfWrap: { iv: selfWrap.iv, ct: selfWrap.ct },
    peerWrap: { iv: peerWrap.iv, ct: peerWrap.ct },
    sig,
  };

  db.exec('BEGIN IMMEDIATE');
  try {
    q.insertMessage.run(id, req.room.id, req.user.id, createdAt, JSON.stringify(cleanEnvelope));
    if (blob) q.attachBlob.run(id, blob.id);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    if (String(err?.message || '').includes('UNIQUE')) {
      return res.status(409).json({ error: 'Message already exists', code: 'DUPLICATE' });
    }
    throw err;
  }

  const row = q.messageById.get(id);
  const message = serializeMessage(row);
  io.to(`room:${req.room.id}`).emit('message:new', message);
  res.status(201).json({ message });
});

api.post('/blobs', requireAuth, requireRoom, express.raw({ type: 'application/octet-stream', limit: MAX_BLOB_BYTES }), (req, res) => {
  const data = req.body;
  if (!Buffer.isBuffer(data) || data.length < 17 || data.length > MAX_BLOB_BYTES) {
    return res.status(400).json({ error: 'Invalid encrypted attachment', code: 'BAD_BLOB' });
  }
  // Remove stale un-attached uploads from this room, then enforce a cap.
  for (const old of q.orphanBlobs.all(now() - 60 * 60 * 1000)) deleteBlobById(old.id);
  if (q.countBlobsByRoom.get(req.room.id).n >= MAX_BLOBS_PER_ROOM) {
    return res.status(429).json({ error: 'Attachment storage is full for this chat', code: 'BLOB_LIMIT' });
  }
  const id = randomId('b', 16);
  const filePath = path.join(UPLOAD_DIR, id);
  fs.writeFileSync(filePath, data, { mode: 0o600 });
  q.insertBlob.run(id, req.room.id, req.user.id, data.length, now());
  res.status(201).json({ id, size: data.length });
});

api.get('/blobs/:id', requireAuth, requireRoom, (req, res) => {
  const blob = q.blobById.get(String(req.params.id));
  if (!blob || blob.room_id !== req.room.id) {
    return res.status(404).json({ error: 'Attachment not found', code: 'NOT_FOUND' });
  }
  const filePath = path.join(UPLOAD_DIR, blob.id);
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'Attachment not found', code: 'NOT_FOUND' });
  }
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Length', String(blob.size));
  fs.createReadStream(filePath).pipe(res);
});

// ---------------------------------------------------------------------------
// Encrypted profile photos (visible only to the two room members)
// ---------------------------------------------------------------------------
function avatarPath(userId) {
  return path.join(AVATAR_DIR, userId);
}

function deleteAvatarForUser(userId) {
  try { fs.unlinkSync(avatarPath(userId)); } catch { /* already gone */ }
  q.deleteAvatar.run(userId);
}

api.put('/profile/avatar', requireAuth, requireRoom, express.raw({ type: 'application/octet-stream', limit: MAX_AVATAR_BYTES }), (req, res) => {
  if (!rateLimit(`avatar:${req.user.id}`, 30, 10 * 60 * 1000)) {
    return res.status(429).json({ error: 'Too many photo updates. Try again later.', code: 'RATE_LIMITED' });
  }
  const data = req.body;
  if (!Buffer.isBuffer(data) || data.length < MIN_AVATAR_BYTES || data.length > MAX_AVATAR_BYTES) {
    return res.status(400).json({ error: 'Invalid encrypted profile photo', code: 'BAD_AVATAR' });
  }
  const t = now();
  const filePath = avatarPath(req.user.id);
  const tmpPath = `${filePath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, data, { mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
  q.upsertAvatar.run(req.user.id, data.length, t);
  const avatar = { updatedAt: t, size: data.length };
  io.to(`room:${req.room.id}`).emit('profile:update', { userId: req.user.id, avatar });
  res.json({ avatar });
});

api.delete('/profile/avatar', requireAuth, (req, res) => {
  const member = q.memberByUser.get(req.user.id);
  deleteAvatarForUser(req.user.id);
  if (member) {
    io.to(`room:${member.room_id}`).emit('profile:update', { userId: req.user.id, avatar: null });
  }
  res.status(204).end();
});

api.get('/members/:id/avatar', requireAuth, requireRoom, (req, res) => {
  const targetId = String(req.params.id || '');
  if (!req.room.members.some((m) => m.id === targetId)) {
    return res.status(404).json({ error: 'Profile photo not found', code: 'NOT_FOUND' });
  }
  const row = q.avatarByUser.get(targetId);
  if (!row) return res.status(404).json({ error: 'Profile photo not found', code: 'NOT_FOUND' });
  const filePath = avatarPath(targetId);
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'Profile photo not found', code: 'NOT_FOUND' });
  }
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Length', String(row.size));
  fs.createReadStream(filePath).pipe(res);
});

api.get('/rtc-config', requireAuth, (req, res) => {
  let iceServers = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
  if (process.env.SOTTO_ICE_SERVERS) {
    try {
      const parsed = JSON.parse(process.env.SOTTO_ICE_SERVERS);
      if (Array.isArray(parsed)) iceServers = parsed;
    } catch { /* keep defaults */ }
  }
  res.json({ iceServers });
});

api.use((req, res) => res.status(404).json({ error: 'Not found', code: 'NOT_FOUND' }));

app.use('/api', api);

// ---------------------------------------------------------------------------
// Production static hosting (strict CSP)
// ---------------------------------------------------------------------------
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "font-src 'self'",
  "connect-src 'self' ws: wss:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "worker-src 'self'",
].join('; ');

if (IS_PROD && fs.existsSync(DIST_DIR)) {
  app.use(express.static(DIST_DIR, {
    index: false,
    etag: true,
    setHeaders(res, filePath) {
      if (filePath.includes(`${path.sep}assets${path.sep}`)) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      } else {
        res.setHeader('Cache-Control', 'no-cache');
      }
    },
  }));
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (req.path.startsWith('/api') || req.path.startsWith('/socket.io')) return next();
    if (path.extname(req.path)) return res.status(404).end();
    res.setHeader('Content-Security-Policy', CSP);
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(DIST_DIR, 'index.html'));
  });
}

// Error handler (body-parser errors, unexpected failures)
app.use((err, req, res, _next) => {
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Request too large', code: 'TOO_LARGE' });
  }
  if (err?.type === 'entity.parse.failed' || err instanceof SyntaxError) {
    return res.status(400).json({ error: 'Malformed request', code: 'BAD_JSON' });
  }
  console.error('[sotto] unhandled error:', err);
  if (res.headersSent) return res.end();
  res.status(500).json({ error: 'Something went wrong', code: 'INTERNAL' });
});

// ---------------------------------------------------------------------------
// Server + Socket.IO
// ---------------------------------------------------------------------------
const server = http.createServer(app);

const io = new SocketServer(server, {
  serveClient: false,
  maxHttpBufferSize: 1e6,
  pingInterval: 20_000,
  pingTimeout: 25_000,
});

// Presence: userId -> Set<socketId>
const onlineByUser = new Map();
const purgeTimers = new Map();

function isOnline(userId) {
  return (onlineByUser.get(userId)?.size || 0) > 0;
}

function emitPresence(roomId) {
  const room = getRoomForUserByRoomId(roomId);
  if (!room) return;
  const online = [];
  const lastSeen = {};
  for (const m of room.members) {
    if (isOnline(m.id)) online.push(m.id);
    const u = q.userById.get(m.id);
    lastSeen[m.id] = u?.last_seen ?? null;
  }
  io.to(`room:${roomId}`).emit('presence:state', { online, lastSeen });
}

function getRoomForUserByRoomId(roomId) {
  const room = q.roomById.get(roomId);
  if (!room) return null;
  const members = q.membersByRoom.all(roomId).map((m) => ({
    id: m.id, username: m.username, joinedAt: m.joined_at,
  }));
  return { id: room.id, createdAt: room.created_at, members };
}

io.use((socket, next) => {
  try {
    const token = parseCookies(socket.handshake.headers.cookie || '')[COOKIE_NAME];
    if (!token) return next(new Error('UNAUTHENTICATED'));
    const session = q.sessionByHash.get(sha256hex(token));
    if (!session || session.expires_at < now()) return next(new Error('UNAUTHENTICATED'));
    const user = q.userById.get(session.user_id);
    if (!user) return next(new Error('UNAUTHENTICATED'));
    socket.data.userId = user.id;
    next();
  } catch {
    next(new Error('UNAUTHENTICATED'));
  }
});

function socketAllow(socket, bucket, limit, windowMs) {
  const t = now();
  socket.data.rl ||= {};
  let b = socket.data.rl[bucket];
  if (!b || t >= b.resetAt) {
    b = { count: 0, resetAt: t + windowMs };
    socket.data.rl[bucket] = b;
  }
  b.count += 1;
  return b.count <= limit;
}

io.on('connection', (socket) => {
  const userId = socket.data.userId;
  if (!onlineByUser.has(userId)) onlineByUser.set(userId, new Set());
  onlineByUser.get(userId).add(socket.id);
  socket.join(`user:${userId}`);

  const joined = getRoomForUser(userId);
  if (joined) socket.join(`room:${joined.id}`);
  q.touchSeen.run(now(), userId);
  if (joined) emitPresence(joined.id);

  const currentRoomId = () => getRoomForUser(userId)?.id || null;

  socket.on('message:delivered', (payload, ack) => {
    try {
      const id = payload?.id;
      if (typeof id !== 'string') return ack?.({ ok: false });
      const roomId = currentRoomId();
      const row = q.messageById.get(id);
      if (!roomId || !row || row.room_id !== roomId || row.sender_id === userId) {
        return ack?.({ ok: false });
      }
      if (row.status === 'sent') {
        const t = now();
        q.markDelivered.run(t, id);
        io.to(`room:${roomId}`).emit('message:status', {
          id, status: 'delivered', deliveredAt: t, readAt: null, vanishAt: null,
        });
      }
      ack?.({ ok: true });
    } catch (err) {
      console.error('[sotto] delivered error', err);
      ack?.({ ok: false });
    }
  });

  socket.on('message:read', (payload, ack) => {
    try {
      const id = payload?.id;
      if (typeof id !== 'string') return ack?.({ ok: false });
      const roomId = currentRoomId();
      const row = q.messageById.get(id);
      if (!roomId || !row || row.room_id !== roomId || row.sender_id === userId) {
        return ack?.({ ok: false });
      }
      if (row.status === 'read' && row.vanish_at) {
        return ack?.({ ok: true, readAt: row.read_at, vanishAt: row.vanish_at });
      }
      const t = now();
      const vanishAt = t + VANISH_MS;
      q.markRead.run(t, vanishAt, id);
      io.to(`room:${roomId}`).emit('message:status', {
        id, status: 'read', deliveredAt: row.delivered_at ?? t, readAt: t, vanishAt,
      });
      schedulePurge(id, vanishAt);
      ack?.({ ok: true, readAt: t, vanishAt });
    } catch (err) {
      console.error('[sotto] read error', err);
      ack?.({ ok: false });
    }
  });

  // Ephemeral, already-encrypted control frames (typing, reactions, screenshot alerts).
  socket.on('eph', (msg) => {
    if (!socketAllow(socket, 'eph', 80, 10_000)) return;
    if (!msg || typeof msg.payload?.iv !== 'string' || typeof msg.payload?.ct !== 'string') return;
    if (msg.payload.iv.length > 64 || msg.payload.ct.length > 6000) return;
    const roomId = currentRoomId();
    if (!roomId) return;
    socket.to(`room:${roomId}`).emit('eph', { from: userId, payload: { iv: msg.payload.iv, ct: msg.payload.ct } });
  });

  // Encrypted call signaling (SDP / ICE / call state).
  socket.on('rtc', (msg) => {
    if (!socketAllow(socket, 'rtc', 240, 10_000)) return;
    if (!msg || typeof msg.payload?.iv !== 'string' || typeof msg.payload?.ct !== 'string') return;
    if (msg.payload.iv.length > 64 || msg.payload.ct.length > 48000) return;
    const roomId = currentRoomId();
    if (!roomId) return;
    socket.to(`room:${roomId}`).emit('rtc', { from: userId, payload: { iv: msg.payload.iv, ct: msg.payload.ct } });
  });

  socket.on('disconnect', () => {
    const set = onlineByUser.get(userId);
    if (set) {
      set.delete(socket.id);
      if (set.size === 0) onlineByUser.delete(userId);
    }
    const stillOnline = isOnline(userId);
    if (!stillOnline) q.touchSeen.run(now(), userId);
    const room = getRoomForUser(userId);
    if (room) emitPresence(room.id);
  });
});

// ---------------------------------------------------------------------------
// Burn-after-read + cleanup
// ---------------------------------------------------------------------------
function deleteBlobById(id) {
  try { fs.unlinkSync(path.join(UPLOAD_DIR, id)); } catch { /* already gone */ }
  q.deleteBlob.run(id);
}

function purgeMessage(id) {
  const timer = purgeTimers.get(id);
  if (timer) { clearTimeout(timer); purgeTimers.delete(id); }
  const row = q.messageById.get(id);
  if (!row) return;
  for (const b of q.blobsByMessage.all(id)) deleteBlobById(b.id);
  q.deleteMessage.run(id);
  io.to(`room:${row.room_id}`).emit('message:vanished', { id, vanishedAt: now() });
}

function schedulePurge(id, vanishAt) {
  if (purgeTimers.has(id)) return;
  const delay = Math.max(0, vanishAt - now());
  const timer = setTimeout(() => {
    purgeTimers.delete(id);
    try { purgeMessage(id); } catch (err) { console.error('[sotto] purge error', err); }
  }, delay);
  timer.unref?.();
  purgeTimers.set(id, timer);
}

function purgeDue() {
  const t = now();
  for (const row of q.dueMessages.all(t)) {
    try { purgeMessage(row.id); } catch (err) { console.error('[sotto] purgeDue error', err); }
  }
}

function purgeRoom(roomId) {
  for (const m of q.membersByRoom.all(roomId)) deleteAvatarForUser(m.id);
  for (const row of db.prepare('SELECT id FROM messages WHERE room_id = ?').all(roomId)) {
    const timer = purgeTimers.get(row.id);
    if (timer) { clearTimeout(timer); purgeTimers.delete(row.id); }
  }
  for (const b of q.blobsByRoom.all(roomId)) deleteBlobById(b.id);
  q.deleteMessagesByRoom.run(roomId);
  q.deleteMembersByRoom.run(roomId);
  q.deleteRoom.run(roomId);
}

function cleanupPeriodic() {
  try {
    purgeDue();
    const t = now();
    q.purgeSessions.run(t);
    q.purgeInvites.run(t);
    for (const old of q.orphanBlobs.all(t - 60 * 60 * 1000)) deleteBlobById(old.id);
  } catch (err) {
    console.error('[sotto] cleanup error', err);
  }
}

// Resume burn timers after a restart, then clean periodically.
for (const row of q.readMessages.all(now())) schedulePurge(row.id, row.vanish_at);
setInterval(cleanupPeriodic, 2000).unref();

server.listen(PORT, () => {
  const mode = IS_PROD ? 'production' : 'development';
  console.log(`[sotto] ${mode} server listening on http://localhost:${PORT}`);
  if (IS_PROD && !fs.existsSync(DIST_DIR)) {
    console.warn('[sotto] dist/ not found — run `npm run build` first.');
  }
});

function shutdown() {
  try { db.close(); } catch { /* ignore */ }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
