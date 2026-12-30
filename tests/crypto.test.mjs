/**
 * Unit tests for Sotto's client-side cryptography (src/lib/crypto.ts).
 *
 * Node 26 can import the TypeScript module directly (type stripping), so these
 * tests exercise the exact code the browser runs.
 */
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import {
  AVATAR_IV_BYTES,
  KDF_ITERATIONS,
  PROTOCOL_VERSION,
  b64uDecode,
  b64uEncode,
  computeSafetyNumber,
  createSignupCrypto,
  decryptAttachment,
  decryptKeyBundle,
  deriveCredentials,
  derivePairKey,
  encryptAttachment,
  openAvatar,
  openMessage,
  openSignal,
  randomBytes,
  sealAvatar,
  sealMessage,
  sealSignal,
  unlockWithPassword,
  utf8,
} from '../src/lib/crypto.ts';

const A_ID = 'u_alpha';
const B_ID = 'u_bravo';
const C_ID = 'u_charlie';
const ROOM = 'r_testroom';

let alice;
let bob;
let eve;

before(async () => {
  [alice, bob, eve] = await Promise.all([
    createSignupCrypto('correct horse battery staple'),
    createSignupCrypto('another strong passphrase 42!'),
    createSignupCrypto('eve is not invited at all'),
  ]);
});

test('KDF + protocol constants match the documented spec', () => {
  assert.equal(KDF_ITERATIONS, 600_000);
  assert.equal(PROTOCOL_VERSION, 1);
});

test('base64url helpers round-trip arbitrary bytes without padding', () => {
  for (const len of [0, 1, 2, 15, 16, 31, 32, 33, 255, 1024]) {
    const bytes = randomBytes(len);
    const enc = b64uEncode(bytes);
    assert.match(enc, /^[A-Za-z0-9_-]*$/);
    assert.deepEqual(b64uDecode(enc), bytes);
  }
  // URL-safe alphabet, not standard base64.
  assert.equal(b64uEncode(new Uint8Array([0xfb, 0xff, 0xfe])), '-__-');
  assert.deepEqual(utf8('sotto 🌙'), new TextEncoder().encode('sotto 🌙'));
});

test('password KDF is deterministic and domain-separated', async () => {
  const saltA = b64uEncode(randomBytes(16));
  const saltB = b64uEncode(randomBytes(16));
  const one = await deriveCredentials('passphrase', saltA, 1000, saltB, 1000);
  const two = await deriveCredentials('passphrase', saltA, 1000, saltB, 1000);
  const other = await deriveCredentials('passphrase!', saltA, 1000, saltB, 1000);
  assert.equal(one.authKey, two.authKey);
  assert.notEqual(one.authKey, other.authKey);
  assert.equal(b64uDecode(one.authKey).length, 32);
  assert.match(one.authKey, /^[A-Za-z0-9_-]{43}$/);
});

test('signup creates a P-256 identity whose private keys are sealed in the key bundle', async () => {
  assert.equal(alice.authIter, 600_000);
  assert.equal(alice.wrapIter, 600_000);
  assert.equal(alice.keyBundle.v, 1);
  assert.match(alice.encPub.kty, /^EC$/);
  assert.equal(alice.encPub.crv, 'P-256');
  assert.equal(alice.encPub.d, undefined);
  assert.equal(alice.sigPub.d, undefined);
  assert.ok(alice.encPub.x.length >= 40 && alice.encPub.y.length >= 40);
  assert.ok(alice.sigPub.x.length >= 40 && alice.sigPub.y.length >= 40);

  // The bundle is opaque ciphertext: no private scalar, no JWK fields.
  const serialized = JSON.stringify(alice.keyBundle);
  assert.equal(serialized.includes('"d"'), false);
  assert.equal(serialized.includes(alice.identity.encPubJwk.x), false);
  assert.equal(serialized.includes(alice.identity.sigPubJwk.x), false);

  // Each signup gets a fresh identity and fresh salts.
  assert.notEqual(alice.encPub.x, bob.encPub.x);
  assert.notEqual(alice.authSalt, bob.authSalt);
  assert.notEqual(alice.wrapSalt, bob.wrapSalt);
  assert.notEqual(alice.authKey, bob.authKey);
});

test('unlockWithPassword recovers the identity; wrong password or tampering fails', async () => {
  const params = {
    authSalt: alice.authSalt, authIter: alice.authIter,
    wrapSalt: alice.wrapSalt, wrapIter: alice.wrapIter,
  };
  const unlocked = await unlockWithPassword('correct horse battery staple', params, alice.keyBundle);
  assert.equal(unlocked.authKey, alice.authKey);
  assert.deepEqual(unlocked.identity.encPubJwk, alice.encPub);
  assert.deepEqual(unlocked.identity.sigPubJwk, alice.sigPub);

  await assert.rejects(
    () => unlockWithPassword('wrong password', params, alice.keyBundle),
    /WRONG_PASSWORD/,
  );

  // Flipping a ciphertext byte must fail authentication.
  const ct = b64uDecode(alice.keyBundle.ct);
  ct[ct.length - 1] ^= 0x01;
  const tampered = { ...alice.keyBundle, ct: b64uEncode(ct) };
  await assert.rejects(
    () => unlockWithPassword('correct horse battery staple', params, tampered),
    /WRONG_PASSWORD/,
  );

  // Re-wrapping under a different wrap key keeps working through decryptKeyBundle
  // only with the matching key.
  const wrongKey = await deriveCredentials('other', params.wrapSalt, 1000, params.wrapSalt, 1000);
  await assert.rejects(() => decryptKeyBundle(alice.keyBundle, wrongKey.wrapKey), /WRONG_PASSWORD/);
});

test('sealed text message opens for recipient and sender, but nobody else', async () => {
  const id = 'm_00000000-0000-4000-8000-000000000001';
  const createdAt = Date.now();
  const env = await sealMessage({
    identity: alice.identity,
    senderId: A_ID,
    peerEncPub: bob.encPub,
    roomId: ROOM,
    id,
    createdAt,
    payload: { kind: 'text', text: 'Meet me at midnight 🌙 — bring the ledger.' },
  });

  assert.equal(env.v, 1);
  assert.equal(env.id, id);
  assert.equal(env.roomId, ROOM);
  assert.equal(env.senderId, A_ID);
  assert.equal(env.createdAt, createdAt);
  assert.equal(env.epk.kty, 'EC');
  assert.equal(env.epk.crv, 'P-256');
  assert.equal(env.epk.d, undefined);
  assert.equal(typeof env.sig, 'string');
  assert.ok(b64uDecode(env.sig).length >= 64, 'ECDSA P-256 signature is 64+ bytes');

  // Nothing legible leaks into the envelope.
  const wire = JSON.stringify(env);
  assert.equal(wire.includes('midnight'), false);
  assert.equal(wire.includes('ledger'), false);
  assert.notEqual(env.content.ct, env.selfWrap.ct);
  assert.notEqual(env.selfWrap.ct, env.peerWrap.ct);

  // Recipient opens with sender's signing key.
  const forBob = await openMessage({
    identity: bob.identity, myUserId: B_ID, envelope: env, roomId: ROOM, peerSigPub: alice.sigPub,
  });
  assert.deepEqual(forBob, { kind: 'text', text: 'Meet me at midnight 🌙 — bring the ledger.' });

  // Sender can re-open their own pending message (selfWrap).
  const forAlice = await openMessage({
    identity: alice.identity, myUserId: A_ID, envelope: env, roomId: ROOM, peerSigPub: bob.sigPub,
  });
  assert.deepEqual(forAlice, forBob);

  // A third identity holds neither wrap key, even though the signature verifies.
  await assert.rejects(() => openMessage({
    identity: eve.identity, myUserId: C_ID, envelope: env, roomId: ROOM, peerSigPub: alice.sigPub,
  }));

  // Using the wrong peer signing key must fail signature verification.
  await assert.rejects(() => openMessage({
    identity: bob.identity, myUserId: B_ID, envelope: env, roomId: ROOM, peerSigPub: eve.sigPub,
  }), /BAD_SIGNATURE/);

  // Bound to room.
  await assert.rejects(() => openMessage({
    identity: bob.identity, myUserId: B_ID, envelope: env, roomId: 'r_other', peerSigPub: alice.sigPub,
  }), /BAD_ENVELOPE/);
});

test('every sealed message uses fresh content key and ephemeral key material', async () => {
  const base = {
    identity: alice.identity, senderId: A_ID, peerEncPub: bob.encPub, roomId: ROOM,
    payload: { kind: 'text', text: 'same words' },
  };
  const one = await sealMessage({ ...base, id: 'm_one', createdAt: 1_700_000_000_000 });
  const two = await sealMessage({ ...base, id: 'm_one', createdAt: 1_700_000_000_000 });
  assert.notEqual(one.epk.x, two.epk.x);
  assert.notEqual(one.content.ct, two.content.ct);
  assert.notEqual(one.content.iv, two.content.iv);
  assert.notEqual(one.sig, two.sig);
});

test('envelope tampering is rejected: ciphertext, signature, timestamp, sender', async () => {
  const id = 'm_tamper';
  const createdAt = 1_700_000_000_000;
  const env = await sealMessage({
    identity: alice.identity, senderId: A_ID, peerEncPub: bob.encPub, roomId: ROOM,
    id, createdAt, payload: { kind: 'text', text: 'vanish me' },
  });
  const open = (e) => openMessage({
    identity: bob.identity, myUserId: B_ID, envelope: e, roomId: ROOM, peerSigPub: alice.sigPub,
  });
  const clone = () => JSON.parse(JSON.stringify(env));

  const badSig = clone();
  const sigBytes = b64uDecode(badSig.sig);
  sigBytes[3] ^= 0xff;
  badSig.sig = b64uEncode(sigBytes);
  await assert.rejects(() => open(badSig), /BAD_SIGNATURE/);

  const badCt = clone();
  const ctBytes = b64uDecode(badCt.content.ct);
  ctBytes[0] ^= 0x01;
  badCt.content.ct = b64uEncode(ctBytes);
  await assert.rejects(() => open(badCt), /BAD_SIGNATURE/);

  const badTime = clone();
  badTime.createdAt = createdAt + 1;
  await assert.rejects(() => open(badTime), /BAD_SIGNATURE/);

  const badSender = clone();
  badSender.senderId = C_ID;
  await assert.rejects(() => open(badSender), /BAD_SIGNATURE/);

  const badId = clone();
  badId.id = 'm_other';
  await assert.rejects(() => open(badId), /BAD_SIGNATURE/);

  const badVersion = clone();
  badVersion.v = 2;
  await assert.rejects(() => open(badVersion), /BAD_ENVELOPE/);

  // The untouched envelope still opens.
  assert.deepEqual(await open(env), { kind: 'text', text: 'vanish me' });
});

test('image and GIF payloads round-trip with their media descriptors', async () => {
  const media = {
    blobId: 'b_abc123', key: b64uEncode(randomBytes(32)), iv: b64uEncode(randomBytes(12)),
    mime: 'image/webp', name: 'wave.webp', size: 42_000, width: 320, height: 240,
  };
  const gif = await sealMessage({
    identity: bob.identity, senderId: B_ID, peerEncPub: alice.encPub, roomId: ROOM,
    id: 'm_gif', createdAt: 1_700_000_000_000,
    payload: { kind: 'gif', title: 'Friendly wave', media },
  });
  const opened = await openMessage({
    identity: alice.identity, myUserId: A_ID, envelope: gif, roomId: ROOM, peerSigPub: bob.sigPub,
  });
  assert.deepEqual(opened, { kind: 'gif', title: 'Friendly wave', media });

  const image = await sealMessage({
    identity: alice.identity, senderId: A_ID, peerEncPub: bob.encPub, roomId: ROOM,
    id: 'm_img', createdAt: 1_700_000_000_000,
    payload: { kind: 'image', media: { ...media, mime: 'image/jpeg', name: 'dinner.jpg' }, caption: 'look' },
  });
  const openedImg = await openMessage({
    identity: bob.identity, myUserId: B_ID, envelope: image, roomId: ROOM, peerSigPub: alice.sigPub,
  });
  assert.equal(openedImg.kind, 'image');
  assert.equal(openedImg.caption, 'look');
  assert.equal(openedImg.media.blobId, 'b_abc123');
});

test('attachment encryption uses AES-GCM with a unique key/iv per file', async () => {
  const plain = randomBytes(5000);
  plain.set(utf8('top secret travel itinerary'));

  const one = await encryptAttachment(plain);
  const two = await encryptAttachment(plain);
  assert.equal(one.ciphertext.length, plain.length + 16, 'GCM appends a 16-byte tag');
  assert.notEqual(one.key, two.key);
  assert.notEqual(one.iv, two.iv);
  assert.notDeepEqual(one.ciphertext, two.ciphertext);
  assert.equal(Buffer.from(one.ciphertext).includes(Buffer.from('top secret')), false);

  const decrypted = await decryptAttachment(one.ciphertext, one.key, one.iv);
  assert.deepEqual(decrypted, plain);

  // Wrong key, wrong IV, tampered ciphertext, and raw plaintext all fail.
  await assert.rejects(() => decryptAttachment(one.ciphertext, two.key, one.iv));
  await assert.rejects(() => decryptAttachment(one.ciphertext, one.key, two.iv));
  const tampered = Uint8Array.from(one.ciphertext);
  tampered[17] ^= 0x80;
  await assert.rejects(() => decryptAttachment(tampered.buffer, one.key, one.iv));
  await assert.rejects(() => decryptAttachment(plain.buffer, one.key, one.iv));
});

test('pair key is symmetric, separates identities, and seals ephemeral signals', async () => {
  const aKey = await derivePairKey(alice.identity, A_ID, B_ID, bob.encPub);
  const bKey = await derivePairKey(bob.identity, B_ID, A_ID, alice.encPub);
  const eKey = await derivePairKey(eve.identity, C_ID, B_ID, bob.encPub);

  const sealed = await sealSignal(aKey, { type: 'reaction', messageId: 'm_1', emoji: '🔥' });
  assert.equal(JSON.stringify(sealed).includes('reaction'), false);
  assert.deepEqual(await openSignal(bKey, sealed), { type: 'reaction', messageId: 'm_1', emoji: '🔥' });

  // ECDH symmetry also works when the other side seals first.
  const back = await sealSignal(bKey, { type: 'screenshot-alert', at: 123 });
  assert.deepEqual(await openSignal(aKey, back), { type: 'screenshot-alert', at: 123 });

  // A third identity cannot open the signal, and tampering yields null.
  assert.equal(await openSignal(eKey, sealed), null);
  const bad = { iv: sealed.iv, ct: sealed.ct.slice(0, -2) + (sealed.ct.endsWith('A') ? 'BB' : 'AA') };
  assert.equal(await openSignal(bKey, bad), null);
  assert.equal(await openSignal(bKey, { iv: 'not-base64!', ct: sealed.ct }), null);
});

test('profile photos are sealed with the pair key, opaque, and domain-separated', async () => {
  const aKey = await derivePairKey(alice.identity, A_ID, B_ID, bob.encPub);
  const bKey = await derivePairKey(bob.identity, B_ID, A_ID, alice.encPub);
  const eKey = await derivePairKey(eve.identity, C_ID, B_ID, bob.encPub);

  const photo = randomBytes(4096);
  photo.set([0xff, 0xd8, 0xff, 0xe0], 0);
  photo.set(utf8('EXIF-secret-location'), 64);

  const sealed = await sealAvatar(aKey, photo);
  assert.equal(sealed.length, AVATAR_IV_BYTES + photo.length + 16, '12-byte IV prefix + AES-GCM ciphertext/tag');
  const body = Buffer.from(sealed.subarray(AVATAR_IV_BYTES));
  assert.equal(body.subarray(0, 4).equals(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), false, 'no JPEG header in ciphertext');
  assert.equal(body.includes(Buffer.from('EXIF-secret-location')), false, 'no plaintext metadata in ciphertext');

  // Both partners derive the same key and can open it.
  assert.deepEqual(await openAvatar(aKey, sealed), photo);
  assert.deepEqual(await openAvatar(bKey, sealed), photo);

  // Fresh IV every time.
  const again = await sealAvatar(aKey, photo);
  assert.notDeepEqual(again.subarray(0, AVATAR_IV_BYTES), sealed.subarray(0, AVATAR_IV_BYTES));
  assert.notDeepEqual(again.subarray(AVATAR_IV_BYTES), sealed.subarray(AVATAR_IV_BYTES));

  // Wrong key, tampering and truncation fail.
  await assert.rejects(() => openAvatar(eKey, sealed), /DECRYPT_FAILED/);
  const tampered = Uint8Array.from(sealed);
  tampered[tampered.length - 1] ^= 0x01;
  await assert.rejects(() => openAvatar(bKey, tampered), /DECRYPT_FAILED/);
  await assert.rejects(() => openAvatar(aKey, sealed.subarray(0, AVATAR_IV_BYTES + 15)), /BAD_AVATAR/);

  // Domain separation: avatar ciphertext is not a valid signal and vice versa.
  assert.equal(await openSignal(aKey, {
    iv: b64uEncode(sealed.subarray(0, AVATAR_IV_BYTES)),
    ct: b64uEncode(sealed.subarray(AVATAR_IV_BYTES)),
  }), null);
  const signal = await sealSignal(aKey, { type: 'reaction' });
  const packedSignal = new Uint8Array([
    ...b64uDecode(signal.iv),
    ...b64uDecode(signal.ct),
  ]);
  await assert.rejects(() => openAvatar(aKey, packedSignal), /DECRYPT_FAILED/);
});

test('safety number is symmetric, 12 groups of 5 digits, and key-bound', async () => {
  const me = { id: A_ID, encPub: alice.encPub, sigPub: alice.sigPub };
  const peer = { id: B_ID, encPub: bob.encPub, sigPub: bob.sigPub };
  const mine = await computeSafetyNumber(me, peer);
  const theirs = await computeSafetyNumber(peer, me);
  assert.equal(mine, theirs);
  assert.match(mine, /^(\d{5} ){11}\d{5}$/);
  assert.equal(mine.split(' ').length, 12);

  // Changing either side's identity key changes the number.
  const impostor = { id: B_ID, encPub: eve.encPub, sigPub: eve.sigPub };
  assert.notEqual(await computeSafetyNumber(me, impostor), mine);

  // Deterministic across calls.
  assert.equal(await computeSafetyNumber(me, peer), mine);
});
