/**
 * Sotto client-side cryptography.
 *
 * Identity: long-term ECDH P-256 encryption key + ECDSA P-256 signing key,
 * generated in the browser. Private keys never leave the device unencrypted;
 * the server stores only an AES-256-GCM bundle wrapped by a PBKDF2 key.
 *
 * Messages: every message gets a random AES-256-GCM content key (CK) and a
 * fresh ephemeral ECDH key pair. CK is wrapped once to the sender ("selfWrap",
 * so the sender can recover pending messages on a new session) and once to the
 * recipient's identity key ("peerWrap"). Envelopes are signed with ECDSA and
 * bound to the message id, room, sender and timestamp via AAD.
 */

export const KDF_ITERATIONS = 600_000;
export const PROTOCOL_VERSION = 1;

const subtle = globalThis.crypto.subtle;
const te = new TextEncoder();
const td = new TextDecoder();

export type Bytes = Uint8Array<ArrayBuffer>;
export type PublicJwk = { kty: 'EC'; crv: 'P-256'; x: string; y: string };

export interface Identity {
  encPriv: CryptoKey;
  encPub: CryptoKey;
  sigPriv: CryptoKey;
  sigPub: CryptoKey;
  encPubJwk: PublicJwk;
  sigPubJwk: PublicJwk;
}

export interface KeyBundle {
  v: 1;
  iv: string;
  ct: string;
}

export interface Envelope {
  v: 1;
  id: string;
  roomId: string;
  senderId: string;
  createdAt: number;
  epk: PublicJwk;
  content: { iv: string; ct: string };
  selfWrap: { iv: string; ct: string };
  peerWrap: { iv: string; ct: string };
  sig: string;
}

export type MediaPayload = {
  blobId: string;
  key: string;
  iv: string;
  mime: string;
  name: string;
  size: number;
  width?: number;
  height?: number;
};

export type MessagePayload =
  | { kind: 'text'; text: string }
  | { kind: 'gif'; title: string; media: MediaPayload; caption?: string }
  | { kind: 'image'; media: MediaPayload; caption?: string };

// ---------------------------------------------------------------------------
// Encoding helpers
// ---------------------------------------------------------------------------
export function utf8(input: string): Bytes {
  return te.encode(input) as Bytes;
}

export function b64uEncode(input: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < input.length; i += chunk) {
    binary += String.fromCharCode(...input.subarray(i, i + chunk));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64uDecode(input: string): Bytes {
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export function randomBytes(length: number): Bytes {
  const out = new Uint8Array(new ArrayBuffer(length));
  globalThis.crypto.getRandomValues(out);
  return out;
}

export function toBase64(input: Uint8Array): string {
  return b64uEncode(input);
}

export function cleanPublicJwk(jwk: JsonWebKey): PublicJwk {
  return { kty: 'EC', crv: 'P-256', x: String(jwk.x), y: String(jwk.y) };
}

function cleanPrivateJwk(jwk: JsonWebKey): JsonWebKey {
  return { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d, ext: true };
}

// ---------------------------------------------------------------------------
// Password KDFs
// ---------------------------------------------------------------------------
async function pbkdf2(password: string, salt: Bytes, iterations: number): Promise<Bytes> {
  const base = await subtle.importKey('raw', utf8(password.normalize('NFKC')), 'PBKDF2', false, ['deriveBits']);
  const bits = await subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    base,
    256,
  );
  return new Uint8Array(bits);
}

async function importAesGcmKey(raw: Bytes): Promise<CryptoKey> {
  return subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

export interface DerivedCredentials {
  authKey: string;
  wrapKey: CryptoKey;
}

/**
 * Derive two domain-separated keys from the password:
 *  - authKey is sent to the server as the login verifier (the server scrypts it again)
 *  - wrapKey never leaves the browser and wraps the private key bundle
 */
export async function deriveCredentials(
  password: string,
  authSalt: string,
  authIter: number,
  wrapSalt: string,
  wrapIter: number,
): Promise<DerivedCredentials> {
  const [auth, wrap] = await Promise.all([
    pbkdf2(password, b64uDecode(authSalt), authIter),
    pbkdf2(password, b64uDecode(wrapSalt), wrapIter),
  ]);
  return { authKey: b64uEncode(auth), wrapKey: await importAesGcmKey(wrap) };
}

// ---------------------------------------------------------------------------
// Identity keys + encrypted key bundle
// ---------------------------------------------------------------------------
export async function importEncPublicKey(jwk: PublicJwk): Promise<CryptoKey> {
  return subtle.importKey(
    'jwk',
    { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, ext: true },
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    [],
  );
}

export async function importSigPublicKey(jwk: PublicJwk): Promise<CryptoKey> {
  return subtle.importKey(
    'jwk',
    { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, ext: true },
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['verify'],
  );
}

async function generateIdentityKeys(): Promise<{ identity: Identity; raw: { enc: JsonWebKey; sig: JsonWebKey } }> {
  const encPair = (await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair;
  const sigPair = (await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const encPubRaw = await subtle.exportKey('jwk', encPair.publicKey);
  const encPrivRaw = await subtle.exportKey('jwk', encPair.privateKey);
  const sigPubRaw = await subtle.exportKey('jwk', sigPair.publicKey);
  const sigPrivRaw = await subtle.exportKey('jwk', sigPair.privateKey);

  const encPubJwk = cleanPublicJwk(encPubRaw);
  const sigPubJwk = cleanPublicJwk(sigPubRaw);
  const encPriv = await subtle.importKey(
    'jwk', cleanPrivateJwk(encPrivRaw), { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits'],
  );
  const sigPriv = await subtle.importKey(
    'jwk', cleanPrivateJwk(sigPrivRaw), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'],
  );
  const identity: Identity = {
    encPriv,
    encPub: await importEncPublicKey(encPubJwk),
    sigPriv,
    sigPub: await importSigPublicKey(sigPubJwk),
    encPubJwk,
    sigPubJwk,
  };
  return {
    identity,
    raw: { enc: cleanPrivateJwk(encPrivRaw), sig: cleanPrivateJwk(sigPrivRaw) },
  };
}

interface PlainBundle {
  v: 1;
  encPub: PublicJwk;
  sigPub: PublicJwk;
  encPriv: JsonWebKey;
  sigPriv: JsonWebKey;
}

export async function encryptKeyBundle(
  identity: Identity,
  raw: { enc: JsonWebKey; sig: JsonWebKey },
  wrapKey: CryptoKey,
): Promise<KeyBundle> {
  const plain: PlainBundle = {
    v: 1,
    encPub: identity.encPubJwk,
    sigPub: identity.sigPubJwk,
    encPriv: raw.enc,
    sigPriv: raw.sig,
  };
  const iv = randomBytes(12);
  const ct = await subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: utf8('sotto/v1/key-bundle') },
    wrapKey,
    utf8(JSON.stringify(plain)),
  );
  return { v: 1, iv: b64uEncode(iv), ct: b64uEncode(new Uint8Array(ct)) };
}

export async function decryptKeyBundle(bundle: KeyBundle, wrapKey: CryptoKey): Promise<Identity> {
  if (!bundle || bundle.v !== 1) throw new Error('BAD_BUNDLE');
  let plaintext: ArrayBuffer;
  try {
    plaintext = await subtle.decrypt(
      { name: 'AES-GCM', iv: b64uDecode(bundle.iv), additionalData: utf8('sotto/v1/key-bundle') },
      wrapKey,
      b64uDecode(bundle.ct),
    );
  } catch {
    throw new Error('WRONG_PASSWORD');
  }
  const plain = JSON.parse(td.decode(plaintext)) as PlainBundle;
  if (!plain?.encPriv?.d || !plain?.sigPriv?.d || !plain?.encPub?.x || !plain?.sigPub?.x) {
    throw new Error('BAD_BUNDLE');
  }
  const encPubJwk = cleanPublicJwk(plain.encPub);
  const sigPubJwk = cleanPublicJwk(plain.sigPub);
  return {
    encPriv: await subtle.importKey(
      'jwk', cleanPrivateJwk(plain.encPriv), { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits'],
    ),
    encPub: await importEncPublicKey(encPubJwk),
    sigPriv: await subtle.importKey(
      'jwk', cleanPrivateJwk(plain.sigPriv), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'],
    ),
    sigPub: await importSigPublicKey(sigPubJwk),
    encPubJwk,
    sigPubJwk,
  };
}

export interface SignupCrypto {
  identity: Identity;
  encPub: PublicJwk;
  sigPub: PublicJwk;
  authKey: string;
  authSalt: string;
  authIter: number;
  wrapSalt: string;
  wrapIter: number;
  keyBundle: KeyBundle;
}

/** Generate a brand-new identity and password-wrapped key bundle for sign-up. */
export async function createSignupCrypto(password: string): Promise<SignupCrypto> {
  const authSalt = b64uEncode(randomBytes(16));
  const wrapSalt = b64uEncode(randomBytes(16));
  const { authKey, wrapKey } = await deriveCredentials(
    password, authSalt, KDF_ITERATIONS, wrapSalt, KDF_ITERATIONS,
  );
  const { identity, raw } = await generateIdentityKeys();
  const keyBundle = await encryptKeyBundle(identity, raw, wrapKey);
  return {
    identity,
    encPub: identity.encPubJwk,
    sigPub: identity.sigPubJwk,
    authKey,
    authSalt,
    authIter: KDF_ITERATIONS,
    wrapSalt,
    wrapIter: KDF_ITERATIONS,
    keyBundle,
  };
}

/** Derive login credentials and unlock an existing key bundle locally. */
export async function unlockWithPassword(
  password: string,
  params: { authSalt: string; authIter: number; wrapSalt: string; wrapIter: number },
  keyBundle: KeyBundle,
): Promise<{ identity: Identity; authKey: string }> {
  const { authKey, wrapKey } = await deriveCredentials(
    password, params.authSalt, params.authIter, params.wrapSalt, params.wrapIter,
  );
  const identity = await decryptKeyBundle(keyBundle, wrapKey);
  return { identity, authKey };
}

// ---------------------------------------------------------------------------
// ECDH + HKDF helpers
// ---------------------------------------------------------------------------
async function ecdh(priv: CryptoKey, pubJwk: PublicJwk): Promise<Bytes> {
  const pub = await importEncPublicKey(pubJwk);
  const bits = await subtle.deriveBits({ name: 'ECDH', public: pub }, priv, 256);
  return new Uint8Array(bits);
}

async function hkdfAesKey(ikm: Bytes, info: string): Promise<CryptoKey> {
  const base = await subtle.importKey('raw', ikm, 'HKDF', false, ['deriveKey']);
  return subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: utf8(info) },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

async function wrapContentKey(kek: CryptoKey, ck: Bytes, aad: Bytes): Promise<{ iv: string; ct: string }> {
  const iv = randomBytes(12);
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, kek, ck);
  return { iv: b64uEncode(iv), ct: b64uEncode(new Uint8Array(ct)) };
}

async function unwrapContentKey(kek: CryptoKey, wrapped: { iv: string; ct: string }, aad: Bytes): Promise<Bytes> {
  const pt = await subtle.decrypt(
    { name: 'AES-GCM', iv: b64uDecode(wrapped.iv), additionalData: aad },
    kek,
    b64uDecode(wrapped.ct),
  );
  return new Uint8Array(pt);
}

// ---------------------------------------------------------------------------
// Signed, encrypted message envelopes
// ---------------------------------------------------------------------------
export function messageAad(id: string, roomId: string, senderId: string, createdAt: number): Bytes {
  return utf8(`sotto/v1/msg|${id}|${roomId}|${senderId}|${createdAt}`);
}

export function signableEnvelope(env: Omit<Envelope, 'sig'> | Envelope): string {
  return JSON.stringify({
    v: env.v,
    id: env.id,
    roomId: env.roomId,
    senderId: env.senderId,
    createdAt: env.createdAt,
    epk: { kty: 'EC', crv: 'P-256', x: env.epk.x, y: env.epk.y },
    content: { iv: env.content.iv, ct: env.content.ct },
    selfWrap: { iv: env.selfWrap.iv, ct: env.selfWrap.ct },
    peerWrap: { iv: env.peerWrap.iv, ct: env.peerWrap.ct },
  });
}

export async function sealMessage(params: {
  identity: Identity;
  senderId: string;
  peerEncPub: PublicJwk;
  roomId: string;
  id: string;
  createdAt: number;
  payload: MessagePayload;
}): Promise<Envelope> {
  const { identity, senderId, peerEncPub, roomId, id, createdAt, payload } = params;
  const ck = randomBytes(32);
  const contentIv = randomBytes(12);
  const contentKey = await importAesGcmKey(ck);
  const aad = messageAad(id, roomId, senderId, createdAt);
  const ct = await subtle.encrypt(
    { name: 'AES-GCM', iv: contentIv, additionalData: aad },
    contentKey,
    utf8(JSON.stringify(payload)),
  );

  const ephemeral = (await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair;
  const epkJwk = cleanPublicJwk(await subtle.exportKey('jwk', ephemeral.publicKey));
  const wrapAad = utf8(id);

  const selfShared = await ecdh(ephemeral.privateKey, identity.encPubJwk);
  const selfKek = await hkdfAesKey(selfShared, `sotto/v1/self|${id}`);
  const selfWrap = await wrapContentKey(selfKek, ck, wrapAad);

  const peerShared = await ecdh(ephemeral.privateKey, peerEncPub);
  const peerKek = await hkdfAesKey(peerShared, `sotto/v1/peer|${id}`);
  const peerWrap = await wrapContentKey(peerKek, ck, wrapAad);

  const unsigned: Omit<Envelope, 'sig'> = {
    v: 1,
    id,
    roomId,
    senderId,
    createdAt,
    epk: epkJwk,
    content: { iv: b64uEncode(contentIv), ct: b64uEncode(new Uint8Array(ct)) },
    selfWrap,
    peerWrap,
  };
  const sigBuf = await subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    identity.sigPriv,
    utf8(signableEnvelope(unsigned)),
  );
  return { ...unsigned, sig: b64uEncode(new Uint8Array(sigBuf)) };
}

export async function openMessage(params: {
  identity: Identity;
  myUserId: string;
  envelope: Envelope;
  roomId: string;
  peerSigPub: PublicJwk;
}): Promise<MessagePayload> {
  const { identity, myUserId, envelope: env, roomId, peerSigPub } = params;
  if (
    !env || env.v !== 1 || env.roomId !== roomId ||
    (env.senderId !== myUserId && typeof env.senderId !== 'string') ||
    !env.epk || !env.content || !env.selfWrap || !env.peerWrap || !env.sig
  ) {
    throw new Error('BAD_ENVELOPE');
  }
  const isMine = env.senderId === myUserId;
  const sigPub = isMine ? identity.sigPubJwk : peerSigPub;
  const sigKey = await importSigPublicKey(cleanPublicJwk(sigPub));
  const valid = await subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    sigKey,
    b64uDecode(env.sig),
    utf8(signableEnvelope(env)),
  );
  if (!valid) throw new Error('BAD_SIGNATURE');

  const shared = await ecdh(identity.encPriv, cleanPublicJwk(env.epk));
  const kek = await hkdfAesKey(shared, `sotto/v1/${isMine ? 'self' : 'peer'}|${env.id}`);
  const ck = await unwrapContentKey(kek, isMine ? env.selfWrap : env.peerWrap, utf8(env.id));
  const ckKey = await importAesGcmKey(ck);
  let plaintext: ArrayBuffer;
  try {
    plaintext = await subtle.decrypt(
      { name: 'AES-GCM', iv: b64uDecode(env.content.iv), additionalData: messageAad(env.id, env.roomId, env.senderId, env.createdAt) },
      ckKey,
      b64uDecode(env.content.ct),
    );
  } catch {
    throw new Error('DECRYPT_FAILED');
  }
  const payload = JSON.parse(td.decode(plaintext)) as MessagePayload;
  if (!payload || typeof payload !== 'object') throw new Error('BAD_PAYLOAD');
  if (payload.kind === 'text' && typeof payload.text !== 'string') throw new Error('BAD_PAYLOAD');
  if ((payload.kind === 'gif' || payload.kind === 'image') && !payload.media?.blobId) throw new Error('BAD_PAYLOAD');
  return payload;
}

// ---------------------------------------------------------------------------
// Encrypted attachments
// ---------------------------------------------------------------------------
const BLOB_AAD = utf8('sotto/v1/blob');

export async function encryptAttachment(bytes: Uint8Array): Promise<{
  ciphertext: Uint8Array;
  key: string;
  iv: string;
}> {
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const keyObj = await importAesGcmKey(key);
  const ct = await subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: BLOB_AAD },
    keyObj,
    bytes as BufferSource,
  );
  return { ciphertext: new Uint8Array(ct), key: b64uEncode(key), iv: b64uEncode(iv) };
}

export async function decryptAttachment(ciphertext: ArrayBuffer, keyB64: string, ivB64: string): Promise<Bytes> {
  const keyObj = await importAesGcmKey(b64uDecode(keyB64));
  const pt = await subtle.decrypt(
    { name: 'AES-GCM', iv: b64uDecode(ivB64), additionalData: BLOB_AAD },
    keyObj,
    ciphertext,
  );
  return new Uint8Array(pt);
}

// ---------------------------------------------------------------------------
// Encrypted profile photo (sealed with the pairwise key, opaque to the relay)
// ---------------------------------------------------------------------------
const AVATAR_AAD = utf8('sotto/v1/avatar');
export const AVATAR_IV_BYTES = 12;

export async function sealAvatar(pairKey: CryptoKey, bytes: Uint8Array): Promise<Uint8Array> {
  const iv = randomBytes(AVATAR_IV_BYTES);
  const ct = await subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: AVATAR_AAD },
    pairKey,
    bytes as BufferSource,
  );
  const out = new Uint8Array(AVATAR_IV_BYTES + ct.byteLength);
  out.set(iv, 0);
  out.set(new Uint8Array(ct), AVATAR_IV_BYTES);
  return out;
}

export async function openAvatar(pairKey: CryptoKey, payload: ArrayBuffer | Uint8Array): Promise<Bytes> {
  const all = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
  if (all.byteLength < AVATAR_IV_BYTES + 16) throw new Error('BAD_AVATAR');
  try {
    const iv = all.subarray(0, AVATAR_IV_BYTES);
    const ct = all.subarray(AVATAR_IV_BYTES);
    const pt = await subtle.decrypt(
      { name: 'AES-GCM', iv: iv as BufferSource, additionalData: AVATAR_AAD },
      pairKey,
      ct as BufferSource,
    );
    return new Uint8Array(pt);
  } catch {
    throw new Error('DECRYPT_FAILED');
  }
}

// ---------------------------------------------------------------------------
// Pairwise signal key (call signaling, typing, reactions, screenshots)
// ---------------------------------------------------------------------------
export async function derivePairKey(
  identity: Identity,
  myUserId: string,
  peerUserId: string,
  peerEncPub: PublicJwk,
): Promise<CryptoKey> {
  const shared = await ecdh(identity.encPriv, cleanPublicJwk(peerEncPub));
  const ids = [myUserId, peerUserId].sort().join('|');
  const base = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  return subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: utf8(ids), info: utf8('sotto/v1/signal') },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export interface SealedSignal {
  iv: string;
  ct: string;
}

export async function sealSignal(pairKey: CryptoKey, payload: unknown): Promise<SealedSignal> {
  const iv = randomBytes(12);
  const ct = await subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: utf8('sotto/v1/signal') },
    pairKey,
    utf8(JSON.stringify(payload)),
  );
  return { iv: b64uEncode(iv), ct: b64uEncode(new Uint8Array(ct)) };
}

export async function openSignal<T = unknown>(pairKey: CryptoKey, sealed: SealedSignal): Promise<T | null> {
  try {
    const pt = await subtle.decrypt(
      { name: 'AES-GCM', iv: b64uDecode(sealed.iv), additionalData: utf8('sotto/v1/signal') },
      pairKey,
      b64uDecode(sealed.ct),
    );
    return JSON.parse(td.decode(pt)) as T;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Safety number
// ---------------------------------------------------------------------------
export async function computeSafetyNumber(
  me: { id: string; encPub: PublicJwk; sigPub: PublicJwk },
  peer: { id: string; encPub: PublicJwk; sigPub: PublicJwk },
): Promise<string> {
  const item = (u: { id: string; encPub: PublicJwk; sigPub: PublicJwk }) => {
    const enc = cleanPublicJwk(u.encPub);
    const sig = cleanPublicJwk(u.sigPub);
    return [u.id, enc.x, enc.y, sig.x, sig.y].join(':');
  };
  const parts = [item(me), item(peer)].sort();
  const digest = new Uint8Array(await subtle.digest('SHA-256', utf8(parts.join('|'))));
  let n = BigInt('0x' + Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join(''));
  const groups: string[] = [];
  for (let i = 0; i < 12; i++) {
    groups.push((n % 100000n).toString().padStart(5, '0'));
    n /= 100000n;
  }
  return groups.join(' ');
}
