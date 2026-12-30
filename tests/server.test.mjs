/**
 * Integration tests for the Sotto relay (server/index.js).
 *
 * Boots real server processes against throwaway data directories and exercises
 * HTTP auth, pairing, encrypted-envelope relay, sockets, ticks, the 10-second
 * burn-with-purge guarantee, attachment caps and rate limits.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { io as ioClient } from 'socket.io-client';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const b64u = (buf) => Buffer.from(buf).toString('base64url');
const rand = (n) => crypto.randomBytes(n);

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function startServer(env = {}) {
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sotto-test-'));
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(port),
      SOTTO_DATA: dataDir,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  const url = `http://127.0.0.1:${port}`;

  const deadline = Date.now() + 15_000;
  let up = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`server exited early:\n${log}`);
    try {
      const res = await fetch(`${url}/api/__probe__`);
      if (res.status === 404) { up = true; break; }
    } catch { /* not listening yet */ }
    await sleep(60);
  }
  if (!up) {
    child.kill('SIGKILL');
    throw new Error(`server did not start in time:\n${log}`);
  }

  return {
    port,
    url,
    dataDir,
    uploadsDir: path.join(dataDir, 'uploads'),
    child,
    log: () => log,
    async stop({ keepData = false } = {}) {
      if (child.exitCode === null) {
        const exited = new Promise((resolve) => child.once('exit', resolve));
        child.kill('SIGTERM');
        await Promise.race([exited, sleep(1500)]);
        if (child.exitCode === null) child.kill('SIGKILL');
      }
      if (!keepData) fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

class Api {
  constructor(base) {
    this.base = base;
    this.cookie = '';
  }

  async raw(method, pathname, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    if (!opts.noClientHeader) headers['X-Sotto-Client'] = 'web';
    const cookie = opts.cookie !== undefined ? opts.cookie : this.cookie;
    if (cookie) headers.Cookie = cookie;
    let payload;
    if (opts.rawBody !== undefined) {
      payload = opts.rawBody;
    } else if (opts.body !== undefined) {
      if (!headers['Content-Type']) headers['Content-Type'] = 'application/json';
      payload = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
    }
    const res = await fetch(this.base + pathname, { method, headers, body: payload });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    return { res, data, text, setCookies: res.headers.getSetCookie?.() || [] };
  }

  async call(method, pathname, opts = {}) {
    const out = await this.raw(method, pathname, opts);
    const session = out.setCookies.find((c) => c.startsWith('sotto_session='));
    if (session) {
      const pair = session.split(';')[0];
      this.cookie = pair === 'sotto_session=' ? '' : pair;
    }
    return out;
  }
}

function waitFor(socket, event, predicate = () => true, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, onEvent);
      reject(new Error(`timed out waiting for "${event}"`));
    }, timeoutMs);
    function onEvent(payload) {
      let ok = false;
      try { ok = predicate(payload); } catch { ok = false; }
      if (!ok) return;
      clearTimeout(timer);
      socket.off(event, onEvent);
      resolve(payload);
    }
    socket.on(event, onEvent);
  });
}

async function expectNoEvent(socket, event, predicate, ms = 300) {
  let seen = null;
  const onEvent = (payload) => {
    try { if (predicate(payload)) seen = payload; } catch { /* ignore */ }
  };
  socket.on(event, onEvent);
  await sleep(ms);
  socket.off(event, onEvent);
  return seen;
}

function connectSocket(url, cookie) {
  return new Promise((resolve, reject) => {
    const opts = { transports: ['websocket'], reconnection: false, forceNew: true, timeout: 5000 };
    if (cookie) opts.extraHeaders = { Cookie: cookie };
    const socket = ioClient(url, opts);
    const timer = setTimeout(() => { socket.close(); reject(new Error('socket connect timeout')); }, 7000);
    socket.once('connect', () => { clearTimeout(timer); resolve(socket); });
    socket.once('connect_error', (err) => { clearTimeout(timer); socket.close(); reject(err); });
  });
}

async function expectConnectError(url, cookie) {
  try {
    const socket = await connectSocket(url, cookie);
    socket.close();
    return null;
  } catch (err) {
    return err.message || String(err);
  }
}

function emitAck(socket, event, payload, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`ack timeout for ${event}`)), timeoutMs);
    socket.emit(event, payload, (ack) => { clearTimeout(timer); resolve(ack); });
  });
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
const fakeJwk = () => ({ kty: 'EC', crv: 'P-256', x: b64u(rand(32)), y: b64u(rand(32)) });

function signupPayload(username) {
  return {
    username,
    authKey: b64u(rand(32)),
    authSalt: b64u(rand(16)),
    authIter: 600000,
    wrapSalt: b64u(rand(16)),
    wrapIter: 600000,
    encPub: fakeJwk(),
    sigPub: fakeJwk(),
    keyBundle: { v: 1, iv: b64u(rand(12)), ct: b64u(rand(96)) },
  };
}

function makeEnvelope({ id = crypto.randomUUID(), roomId, senderId, createdAt = Date.now() }) {
  return {
    v: 1,
    id,
    roomId,
    senderId,
    createdAt,
    epk: fakeJwk(),
    content: { iv: b64u(rand(12)), ct: b64u(rand(64)) },
    selfWrap: { iv: b64u(rand(12)), ct: b64u(rand(48)) },
    peerWrap: { iv: b64u(rand(12)), ct: b64u(rand(48)) },
    sig: b64u(rand(64)),
  };
}

// ---------------------------------------------------------------------------
// Shared state
// ---------------------------------------------------------------------------
let srv;
let db;
let socketA;
let socketB;
let socketC;
let socketD;
let socketE;
const sockets = [];
const A = new Api('');
const B = new Api('');
const C = new Api('');
const D = new Api('');
const E = new Api('');
const reg = {};
let roomId;
let roomDE;

const dbMessage = (id) => db.prepare('SELECT * FROM messages WHERE id = ?').get(id);
const dbBlob = (id) => db.prepare('SELECT * FROM blobs WHERE id = ?').get(id);
const dbCount = (sql, ...args) => db.prepare(sql).get(...args).n;

async function register(api, name) {
  const payload = signupPayload(name);
  const out = await api.call('POST', '/api/auth/register', { body: payload });
  assert.equal(out.res.status, 201, `register ${name}: ${out.text}`);
  reg[name] = payload;
  return { payload, out };
}

before(async () => {
  srv = await startServer();
  for (const api of [A, B, C, D, E]) api.base = srv.url;
  db = new DatabaseSync(path.join(srv.dataDir, 'sotto.db'));
  db.exec('PRAGMA busy_timeout = 3000');
});

after(async () => {
  for (const s of sockets) { try { s.close(); } catch { /* ignore */ } }
  try { db?.close(); } catch { /* ignore */ }
  await srv?.stop();
});

// ---------------------------------------------------------------------------
// 1. Static shell, CSP, security headers
// ---------------------------------------------------------------------------
test('production shell sends strict CSP and hardening headers', async () => {
  const res = await fetch(`${srv.url}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /text\/html/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.equal(res.headers.get('cross-origin-opener-policy'), 'same-origin');
  assert.equal(res.headers.get('x-powered-by'), null);
  assert.equal(res.headers.get('strict-transport-security'), null, 'HSTS only with SOTTO_SECURE_COOKIE=1');
  const pp = res.headers.get('permissions-policy') || '';
  assert.match(pp, /camera=\(self\)/);
  assert.match(pp, /microphone=\(self\)/);
  assert.match(pp, /display-capture=\(\)/);
  assert.doesNotMatch(pp, /display-capture=\(self\)/, 'screen sharing is disabled by permissions policy');
  assert.match(pp, /geolocation=\(\)/);

  const csp = res.headers.get('content-security-policy') || '';
  for (const directive of [
    "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:", "media-src 'self' blob:", "font-src 'self'",
    "connect-src 'self' ws: wss:", "object-src 'none'", "base-uri 'self'",
    "form-action 'self'", "frame-ancestors 'none'", "worker-src 'self'",
  ]) {
    assert.ok(csp.includes(directive), `CSP missing ${directive}`);
  }
  assert.equal(csp.includes("'unsafe-eval'"), false);
  assert.equal(csp.includes('unsafe-inline;'), false, 'unsafe-inline only allowed for styles');

  const html = await res.text();
  assert.match(html, /<div id="root"><\/div>/);
  assert.match(html, /Sotto/);
  const scriptMatch = html.match(/src="(\/assets\/[^"]+\.js)"/);
  assert.ok(scriptMatch, 'index.html references a bundled script');

  // Hashed assets are immutable and served as JS.
  const asset = await fetch(srv.url + scriptMatch[1]);
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get('cache-control') || '', /immutable/);
  assert.match(asset.headers.get('content-type') || '', /javascript/);
  assert.equal(asset.headers.get('x-content-type-options'), 'nosniff');
  await asset.arrayBuffer();

  // Missing assets 404 instead of falling back to the app shell...
  const missing = await fetch(`${srv.url}/assets/does-not-exist-xyz.js`);
  assert.equal(missing.status, 404);
  // ...while client-side routes get the shell with CSP.
  const route = await fetch(`${srv.url}/room/whatever`);
  assert.equal(route.status, 200);
  assert.ok((route.headers.get('content-security-policy') || '').includes("default-src 'self'"));
  assert.match(await route.text(), /<div id="root"><\/div>/);
});

// ---------------------------------------------------------------------------
// 2. API 404s, CSRF guard, body parsing
// ---------------------------------------------------------------------------
test('API is no-store, requires the client header for mutations, and rejects bad bodies', async () => {
  const notFound = await A.raw('GET', '/api/does-not-exist');
  assert.equal(notFound.res.status, 404);
  assert.equal(notFound.data.code, 'NOT_FOUND');
  assert.equal(notFound.res.headers.get('cache-control'), 'no-store');
  assert.equal(notFound.res.headers.get('access-control-allow-origin'), null);

  const csrf = await A.raw('POST', '/api/auth/register', { body: signupPayload('csrfuser'), noClientHeader: true });
  assert.equal(csrf.res.status, 403);
  assert.equal(csrf.data.code, 'CSRF');

  const badJson = await A.raw('POST', '/api/auth/login', {
    body: '{"username":',
    headers: { 'Content-Type': 'application/json' },
  });
  assert.equal(badJson.res.status, 400);
  assert.equal(badJson.data.code, 'BAD_JSON');

  const huge = await A.raw('POST', '/api/auth/login', {
    body: JSON.stringify({ username: 'x', padding: 'a'.repeat(140 * 1024) }),
  });
  assert.equal(huge.res.status, 413);
  assert.equal(huge.data.code, 'TOO_LARGE');

  const unauth = await A.raw('GET', '/api/me');
  assert.equal(unauth.res.status, 401);
  assert.equal(unauth.data.code, 'UNAUTHENTICATED');
});

// ---------------------------------------------------------------------------
// 3. Registration
// ---------------------------------------------------------------------------
test('registration validates every field, seals cookies and stores only public data', async () => {
  const valid = signupPayload('maya');
  const cases = [
    [{ ...valid, username: 'ab' }, 'BAD_USERNAME'],
    [{ ...valid, username: 'Not Allowed!' }, 'BAD_USERNAME'],
    [{ ...valid, authKey: 'too-short' }, 'BAD_AUTH'],
    [{ ...valid, authSalt: 'short' }, 'BAD_AUTH'],
    [{ ...valid, authIter: 50000 }, 'BAD_AUTH'],
    [{ ...valid, encPub: { ...valid.encPub, d: b64u(rand(32)) } }, 'BAD_KEYS'],
    [{ ...valid, keyBundle: { ...valid.keyBundle, ct: 'short' } }, 'BAD_KEYS'],
  ];
  for (const [body, code] of cases) {
    const out = await A.raw('POST', '/api/auth/register', { body });
    assert.equal(out.res.status, 400, `expected 400 ${code}`);
    assert.equal(out.data.code, code);
  }

  // Five real accounts are created (A–E).
  for (const [api, name] of [[A, 'maya'], [B, 'theo'], [C, 'nora'], [D, 'iris'], [E, 'kai']]) {
    const { payload, out } = await register(api, name);
    assert.equal(out.data.user.username, name);
    assert.match(out.data.user.id, /^u_[A-Za-z0-9_-]+$/);
    assert.equal(out.data.room, null);
    assert.equal(out.data.user.authSalt, payload.authSalt);
    assert.equal(out.data.user.wrapSalt, payload.wrapSalt);
    assert.equal(out.data.user.authIter, 600000);
    assert.deepEqual(out.data.user.keyBundle, payload.keyBundle);
    // Never leak server-side verifier material.
    const serialized = JSON.stringify(out.data);
    assert.equal(serialized.includes('authHash'), false);
    assert.equal(serialized.includes('auth_hash'), false);
    assert.equal(serialized.includes('serverSalt'), false);

    const setCookie = out.setCookies.find((c) => c.startsWith('sotto_session='));
    assert.ok(setCookie, 'session cookie issued');
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Strict/i);
    assert.match(setCookie, /Path=\//);
    assert.match(setCookie, /Max-Age=1209600/);
    assert.equal(/;\s*Secure/i.test(setCookie), false, 'Secure only behind SOTTO_SECURE_COOKIE=1');
  }

  const dup = await A.raw('POST', '/api/auth/register', { body: signupPayload('maya') });
  assert.equal(dup.res.status, 409);
  assert.equal(dup.data.code, 'USERNAME_TAKEN');

  // The DB stores a scrypt verifier, not the client auth key.
  const row = db.prepare('SELECT * FROM users WHERE username = ?').get('maya');
  assert.equal(row.auth_hash.length, 64);
  assert.notEqual(row.auth_hash, reg.maya.authKey);
  assert.equal(row.server_salt.length, 32);
  const rawAuth = JSON.stringify(row);
  assert.equal(rawAuth.includes(reg.maya.authKey), false, 'authKey is not stored verbatim');
  assert.equal(JSON.parse(row.enc_pub).d, undefined);
});

// ---------------------------------------------------------------------------
// 4. Auth params do not enumerate users
// ---------------------------------------------------------------------------
test('auth/params returns real salts for known users and indistinguishable fakes otherwise', async () => {
  const known = await A.raw('GET', '/api/auth/params?username=MAYA');
  assert.equal(known.res.status, 200);
  assert.deepEqual(known.data, {
    authSalt: reg.maya.authSalt, authIter: 600000,
    wrapSalt: reg.maya.wrapSalt, wrapIter: 600000,
  });

  const ghost1 = await A.raw('GET', '/api/auth/params?username=ghost_person');
  const ghost2 = await A.raw('GET', '/api/auth/params?username=ghost_person');
  const other = await A.raw('GET', '/api/auth/params?username=someone_else');
  assert.equal(ghost1.res.status, 200);
  assert.deepEqual(ghost1.data, ghost2.data, 'fake params are stable per username');
  assert.notDeepEqual(ghost1.data, other.data);
  assert.equal(ghost1.data.authIter, 600000);
  assert.equal(ghost1.data.wrapIter, 600000);
  assert.match(ghost1.data.authSalt, /^[A-Za-z0-9_-]{22}$/);
  assert.match(ghost1.data.wrapSalt, /^[A-Za-z0-9_-]{22}$/);
  assert.notEqual(ghost1.data.authSalt, reg.maya.authSalt);
  assert.notEqual(ghost1.data.authSalt, ghost1.data.wrapSalt);
  assert.deepEqual(Object.keys(ghost1.data).sort(), Object.keys(known.data).sort());

  const missing = await A.raw('GET', '/api/auth/params');
  assert.equal(missing.res.status, 400);
  assert.equal(missing.data.code, 'BAD_USERNAME');
});

// ---------------------------------------------------------------------------
// 5. Login / session / logout
// ---------------------------------------------------------------------------
test('login verifies the derived auth key, sessions are opaque, logout revokes', async () => {
  const unknown = await A.raw('POST', '/api/auth/login', { body: { username: 'nobody', authKey: b64u(rand(32)) } });
  assert.equal(unknown.res.status, 401);
  assert.equal(unknown.data.code, 'INVALID_CREDENTIALS');

  const wrong = await A.raw('POST', '/api/auth/login', { body: { username: 'maya', authKey: b64u(rand(32)) } });
  assert.equal(wrong.res.status, 401);
  assert.equal(wrong.data.code, 'INVALID_CREDENTIALS');
  assert.deepEqual(wrong.data, unknown.data, 'unknown user and wrong password are indistinguishable');

  const login = new Api(srv.url);
  const ok = await login.call('POST', '/api/auth/login', {
    body: { username: 'maya', authKey: reg.maya.authKey },
  });
  assert.equal(ok.res.status, 200);
  assert.equal(ok.data.user.username, 'maya');
  assert.equal(ok.data.room, null);
  assert.ok(login.cookie.startsWith('sotto_session='));
  assert.equal(login.cookie.includes(reg.maya.authKey), false);
  // Only a hash of the session token is stored server-side.
  const token = login.cookie.split('=')[1];
  const stored = db.prepare('SELECT * FROM sessions WHERE token_hash = ?').get(
    crypto.createHash('sha256').update(token).digest('hex'),
  );
  assert.ok(stored, 'session stored under sha256(token)');
  assert.equal(db.prepare('SELECT * FROM sessions WHERE token_hash = ?').get(token), undefined);

  const me = await login.call('GET', '/api/me');
  assert.equal(me.res.status, 200);
  assert.equal(me.data.user.username, 'maya');
  assert.equal(me.data.user.id, A.cookie ? db.prepare('SELECT id FROM users WHERE username = ?').get('maya').id : null);

  const roomBefore = await login.call('GET', '/api/room');
  assert.equal(roomBefore.res.status, 200);
  assert.equal(roomBefore.data.room, null);

  const oldCookie = login.cookie;
  const logout = await login.call('POST', '/api/auth/logout');
  assert.equal(logout.res.status, 204);
  assert.equal(login.cookie, '');
  const cleared = logout.setCookies.find((c) => c.startsWith('sotto_session='));
  assert.ok(cleared && /sotto_session=;/.test(cleared), 'cookie cleared');

  const afterLogout = await login.call('GET', '/api/me', { cookie: oldCookie });
  assert.equal(afterLogout.res.status, 401);
  const afterLogout2 = await login.call('GET', '/api/me');
  assert.equal(afterLogout2.res.status, 401);
});

// ---------------------------------------------------------------------------
// 6. Socket authentication
// ---------------------------------------------------------------------------
test('socket gateway rejects anonymous and forged sessions', async () => {
  const anon = await expectConnectError(srv.url);
  assert.equal(anon, 'UNAUTHENTICATED');
  const forged = await expectConnectError(srv.url, 'sotto_session=not-a-real-token');
  assert.equal(forged, 'UNAUTHENTICATED');
});

// ---------------------------------------------------------------------------
// 7. Pairing
// ---------------------------------------------------------------------------
test('pairing uses single-use expiring invites and enforces exactly two seats', async () => {
  // Connect both sides up front; the room does not exist yet.
  socketA = await connectSocket(srv.url, A.cookie);
  sockets.push(socketA);
  socketB = await connectSocket(srv.url, B.cookie);
  sockets.push(socketB);
  await sleep(100);
  const idA = (await A.call('GET', '/api/me')).data.user.id;
  const idB = (await B.call('GET', '/api/me')).data.user.id;
  const idC = (await C.call('GET', '/api/me')).data.user.id;
  const idD = (await D.call('GET', '/api/me')).data.user.id;
  const idE = (await E.call('GET', '/api/me')).data.user.id;
  reg.maya.id = idA; reg.theo.id = idB; reg.nora.id = idC; reg.iris.id = idD; reg.kai.id = idE;

  // A creates invite #1, then #2 which invalidates #1.
  const first = await A.call('POST', '/api/pair/invite');
  assert.equal(first.res.status, 201);
  assert.match(first.data.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  const ttl = first.data.expiresAt - Date.now();
  assert.ok(ttl > 9 * 60 * 1000 && ttl <= 10 * 60 * 1000 + 1000, `invite TTL ~10min (${ttl})`);

  const second = await A.call('POST', '/api/pair/invite');
  assert.equal(second.res.status, 201);
  assert.notEqual(second.data.code, first.data.code);

  const stale = await B.call('POST', '/api/pair/accept', { body: { code: first.data.code } });
  assert.equal(stale.res.status, 404);
  assert.equal(stale.data.code, 'INVITE_INVALID');

  const self = await A.call('POST', '/api/pair/accept', { body: { code: second.data.code } });
  assert.equal(self.res.status, 400);
  assert.equal(self.data.code, 'SELF_PAIR');

  // B accepts, normalising lowercase and a missing dash.
  const loose = `${second.data.code.slice(0, 4)}${second.data.code.slice(5)}`.toLowerCase();
  const readyA = waitFor(socketA, 'pair:ready', (p) => typeof p.roomId === 'string');
  const readyB = waitFor(socketB, 'pair:ready', (p) => typeof p.roomId === 'string');
  const presence = waitFor(socketA, 'presence:state', (p) => p.online.length === 2 && p.online.includes(idA) && p.online.includes(idB));
  const accepted = await B.call('POST', '/api/pair/accept', { body: { code: loose } });
  assert.equal(accepted.res.status, 201);
  roomId = accepted.data.room.id;
  assert.match(roomId, /^r_[A-Za-z0-9_-]+$/);
  const [rA, rB, presencePayload] = await Promise.all([readyA, readyB, presence]);
  assert.equal(rA.roomId, roomId);
  assert.equal(rB.roomId, roomId);
  assert.deepEqual([...presencePayload.online].sort(), [idA, idB].sort());
  assert.deepEqual(Object.keys(presencePayload.lastSeen).sort(), [idA, idB].sort());

  assert.equal(accepted.data.room.members.length, 2);
  assert.equal(accepted.data.room.members[0].id, idA, 'creator is first member');
  assert.equal(accepted.data.room.members[1].id, idB);
  assert.deepEqual(
    accepted.data.room.members.map((m) => m.username),
    ['maya', 'theo'],
  );
  for (const member of accepted.data.room.members) {
    assert.equal(member.encPub.kty, 'EC');
    assert.equal(member.encPub.d, undefined);
    assert.equal(member.sigPub.d, undefined);
    assert.equal(typeof member.joinedAt, 'number');
    assert.equal(JSON.stringify(member).includes('keyBundle'), false);
  }

  // Single use.
  const replay = await B.call('POST', '/api/pair/accept', { body: { code: second.data.code } });
  assert.equal(replay.res.status, 404);
  assert.equal(replay.data.code, 'INVITE_INVALID');

  // Paired users cannot create another invite.
  const again = await A.call('POST', '/api/pair/invite');
  assert.equal(again.res.status, 409);
  assert.equal(again.data.code, 'ALREADY_PAIRED');

  // Room cap of 2: C creates an invite, but paired B cannot accept it.
  const inviteC = await C.call('POST', '/api/pair/invite');
  assert.equal(inviteC.res.status, 201);
  const overCapacity = await B.call('POST', '/api/pair/accept', { body: { code: inviteC.data.code } });
  assert.equal(overCapacity.res.status, 409);
  assert.equal(overCapacity.data.code, 'ALREADY_PAIRED');
  // C remains unpaired and is blocked from room-scoped endpoints.
  assert.equal((await C.call('GET', '/api/room')).data.room, null);
  const noRoomMessages = await C.call('GET', '/api/messages');
  assert.equal(noRoomMessages.res.status, 409);
  assert.equal(noRoomMessages.data.code, 'NO_ROOM');

  // Invite expiry: expire D's code directly in the DB, E is refused; a fresh code works.
  const invD = await D.call('POST', '/api/pair/invite');
  db.prepare('UPDATE invites SET expires_at = ? WHERE code = ?').run(Date.now() - 1, invD.data.code);
  const expired = await E.call('POST', '/api/pair/accept', { body: { code: invD.data.code } });
  assert.equal(expired.res.status, 404);
  assert.equal(expired.data.code, 'INVITE_INVALID');

  const invD2 = await D.call('POST', '/api/pair/invite');
  assert.equal(invD2.res.status, 201);
  const pairDE = await E.call('POST', '/api/pair/accept', { body: { code: invD2.data.code } });
  assert.equal(pairDE.res.status, 201);
  roomDE = pairDE.data.room.id;
  assert.notEqual(roomDE, roomId);
  assert.deepEqual(pairDE.data.room.members.map((m) => m.id), [idD, idE]);

  // Persisted membership.
  assert.equal(dbCount('SELECT COUNT(*) AS n FROM room_members WHERE room_id = ?', roomId), 2);
  assert.equal(dbCount('SELECT COUNT(*) AS n FROM room_members WHERE room_id = ?', roomDE), 2);
  assert.equal(db.prepare('SELECT used_by FROM invites WHERE code = ?').get(invD2.data.code), undefined, 'used invite deleted');
});

// ---------------------------------------------------------------------------
// 8. Message envelope validation
// ---------------------------------------------------------------------------
test('message endpoint rejects malformed or mismatched envelopes', async () => {
  const id = crypto.randomUUID();
  const base = makeEnvelope({ id, roomId, senderId: reg.maya.id });
  const cases = [
    [{ id: 'not-a-uuid', envelope: base }, 400, 'BAD_MESSAGE'],
    [{ id }, 400, 'BAD_MESSAGE'],
    [{ id, envelope: { ...base, roomId: roomDE } }, 400, 'BAD_MESSAGE'],
    [{ id, envelope: { ...base, senderId: reg.theo.id } }, 400, 'BAD_MESSAGE'],
    [{ id, envelope: { ...base, id: crypto.randomUUID() } }, 400, 'BAD_MESSAGE'],
    [{ id, envelope: { ...base, epk: { kty: 'EC', crv: 'P-256', x: base.epk.x, y: 'short' } } }, 400, 'BAD_MESSAGE'],
    [{ id, envelope: { ...base, sig: b64u(rand(32)) } }, 400, 'BAD_MESSAGE'],
    [{ id, envelope: { ...base, createdAt: Date.now() - 11 * 60 * 1000 } }, 400, 'BAD_MESSAGE'],
    [{ id, envelope: { ...base, selfWrap: { iv: base.selfWrap.iv, ct: 'short' } } }, 400, 'BAD_MESSAGE'],
    [{ id, envelope: base, blobId: 'b_does_not_exist' }, 400, 'BAD_BLOB'],
  ];
  for (const [body, status, code] of cases) {
    const out = await A.call('POST', '/api/messages', { body });
    assert.equal(out.res.status, status, `case ${code}: ${out.text}`);
    assert.equal(out.data.code, code);
  }
  // Unpaired user and anonymous user cannot post.
  const unpaired = await C.call('POST', '/api/messages', { body: { id, envelope: base } });
  assert.equal(unpaired.res.status, 409);
  const anon = await A.raw('POST', '/api/messages', { body: { id, envelope: base }, cookie: '' });
  assert.equal(anon.res.status, 401);
});

// ---------------------------------------------------------------------------
// 9. Ticks, vanishing, purge
// ---------------------------------------------------------------------------
test('sent → delivered → read → vanished after 10s, purging DB rows and attachment blobs', async () => {
  // --- attachment upload/round-trip --------------------------------------
  const rawBlob = rand(4096);
  const up = await A.call('POST', '/api/blobs', {
    rawBody: rawBlob, headers: { 'Content-Type': 'application/octet-stream' },
  });
  assert.equal(up.res.status, 201, up.text);
  const blobId = up.data.id;
  assert.match(blobId, /^b_[A-Za-z0-9_-]+$/);
  assert.equal(up.data.size, rawBlob.length);
  assert.deepEqual(fs.readdirSync(srv.uploadsDir), [blobId]);
  assert.equal(fs.statSync(path.join(srv.uploadsDir, blobId)).mode & 0o777, 0o600);

  // Only a paired member can download; the recipient gets the exact ciphertext.
  const anonDl = await fetch(`${srv.url}/api/blobs/${blobId}`);
  assert.equal(anonDl.status, 401);
  const otherDl = await fetch(`${srv.url}/api/blobs/${blobId}`, { headers: { Cookie: C.cookie } });
  assert.equal(otherDl.status, 409);
  const dl = await fetch(`${srv.url}/api/blobs/${blobId}`, { headers: { Cookie: B.cookie } });
  assert.equal(dl.status, 200);
  assert.equal(dl.headers.get('content-type'), 'application/octet-stream');
  assert.deepEqual(Buffer.from(await dl.arrayBuffer()), rawBlob);

  // --- send --------------------------------------------------------------
  const id = crypto.randomUUID();
  const env = makeEnvelope({ id, roomId, senderId: reg.maya.id });
  const newA = waitFor(socketA, 'message:new', (m) => m.id === id);
  const newB = waitFor(socketB, 'message:new', (m) => m.id === id);
  const sent = await A.call('POST', '/api/messages', { body: { id, envelope: env, blobId } });
  assert.equal(sent.res.status, 201, sent.text);
  assert.equal(sent.data.message.status, 'sent');
  assert.equal(sent.data.message.id, id);
  assert.equal(sent.data.message.envelope.id, id);
  assert.equal(sent.data.message.envelope.roomId, roomId);
  assert.equal(sent.data.message.envelope.senderId, reg.maya.id);
  const [evA, evB] = await Promise.all([newA, newB]);
  assert.equal(evA.status, 'sent');
  assert.equal(evB.status, 'sent');

  // Duplicate id is refused.
  const dup = await A.call('POST', '/api/messages', { body: { id, envelope: env } });
  assert.equal(dup.res.status, 409);
  assert.equal(dup.data.code, 'DUPLICATE');

  // Blob is attached to the message and can no longer be reused.
  assert.equal(dbBlob(blobId).message_id, id);
  const reuseId = crypto.randomUUID();
  const reuse = await A.call('POST', '/api/messages', {
    body: { id: reuseId, envelope: makeEnvelope({ id: reuseId, roomId, senderId: reg.maya.id }), blobId },
  });
  assert.equal(reuse.res.status, 400);
  assert.equal(reuse.data.code, 'BAD_BLOB');

  const list = await B.call('GET', '/api/messages');
  assert.equal(list.res.status, 200);
  assert.equal(list.data.messages.length, 1);
  assert.equal(list.data.messages[0].status, 'sent');

  // --- delivered ---------------------------------------------------------
  // The sender cannot acknowledge on the recipient's behalf.
  const spoofRead = await emitAck(socketA, 'message:read', { id });
  assert.equal(spoofRead.ok, false);
  const spoofDelivered = await emitAck(socketA, 'message:delivered', { id });
  assert.equal(spoofDelivered.ok, false);
  assert.equal(dbMessage(id).status, 'sent');

  const delA = waitFor(socketA, 'message:status', (s) => s.id === id && s.status === 'delivered');
  const delB = waitFor(socketB, 'message:status', (s) => s.id === id && s.status === 'delivered');
  const ackDel = await emitAck(socketB, 'message:delivered', { id });
  assert.deepEqual(ackDel, { ok: true });
  const [dA, dB] = await Promise.all([delA, delB]);
  assert.equal(dA.deliveredAt, dB.deliveredAt);
  assert.equal(dA.readAt, null);
  assert.equal(dA.vanishAt, null);
  let row = dbMessage(id);
  assert.equal(row.status, 'delivered');
  assert.equal(row.delivered_at, dA.deliveredAt);
  assert.equal(row.read_at, null);
  assert.equal(row.vanish_at, null);

  // Delivered is idempotent (no second status broadcast).
  const dupDelivered = expectNoEvent(socketA, 'message:status', (s) => s.id === id && s.status === 'delivered', 250);
  assert.deepEqual(await emitAck(socketB, 'message:delivered', { id }), { ok: true });
  assert.equal(await dupDelivered, null);

  // Unread messages must NOT burn: still present after the full 10s window.
  await sleep(10_400);
  assert.ok(dbMessage(id), 'unread message survives past the vanish window');
  assert.equal(fs.existsSync(path.join(srv.uploadsDir, blobId)), true);
  assert.equal((await B.call('GET', '/api/messages')).data.messages.length, 1);

  // --- read --------------------------------------------------------------
  const readA = waitFor(socketA, 'message:status', (s) => s.id === id && s.status === 'read');
  const readB = waitFor(socketB, 'message:status', (s) => s.id === id && s.status === 'read');
  const vanishedA = waitFor(socketA, 'message:vanished', (m) => m.id === id, 15_000);
  const vanishedB = waitFor(socketB, 'message:vanished', (m) => m.id === id, 15_000);
  const readIssuedAt = Date.now();
  const ackRead = await emitAck(socketB, 'message:read', { id });
  assert.equal(ackRead.ok, true);
  assert.ok(ackRead.readAt >= readIssuedAt - 50);
  assert.equal(ackRead.vanishAt - ackRead.readAt, 10_000);
  const [rA, rB] = await Promise.all([readA, readB]);
  assert.equal(rA.vanishAt, ackRead.vanishAt);
  assert.equal(rA.readAt, ackRead.readAt);
  assert.equal(rB.deliveredAt, dA.deliveredAt, 'deliveredAt preserved');

  // A second read is idempotent and returns the same burn deadline.
  const ackAgain = await emitAck(socketB, 'message:read', { id });
  assert.equal(ackAgain.ok, true);
  assert.equal(ackAgain.readAt, ackRead.readAt);
  assert.equal(ackAgain.vanishAt, ackRead.vanishAt);

  row = dbMessage(id);
  assert.equal(row.status, 'read');
  assert.equal(row.vanish_at, ackRead.vanishAt);

  // Still present mid-countdown, then gone everywhere shortly after 10s.
  await sleep(2500);
  assert.ok(dbMessage(id), 'message alive during 10s burn countdown');
  assert.equal(fs.existsSync(path.join(srv.uploadsDir, blobId)), true);

  const [vA, vB] = await Promise.all([vanishedA, vanishedB]);
  const elapsedAfterRead = Date.now() - ackRead.readAt;
  assert.ok(elapsedAfterRead >= 9800, `vanished too early (${elapsedAfterRead}ms after read)`);
  assert.ok(elapsedAfterRead < 13_000, `vanished too late (${elapsedAfterRead}ms after read)`);
  assert.equal(vA.id, id);
  assert.equal(vB.id, id);
  assert.ok(vA.vanishedAt >= ackRead.vanishAt - 50);

  // Full purge: DB message row, blob row and the encrypted file on disk.
  assert.equal(dbMessage(id), undefined, 'message row deleted');
  assert.equal(dbBlob(blobId), undefined, 'blob row deleted');
  assert.deepEqual(fs.readdirSync(srv.uploadsDir), [], 'attachment file deleted');
  assert.deepEqual((await A.call('GET', '/api/messages')).data.messages, []);
  assert.deepEqual((await B.call('GET', '/api/messages')).data.messages, []);
  const goneBlob = await fetch(`${srv.url}/api/blobs/${blobId}`, { headers: { Cookie: B.cookie } });
  assert.equal(goneBlob.status, 404);
  assert.equal((await emitAck(socketB, 'message:delivered', { id })).ok, false);
  assert.equal((await emitAck(socketB, 'message:read', { id })).ok, false);

  // --- reverse direction: B sends, A reads -------------------------------
  const id2 = crypto.randomUUID();
  const env2 = makeEnvelope({ id: id2, roomId, senderId: reg.theo.id });
  const nA2 = waitFor(socketA, 'message:new', (m) => m.id === id2);
  const nB2 = waitFor(socketB, 'message:new', (m) => m.id === id2);
  const sent2 = await B.call('POST', '/api/messages', { body: { id: id2, envelope: env2 } });
  assert.equal(sent2.res.status, 201);
  await Promise.all([nA2, nB2]);

  assert.deepEqual(await emitAck(socketA, 'message:delivered', { id: id2 }), { ok: true });
  const readA2 = waitFor(socketA, 'message:status', (s) => s.id === id2 && s.status === 'read');
  const readB2 = waitFor(socketB, 'message:status', (s) => s.id === id2 && s.status === 'read');
  const vanA2 = waitFor(socketA, 'message:vanished', (m) => m.id === id2, 15_000);
  const vanB2 = waitFor(socketB, 'message:vanished', (m) => m.id === id2, 15_000);
  const ack2 = await emitAck(socketA, 'message:read', { id: id2 });
  assert.equal(ack2.ok, true);
  await Promise.all([readA2, readB2]);
  assert.equal(dbMessage(id2).vanish_at, ack2.vanishAt);
  await Promise.all([vanA2, vanB2]);
  assert.equal(dbMessage(id2), undefined);
});

// ---------------------------------------------------------------------------
// 10. Encrypted ephemeral + call-signalling relay
// ---------------------------------------------------------------------------
test('eph and rtc frames are relayed only to the partner, with socket rate limits', async () => {
  // A → B
  const ephB = waitFor(socketB, 'eph', (m) => m.payload?.ct === 'abc');
  const ephA = expectNoEvent(socketA, 'eph', () => true, 350);
  socketA.emit('eph', { payload: { iv: 'aXY', ct: 'abc' } });
  assert.deepEqual(await ephB, { from: reg.maya.id, payload: { iv: 'aXY', ct: 'abc' } });
  assert.equal(await ephA, null, 'sender does not receive its own eph frame');

  const rtcB = waitFor(socketB, 'rtc', (m) => m.payload?.ct === 'sdp-offer');
  const rtcA = expectNoEvent(socketA, 'rtc', () => true, 350);
  socketA.emit('rtc', { payload: { iv: 'rtc-iv', ct: 'sdp-offer' } });
  assert.deepEqual(await rtcB, { from: reg.maya.id, payload: { iv: 'rtc-iv', ct: 'sdp-offer' } });
  assert.equal(await rtcA, null);

  // B → A
  const rtcA2 = waitFor(socketA, 'rtc', (m) => m.payload?.ct === 'sdp-answer');
  socketB.emit('rtc', { payload: { iv: 'rtc-iv-2', ct: 'sdp-answer' } });
  assert.deepEqual(await rtcA2, { from: reg.theo.id, payload: { iv: 'rtc-iv-2', ct: 'sdp-answer' } });

  // Malformed frames are dropped silently.
  const junkB = expectNoEvent(socketB, 'eph', () => true, 300);
  socketA.emit('eph', { payload: { iv: 12 } });
  socketA.emit('eph', { nope: true });
  socketA.emit('rtc', { payload: { iv: 'x'.repeat(100), ct: 'y' } });
  assert.equal(await junkB, null);

  // A connected but unpaired user can never inject into a room.
  socketC = await connectSocket(srv.url, C.cookie);
  sockets.push(socketC);
  const cLeak = expectNoEvent(socketB, 'eph', () => true, 300);
  const cLeakRtc = expectNoEvent(socketA, 'rtc', () => true, 300);
  socketC.emit('eph', { payload: { iv: 'from-c', ct: 'intruder' } });
  socketC.emit('rtc', { payload: { iv: 'from-c', ct: 'intruder' } });
  assert.equal(await cLeak, null);
  assert.equal(await cLeakRtc, null);

  // Per-socket eph budget is 80 frames per 10s (B's eph budget is still untouched).
  let received = 0;
  const count = (m) => { if (m.payload?.ct?.startsWith('flood-')) received += 1; };
  socketA.on('eph', count);
  for (let i = 0; i < 85; i++) socketB.emit('eph', { payload: { iv: 'fl-iv', ct: `flood-${i}` } });
  await sleep(700);
  socketA.off('eph', count);
  assert.equal(received, 80, 'first 80 eph frames relayed, remainder throttled');
});

// ---------------------------------------------------------------------------
// 10b. Encrypted profile photos
// ---------------------------------------------------------------------------
test('profile photos are room-scoped opaque ciphertext with metadata and live broadcasts', async () => {
  const idA = reg.maya.id;
  const idB = reg.theo.id;
  const avatarDir = path.join(srv.dataDir, 'avatars');
  const avatarsTable = () => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'avatars'").get();
  assert.equal(avatarsTable(), undefined, 'profile photos must not create a SQLite table');
  assert.equal(fs.statSync(avatarDir).mode & 0o777, 0o700, 'avatar directory is private to the relay user');

  // Validation: too small, wrong body shape, oversized, anonymous, unpaired.
  const tiny = await A.call('PUT', '/api/profile/avatar', {
    rawBody: Buffer.alloc(27, 3), headers: { 'Content-Type': 'application/octet-stream' },
  });
  assert.equal(tiny.res.status, 400);
  assert.equal(tiny.data.code, 'BAD_AVATAR');
  const wrongType = await A.call('PUT', '/api/profile/avatar', { body: { data: 'nope' } });
  assert.equal(wrongType.res.status, 400);
  assert.equal(wrongType.data.code, 'BAD_AVATAR');
  const tooBig = await A.call('PUT', '/api/profile/avatar', {
    rawBody: Buffer.alloc(2 * 1024 * 1024 + 1, 4), headers: { 'Content-Type': 'application/octet-stream' },
  });
  assert.equal(tooBig.res.status, 413);
  assert.equal(tooBig.data.code, 'TOO_LARGE');
  const anon = await A.raw('PUT', '/api/profile/avatar', {
    rawBody: rand(64), headers: { 'Content-Type': 'application/octet-stream' }, cookie: '',
  });
  assert.equal(anon.res.status, 401);
  const unpaired = await C.call('PUT', '/api/profile/avatar', {
    rawBody: rand(64), headers: { 'Content-Type': 'application/octet-stream' },
  });
  assert.equal(unpaired.res.status, 409);
  assert.equal(unpaired.data.code, 'NO_ROOM');
  assert.equal((await B.call('GET', `/api/members/${idA}/avatar`)).res.status, 404, 'no avatar yet');

  // Upload: relay stores opaque bytes and broadcasts metadata to both members.
  const avatar1 = Buffer.concat([rand(12), rand(180)]);
  const updateB = waitFor(socketB, 'profile:update', (p) => p.userId === idA && p.avatar?.size === avatar1.length);
  const put1 = await A.call('PUT', '/api/profile/avatar', {
    rawBody: avatar1, headers: { 'Content-Type': 'application/octet-stream' },
  });
  assert.equal(put1.res.status, 200, put1.text);
  assert.equal(put1.data.avatar.size, avatar1.length);
  assert.equal(typeof put1.data.avatar.updatedAt, 'number');
  const evB = await updateB;
  assert.deepEqual(evB.avatar, put1.data.avatar);
  assert.deepEqual(fs.readFileSync(path.join(avatarDir, idA)), avatar1);
  assert.equal(fs.statSync(path.join(avatarDir, idA)).mode & 0o777, 0o600);
  assert.equal(Math.round(fs.statSync(path.join(avatarDir, idA)).mtimeMs), put1.data.avatar.updatedAt, 'metadata comes from the file stat');

  // Metadata appears in session/room payloads for both partners; no ciphertext or keys leak.
  const meA = await A.call('GET', '/api/me');
  const meB = await B.call('GET', '/api/me');
  const memberAinA = meA.data.room.members.find((m) => m.id === idA);
  const memberAinB = meB.data.room.members.find((m) => m.id === idA);
  assert.deepEqual(memberAinA.avatar, put1.data.avatar);
  assert.deepEqual(memberAinB.avatar, put1.data.avatar);
  assert.equal(meB.data.room.members.find((m) => m.id === idB).avatar, null);

  // Own and partner download return exact opaque bytes; other rooms and unpaired users are refused.
  for (const api of [A, B]) {
    const dl = await fetch(`${srv.url}/api/members/${idA}/avatar`, {
      headers: { Cookie: api.cookie, 'X-Sotto-Client': 'web' },
    });
    assert.equal(dl.status, 200);
    assert.equal(dl.headers.get('content-type'), 'application/octet-stream');
    assert.equal(dl.headers.get('cache-control'), 'no-store');
    assert.equal(dl.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(Buffer.from(await dl.arrayBuffer()), avatar1);
  }
  const noRoomDl = await D.call('GET', `/api/members/${idA}/avatar`);
  assert.equal(noRoomDl.res.status, 404, 'a member of another room cannot fetch this avatar');
  assert.equal(noRoomDl.data.code, 'NOT_FOUND');
  const unpairedDl = await C.call('GET', `/api/members/${idA}/avatar`);
  assert.equal(unpairedDl.res.status, 409);
  assert.equal((await B.call('GET', '/api/members/u_doesnotexist/avatar')).res.status, 404);
  const anonDl = await fetch(`${srv.url}/api/members/${idA}/avatar`);
  assert.equal(anonDl.status, 401);

  // Replace: old ciphertext overwritten, metadata updates.
  await sleep(5);
  const avatar2 = Buffer.concat([rand(12), rand(320)]);
  const put2 = await A.call('PUT', '/api/profile/avatar', {
    rawBody: avatar2, headers: { 'Content-Type': 'application/octet-stream' },
  });
  assert.equal(put2.res.status, 200, put2.text);
  assert.ok(put2.data.avatar.updatedAt > put1.data.avatar.updatedAt);
  assert.deepEqual(fs.readdirSync(avatarDir), [idA], 'replacement leaves no temp files behind');
  assert.deepEqual(fs.readFileSync(path.join(avatarDir, idA)), avatar2);

  // Delete: row and file vanish, partner is notified, GET is 404.
  const cleared = waitFor(socketB, 'profile:update', (p) => p.userId === idA && p.avatar === null);
  const del = await A.call('DELETE', '/api/profile/avatar');
  assert.equal(del.res.status, 204);
  await cleared;
  assert.equal((await B.call('GET', `/api/members/${idA}/avatar`)).res.status, 404);
  assert.deepEqual(fs.readdirSync(avatarDir), []);
  assert.equal(avatarsTable(), undefined);
  assert.equal((await B.call('GET', '/api/me')).data.room.members.find((m) => m.id === idA).avatar, null);
});

// ---------------------------------------------------------------------------
// 11. Blob limits + room dissolution
// ---------------------------------------------------------------------------
test('attachments are capped per room, orphaned blobs expire, and leaving dissolves the room', async () => {
  socketD = await connectSocket(srv.url, D.cookie);
  socketE = await connectSocket(srv.url, E.cookie);
  sockets.push(socketD, socketE);

  // Invalid uploads.
  const tiny = await D.call('POST', '/api/blobs', {
    rawBody: Buffer.alloc(16, 7), headers: { 'Content-Type': 'application/octet-stream' },
  });
  assert.equal(tiny.res.status, 400);
  assert.equal(tiny.data.code, 'BAD_BLOB');
  const wrongType = await D.call('POST', '/api/blobs', { body: { data: 'nope' } });
  assert.equal(wrongType.res.status, 400);
  const tooBig = await D.call('POST', '/api/blobs', {
    rawBody: Buffer.alloc(16 * 1024 * 1024 + 1, 1), headers: { 'Content-Type': 'application/octet-stream' },
  });
  assert.equal(tooBig.res.status, 413);
  assert.equal(tooBig.data.code, 'TOO_LARGE');
  const anonUp = await D.raw('POST', '/api/blobs', {
    rawBody: Buffer.alloc(32, 1), headers: { 'Content-Type': 'application/octet-stream' }, cookie: '',
  });
  assert.equal(anonUp.res.status, 401);
  assert.deepEqual(fs.readdirSync(srv.uploadsDir), []);

  // D uploads; E can download, but cannot attach D's blob to E's message.
  const first = await D.call('POST', '/api/blobs', {
    rawBody: rand(300), headers: { 'Content-Type': 'application/octet-stream' },
  });
  assert.equal(first.res.status, 201);
  const firstBlob = first.data.id;
  const eDl = await fetch(`${srv.url}/api/blobs/${firstBlob}`, { headers: { Cookie: E.cookie } });
  assert.equal(eDl.status, 200);
  await eDl.arrayBuffer();
  const stealId = crypto.randomUUID();
  const steal = await E.call('POST', '/api/messages', {
    body: { id: stealId, envelope: makeEnvelope({ id: stealId, roomId: roomDE, senderId: reg.kai.id }), blobId: firstBlob },
  });
  assert.equal(steal.res.status, 400);
  assert.equal(steal.data.code, 'BAD_BLOB');

  // Fill the room to 120 blobs, then the cap refuses further uploads.
  for (let i = 0; i < 119; i++) {
    const up = await E.call('POST', '/api/blobs', {
      rawBody: rand(20), headers: { 'Content-Type': 'application/octet-stream' },
    });
    assert.equal(up.res.status, 201, `upload ${i + 2}: ${up.text}`);
  }
  assert.equal(dbCount('SELECT COUNT(*) AS n FROM blobs WHERE room_id = ?', roomDE), 120);
  assert.equal(fs.readdirSync(srv.uploadsDir).length, 120);
  const full = await D.call('POST', '/api/blobs', {
    rawBody: rand(20), headers: { 'Content-Type': 'application/octet-stream' },
  });
  assert.equal(full.res.status, 429);
  assert.equal(full.data.code, 'BLOB_LIMIT');

  // Age one orphan past the 1h TTL; the next upload sweeps it and succeeds.
  db.prepare('UPDATE blobs SET created_at = ? WHERE id = ?').run(Date.now() - 2 * 60 * 60 * 1000, firstBlob);
  const sweeper = await D.call('POST', '/api/blobs', {
    rawBody: rand(24), headers: { 'Content-Type': 'application/octet-stream' },
  });
  assert.equal(sweeper.res.status, 201, sweeper.text);
  assert.equal(fs.existsSync(path.join(srv.uploadsDir, firstBlob)), false, 'stale orphan file swept');
  assert.equal(dbBlob(firstBlob), undefined);
  assert.equal(fs.readdirSync(srv.uploadsDir).length, 120);

  // Give D an encrypted avatar so dissolution can prove it is wiped too.
  const avatarDir = path.join(srv.dataDir, 'avatars');
  const dAvatar = Buffer.concat([rand(12), rand(48)]);
  const dPut = await D.call('PUT', '/api/profile/avatar', {
    rawBody: dAvatar, headers: { 'Content-Type': 'application/octet-stream' },
  });
  assert.equal(dPut.res.status, 200, dPut.text);
  assert.deepEqual(fs.readFileSync(path.join(avatarDir, reg.iris.id)), dAvatar);

  // Leave: room, membership, blobs, avatars and files are all purged and both sides notified.
  const dissolvedD = waitFor(socketD, 'pair:dissolved', (p) => p.roomId === roomDE);
  const dissolvedE = waitFor(socketE, 'pair:dissolved', (p) => p.roomId === roomDE);
  const leave = await D.call('POST', '/api/pair/leave');
  assert.equal(leave.res.status, 204);
  await Promise.all([dissolvedD, dissolvedE]);

  assert.equal(db.prepare('SELECT * FROM rooms WHERE id = ?').get(roomDE), undefined);
  assert.equal(dbCount('SELECT COUNT(*) AS n FROM room_members WHERE room_id = ?', roomDE), 0);
  assert.equal(dbCount('SELECT COUNT(*) AS n FROM blobs WHERE room_id = ?', roomDE), 0);
  assert.deepEqual(fs.readdirSync(srv.uploadsDir), []);
  assert.deepEqual(fs.readdirSync(avatarDir), []);
  assert.equal((await E.call('GET', '/api/room')).data.room, null);
  const afterLeave = await E.call('GET', '/api/messages');
  assert.equal(afterLeave.res.status, 409);
  assert.equal((await E.call('POST', '/api/pair/leave')).res.status, 204, 'leave is idempotent');
});

// ---------------------------------------------------------------------------
// 12. Per-room message cap
// ---------------------------------------------------------------------------
test('a room keeps at most 500 messages, purging the oldest with a vanished event', async () => {
  // D and E are free agents again; pair them into a fresh room.
  const inv = await D.call('POST', '/api/pair/invite');
  assert.equal(inv.res.status, 201);
  const rejoin = await E.call('POST', '/api/pair/accept', { body: { code: inv.data.code } });
  assert.equal(rejoin.res.status, 201);
  const freshRoom = rejoin.data.room.id;
  await sleep(150);

  const firstId = crypto.randomUUID();
  const firstSend = await D.call('POST', '/api/messages', {
    body: { id: firstId, envelope: makeEnvelope({ id: firstId, roomId: freshRoom, senderId: reg.iris.id }) },
  });
  assert.equal(firstSend.res.status, 201);

  let lastId = firstId;
  for (let i = 1; i < 500; i++) {
    const mid = crypto.randomUUID();
    const out = await D.call('POST', '/api/messages', {
      body: { id: mid, envelope: makeEnvelope({ id: mid, roomId: freshRoom, senderId: reg.iris.id }) },
    });
    assert.equal(out.res.status, 201, `msg ${i}: ${out.text}`);
    lastId = mid;
  }
  assert.equal(dbCount('SELECT COUNT(*) AS n FROM messages WHERE room_id = ?', freshRoom), 500);

  // The 501st evicts the oldest message and announces it.
  const evicted = waitFor(socketE, 'message:vanished', (m) => m.id === firstId);
  const nextId = crypto.randomUUID();
  const over = await D.call('POST', '/api/messages', {
    body: { id: nextId, envelope: makeEnvelope({ id: nextId, roomId: freshRoom, senderId: reg.iris.id }) },
  });
  assert.equal(over.res.status, 201, over.text);
  const gone = await evicted;
  assert.equal(gone.id, firstId);
  assert.equal(dbMessage(firstId), undefined);
  assert.ok(dbMessage(lastId));
  assert.equal(dbCount('SELECT COUNT(*) AS n FROM messages WHERE room_id = ?', freshRoom), 500);

  const listed = await E.call('GET', '/api/messages');
  assert.equal(listed.data.messages.length, 500);
  assert.equal(listed.data.messages[0].id !== firstId, true);
  assert.equal(listed.data.messages.at(-1).id, nextId);
});

// ---------------------------------------------------------------------------
// 13. Rate limits, secure cookies, ICE env, HSTS (fresh server)
// ---------------------------------------------------------------------------
test('rate limits, secure-cookie mode, HSTS and custom ICE servers', async () => {
  const customIce = [{ urls: 'turn:turn.example.test:3478', username: 'sotto', credential: 'secret' }];
  const s2 = await startServer({
    SOTTO_SECURE_COOKIE: '1',
    SOTTO_ICE_SERVERS: JSON.stringify(customIce),
  });
  try {
    const home = await fetch(`${s2.url}/`);
    assert.equal(home.status, 200);
    assert.equal(home.headers.get('strict-transport-security'), 'max-age=63072000; includeSubDomains');
    await home.arrayBuffer();

    const api = new Api(s2.url);
    const payload = signupPayload('zoe');
    const created = await api.call('POST', '/api/auth/register', { body: payload });
    assert.equal(created.res.status, 201);
    const setCookie = created.setCookies.find((c) => c.startsWith('sotto_session='));
    assert.match(setCookie, /;\s*Secure/i, 'SOTTO_SECURE_COOKIE=1 marks cookies Secure');
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Strict/i);

    // ICE configuration comes from SOTTO_ICE_SERVERS and needs auth.
    const noAuthIce = await fetch(`${s2.url}/api/rtc-config`);
    assert.equal(noAuthIce.status, 401);
    const ice = await api.call('GET', '/api/rtc-config');
    assert.equal(ice.res.status, 200);
    assert.deepEqual(ice.data, { iceServers: customIce });

    // params: 180 per 10 min per IP
    let paramOk = 0;
    let paramLimited = null;
    for (let i = 0; i < 190; i++) {
      const out = await fetch(`${s2.url}/api/auth/params?username=zoe`);
      if (out.status === 429) { paramLimited = await out.json(); break; }
      assert.equal(out.status, 200);
      paramOk += 1;
    }
    assert.equal(paramOk, 180);
    assert.equal(paramLimited.code, 'RATE_LIMITED');

    // accept: 60 per 10 min per IP (one user already registered, cookie valid)
    let acceptAllowed = 0;
    let acceptLimited = null;
    for (let i = 0; i < 70; i++) {
      const out = await api.call('POST', '/api/pair/accept', { body: { code: 'AAAA-AAAA' } });
      if (out.res.status === 429) { acceptLimited = out.data; break; }
      assert.equal(out.res.status, 404);
      assert.equal(out.data.code, 'INVITE_INVALID');
      acceptAllowed += 1;
    }
    assert.equal(acceptAllowed, 60);
    assert.equal(acceptLimited.code, 'RATE_LIMITED');

    // register: 20 per hour per IP (1 used above, so 19 more pass validation-rate gate)
    let regAllowed = 0;
    let regLimited = null;
    for (let i = 0; i < 35; i++) {
      const out = await api.raw('POST', '/api/auth/register', { body: { username: '' } });
      if (out.res.status === 429) { regLimited = out.data; break; }
      assert.equal(out.res.status, 400);
      regAllowed += 1;
    }
    assert.equal(regAllowed, 19);
    assert.equal(regLimited.code, 'RATE_LIMITED');

    // login: 30 per 10 min per IP
    let loginRejected = 0;
    let loginLimited = null;
    let loginCalls = 0;
    for (let i = 0; i < 40; i++) {
      const out = await api.raw('POST', '/api/auth/login', { body: { username: 'nobody', authKey: b64u(rand(32)) } });
      loginCalls += 1;
      if (out.res.status === 429) { loginLimited = out.data; break; }
      assert.equal(out.res.status, 401);
      loginRejected += 1;
    }
    assert.equal(loginRejected, 30);
    assert.equal(loginCalls, 31);
    assert.equal(loginLimited.code, 'RATE_LIMITED');
  } finally {
    await s2.stop();
  }
});

// A default-ICE sanity check on the main server (custom override covered above).
test('rtc-config defaults to public STUN servers', async () => {
  const ice = await A.call('GET', '/api/rtc-config');
  assert.equal(ice.res.status, 200);
  assert.ok(Array.isArray(ice.data.iceServers));
  assert.ok(ice.data.iceServers.some((s) => String(s.urls).includes('stun:')));
});
