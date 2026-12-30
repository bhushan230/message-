# Sotto

**Say it. Then let it vanish.**

Sotto is a private messenger for exactly two people — one couple, one room, one shared app. Every message, GIF, image, reaction and call signal is sealed on your device with end-to-end encryption. When your partner reads a message, the blue tick appears and the message dissolves everywhere three seconds later: on both screens, in the database and on disk.

It is a single, fully integrated codebase used by both partners. There is no separate “sender” and “receiver” build: either person can generate the one-time invite code, the other redeems it, and the couple is paired into one private room with a hard cap of two members.

- **Design:** dark obsidian UI, mint / iris / ember accents, editorial serif wordmark, installable PWA, responsive down to small phones.
- **Stack:** Vite + React + TypeScript on the client; Express + Socket.IO + built-in `node:sqlite` on the relay. No third-party services, no analytics, no external fonts or GIF CDNs.

---

## Features

| Area | What you get |
| --- | --- |
| **Private rooms** | Exactly two people. Pair with a one-time, single-use invite code that expires after 10 minutes. Both partners use the same app and the same URL. |
| **End-to-end encryption** | Per-message AES-256-GCM content keys, ECDH P-256 key agreement, ECDSA P-256 signatures, password-wrapped key bundles (PBKDF2-SHA-256, 600,000 iterations). The relay only stores ciphertext it cannot read. |
| **Ticks that mean something** | Single tick = sent to relay. Double tick = delivered to your partner’s online device. Blue double tick = read on a focused, visible chat. |
| **Vanish on read** | Reading starts a 3-second dissolve on both sides, then the relay deletes the row and every attachment file and broadcasts the purge. Plaintext exists only in each browser’s memory. |
| **Text, GIFs, images** | Local library of 51 animated reaction GIFs and encrypted image sharing. GIFs and images are encrypted on-device before upload. |
| **Reactions** | Emoji reactions on messages before they vanish; reactions travel over the encrypted pairing channel and are never stored by the relay. |
| **Audio, video & screen-share calls** | Peer-to-peer WebRTC calls with encrypted signaling. While you share your screen, your messages are shielded behind a privacy veil. Video calls keep the frame still — the backdrop does not drift and nothing shifts around. |
| **Screenshot deterrence** | Keyboard-shortcut interception, a critical privacy shield, clipboard wipe, and an encrypted alert to your partner. The chat DOM is removed while any shield is up. See [the honest limits](#screenshot-protection--honest-limits). |
| **Privacy veil** | Lose focus, switch tabs, or share your screen and the conversation is covered — and message rows are unmounted, not just hidden. Read receipts pause until you return. |
| **Security Center** | Verify your partner with a matching 30-digit safety number, lock the vault, or dissolve the room (erases everything for both people). |
| **Vault lock** | Keys live only in memory. Locking or reloading requires your password again to unwrap the key bundle. |

---

## Quick start

**Requirements:** Node.js 24 or newer (built and tested on Node 26.13.1 — the relay uses the built-in `node:sqlite` module and the tests rely on native TypeScript type stripping) and a modern browser with WebCrypto and WebRTC.

```bash
npm install

# Development: relay on :8787, Vite dev server on :5173 (proxies /api and /socket.io)
npm run dev

# Production-style: build the PWA, then serve everything from one port
npm run build
npm start          # http://localhost:8787
```

For production-like local testing on `localhost:8787`:

```bash
NODE_ENV=production PORT=8787 npm start
```

### How the two of you get connected

1. **Maya** opens Sotto and creates an identity (username + password). Her password derives two keys on her device: one proves her identity to the relay, the other wraps her private keys. The server never sees the password or the unwrapped keys.
2. Maya clicks **Generate invite code**. She gets a one-time code such as `K7PM-XQ4D`, valid for 10 minutes and usable once. It is the only code needed for the couple — she shares it with Theo.
3. **Theo** opens the same app, follows the invite link or types the code, and creates his own identity. Clicking **Join private room** pairs them into a single room of exactly two people.
4. Either partner can now send messages, GIFs and images, react, start audio/video calls, share their screen, and verify the safety number in the Security Center.

If you want a fresh start, open **Security → Dissolve room**. Both sides are unpaired immediately and every message, attachment and row is erased from the relay and disk.

---

## How vanishing works

| Step | Sender sees | Recipient sees | Relay holds |
| --- | --- | --- | --- |
| Sent | Clock while uploading, then single tick once the relay confirms | — | Encrypted envelope, `status = sent` |
| Delivered | Double tick | Message waits; blurred/veiled tabs do not decrypt-render rows | Encrypted envelope, `status = delivered` |
| Read | Blue double tick + 3-second dissolve strip | Bubble appears, 3-second dissolve strip | `vanish_at = read_time + 3000 ms` |
| Vanished | Row dissolves, local copy + object URLs dropped | Row dissolves, same | Row deleted, attachment blobs unlinked from disk, `message:vanished` broadcast |

Details worth knowing:

- **Read receipts are gated.** A receipt is only sent when Sotto has focus, the tab is visible, no screenshot shield is active and you are not in a call. Messages that arrive while you are veiled or shielded stay *delivered* with no countdown until you actually return.
- **The server enforces the burn.** It schedules a purge timer at `vanish_at`, deletes attachment files before the database row, and re-checks due messages every 2 seconds. Timers resume after a restart.
- **Client-side purge.** When `message:vanished` (or the local countdown) fires, the message is removed from React state, its object URL is revoked, any open lightbox closes, and a small “Message vanished after read” notice replaces it. There is no plaintext cache, no localStorage copy, no service-worker message cache.
- **Unread messages survive.** If Theo is offline, messages remain encrypted on the relay until he reads them, or until either partner dissolves the room.
- **Typing indicators, reactions and screenshot alerts are ephemeral control frames**, sealed with the pair key and never stored by the relay.

---

## Security & privacy model

### What the relay can see

Sotto is zero-knowledge with respect to message content. The relay necessarily sees **metadata**: usernames, IP addresses, connection timing, recipient online status, ciphertext sizes, and who is paired with whom. It cannot read message text, media, reactions, call signaling contents, or your private keys.

### Cryptography

Implemented in [`src/lib/crypto.ts`](src/lib/crypto.ts) with the browser Web Crypto API:

- **Password → keys:** PBKDF2-SHA-256 with two domain-separated salts, 600,000 iterations each. One output is the auth key sent to the relay (never the password); the other is a wrap key used only on-device.
- **Relay-side verification:** the auth key is hashed again with scrypt by the relay before storage. Session tokens are random 256-bit values stored only as SHA-256 hashes in an `HttpOnly`, `SameSite=Strict` cookie (with `Secure` when enabled).
- **Identity:** long-term ECDH P-256 encryption key pair + ECDSA P-256 signing key pair, generated in the browser. Private keys are stored at the relay only inside an AES-256-GCM bundle encrypted by the password-derived wrap key, bound with AAD `sotto/v1/key-bundle`.
- **Messages:** every message gets a fresh random 256-bit content key (CK). The content is encrypted with AES-256-GCM using a random 96-bit IV and AAD binding message id, room id, sender id and creation time. The CK is wrapped to both the sender (`selfWrap`) and the recipient (`peerWrap`) using keys derived from ephemeral ECDH P-256 + HKDF-SHA-256. The whole envelope is signed with the sender’s ECDSA key and verified against the public key fetched for that partner.
- **Attachments and GIFs:** encrypted client-side with AES-256-GCM using a fresh key and IV (AAD `sotto/v1/blob`). The relay stores opaque ciphertext; clients verify the expected 16-byte GCM tag overhead and decrypt with the key delivered inside the encrypted message payload.
- **Pair key (signaling / ephemeral controls):** static ECDH P-256 between the two identities → HKDF → AES-256-GCM. Used for encrypted SDP/ICE signaling, typing indicators, reactions and screenshot alerts. These frames are never persisted.
- **Safety number:** SHA-256 over both sorted identity fingerprints, rendered as 12 groups of 5 digits (60 digits). Compare it out-of-band to rule out a man-in-the-middle on first contact.
- **Calls:** WebRTC peer-to-peer media is transport-encrypted with DTLS-SRTP; SDP/ICE payloads are sealed with the pair key before reaching the relay. The relay only forwards sealed blobs. No TURN server is provided by default (STUN only) — configure `SOTTO_ICE_SERVERS` for strict NATs.

**Honest scope:** Sotto has not had a third-party security audit. It does not implement a double-ratchet / Signal-style protocol; identity keys are long-term, though every message uses a fresh content key and ephemeral ECDH. If an attacker obtains both your password and the encrypted key bundle from the relay while a message is still stored, they could unwrap the keys and decrypt that message (the 3-second post-read purge limits this window). The cryptographic primitives are standard Web Crypto APIs, but the protocol composition is this project’s own.

### Relay hardening

- Two-person room cap enforced server-side; one room per user; invites are single-use and expire after 10 minutes.
- CSRF defense: mutations require the `X-Sotto-Client: web` header, cookies are `SameSite=Strict`, and the API sends no CORS headers.
- Strict production CSP (`default-src 'self'`, no inline scripts, no `data:` fonts), `X-Content-Type-Options`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, `Cross-Origin-Opener-Policy`, `Permissions-Policy` (camera/mic/display-capture only for self; geolocation/payment/USB off), optional HSTS.
- Rate limits (in-memory, per IP): auth params 180 / 10 min, registration 20 / hour, login 30 / 10 min, pair accept 60 / 10 min; Socket.IO: ephemeral frames 80 / 10 s, RTC frames 240 / 10 s.
- Request body limits: JSON 128 kB, blobs 16 MB. Room caps: 500 messages, 120 attachment blobs; oldest messages are evicted with a vanish event when the message cap is reached. Orphaned uploads older than 1 hour are swept.
- Blob downloads are restricted to members of the room that owns the blob.
- Client image cap is 12 MB per image (browser-side), GIFs are fetched from the app’s own origin.

### Secrets, keys and `.gitignore`

No key material or operational secret belongs in git. The repository’s [`.gitignore`](.gitignore) excludes:

- `.env` and every `.env.*` file (except the committed `.env.example` with placeholder values)
- `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.crt`, `*.jks`, `secrets/`, `keys/`
- the local relay state: `data/`, `*.db`, `*.db-shm`, `*.db-wal`, `*.sqlite*`, `uploads/` — this is where the SQLite database, password-wrapped key bundles, hashed sessions and encrypted uploads live
- `node_modules/`, `dist/`, logs, test artifacts and editor noise

Additional practices:

- Client private keys are generated in the browser and only ever stored password-wrapped; the password itself is never stored or transmitted.
- The relay has no master encryption key because it never needs to decrypt anything.
- For any real deployment: serve over HTTPS, set `SOTTO_SECURE_COOKIE=1`, put a reverse proxy in front, set `SOTTO_TRUST_PROXY=1`, keep `SOTTO_DATA` on a private volume, and use real TURN credentials via environment variables (not committed).
- Copy `.env.example` to `.env` for local configuration. The relay loads `.env` if present; real environment variables take precedence. Never commit `.env`.

---

## Screenshot protection — honest limits

**A web page cannot guarantee that a screenshot is not taken.** Sotto is a browser app, so it cannot stop:

- OS-level screenshots or screen recordings (macOS `⌘⇧3/4/5` via the system daemon, Windows Snipping Tool or Xbox Game Bar, Android/iOS hardware button combos, third-party capture tools, hardware capture cards)
- taking a photo of the screen with another device
- remote-desktop or VM capture, rooted/jailbroken devices, or a modified client
- browser screenshot APIs, accessibility tools, or a compromised operating system

Sotto layers the strongest deterrence a web app reasonably can:

1. **Shortcut interception** while Sotto is focused: `PrintScreen`, `⌘⇧3/4/5`, and `Win+Shift+S`. Many of these shortcuts are reserved by the OS and may still trigger a capture before the page sees them; mobile OS screenshot gestures are not exposed to web pages at all.
2. **Critical privacy shield (2.2 s):** a full-screen alert overlay appears immediately; message rows and any open lightbox are removed from the DOM while the shield is up.
3. **Clipboard wipe (best effort)** and text-selection clearing when a capture shortcut is detected.
4. **Encrypted alert to your partner** naming who attempted the capture, delivered over the pair channel. Your partner sees a warning toast even if you are mid-conversation.
5. **Deferred read receipts:** while the shield is active, incoming messages are not marked read, so nothing burns during a capture attempt.
6. **Soft veil on blur, tab hide and screen sharing:** the conversation is removed from the DOM and covered; it returns only when you are back and (for screen sharing) sharing has stopped.
7. **Copy / context menu / selection restrictions** on message content outside inputs.

If you need a hardware-enforced guarantee, use a native wrapper with platform capture protection (Android `FLAG_SECURE`, iOS screen-capture detection, Electron `setContentProtection`, or protected media playback) — and understand that even those are mitigations, not absolute guarantees against cameras and compromised devices.

---

## Calls

- **Audio, video and screen share** over peer-to-peer WebRTC. Signaling rides the existing encrypted Socket.IO relay, sealed with the pair key.
- **Screen-share privacy:** while you share, your own chat is covered by a soft shield and rows are unmounted; a centred banner reminds you that messages are shielded, and the local preview switches to your shared screen. The other side keeps chatting normally.
- **Video calls stay still:** during a video call the decorative backdrop animations are disabled, the remote video is anchored full-frame, and the local preview/controls do not shift. (Screen-share preview size change is instant rather than animated.)
- **Incoming calls** ring with a full-screen overlay; audio-only and video calls both support mute, camera toggle, screen share and end call. Escape cancels a ringing outgoing call or declines an incoming one.
- **ICE:** defaults to Cloudflare and Google public STUN. There is no bundled TURN server, so calls across strict/symmetric NATs, mobile carrier NAT or restrictive corporate firewalls may fail to connect — set `SOTTO_ICE_SERVERS` to a JSON array of `RTCIceServer` objects including TURN over UDP and TCP (see `.env.example`). The client fetches `/api/rtc-config` before each call (retrying if the initial load failed) so a transient error never leaves a session stuck on STUN-only defaults. The caller creates the offer and the callee answers, avoiding offer collisions on mobile browsers.
- **Requirements:** WebRTC and getUserMedia need a secure context. `http://localhost` works for local testing; any other host needs HTTPS (and `wss://` for sockets, which Socket.IO negotiates automatically).

---

## Configuration

The relay reads the process environment and optionally a git-ignored `.env` file at the repository root.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8787` | Relay HTTP/WebSocket port. |
| `NODE_ENV` | — | Set to `production` to serve `dist/` with the strict CSP and immutable asset caching. |
| `SOTTO_DATA` | `<repo>/data` | Directory for `sotto.db` and encrypted uploads. Back it up, keep it private, exclude it from git. |
| `SOTTO_SECURE_COOKIE` | off | `1` adds the `Secure` cookie flag and HSTS header. Use when served over HTTPS. |
| `SOTTO_TRUST_PROXY` | off | `1` trusts one reverse-proxy hop (`trust proxy = 1`) for client IPs in rate limits. |
| `SOTTO_ICE_SERVERS` | Cloudflare + Google STUN | JSON array of `RTCIceServer` objects for STUN/TURN. |

---

## Project layout

```
server/index.js          Zero-knowledge relay: auth, pairing, encrypted messages, blobs,
                         Socket.IO relay, 3-second purge timers, CSP, rate limits
src/lib/crypto.ts        Web Crypto primitives and protocol (KDF, identity, envelopes, pair key)
src/lib/api.ts           fetch wrapper with CSRF header and typed errors
src/lib/format.ts        display names, avatar gradients, durations, clocks
src/hooks/useCall.ts     WebRTC call state machine, encrypted signaling, screen share, media controls
src/components/          AuthScreen, PairScreen, LockScreen, ChatShell, Sidebar, ChatHeader,
                         MessageBubble, Composer, CallOverlay, SecurityDrawer, BrandMark, toasts
src/styles/              tokens/base, auth, pairing, chat, composer, overlays, responsive
public/gifs/             51 locally hosted animated WebP GIFs + manifest
public/icons/            PWA icons
public/manifest.webmanifest, public/sw.js   Installable PWA shell (no message caching)
tests/crypto.test.mjs    12 crypto/protocol unit tests
tests/server.test.mjs    14 relay integration tests (spawns real server instances)
tests/e2e.mjs            10-phase two-browser end-to-end test (playwright-core + Chrome)
tests/fixtures/photo.jpg Fixture used by the E2E image tests
index.html, vite.config.ts, tsconfig.json, package.json
```

---

## Testing

```bash
# Unit + relay integration tests: 26 tests
npm test

# Full two-browser E2E: 10 phases (requires a built dist/ and Chrome/Chromium)
npm run build
npm run test:e2e
```

- `npm test` runs `tests/crypto.test.mjs` (encoding, KDF determinism and domain separation, identity creation and bundle sealing, wrong-password/tamper rejection, message envelopes for peer and sender, third-party rejection, signature/room binding, ephemeral key freshness, envelope tampering, media/attachment round-trips, pair-key symmetry, safety-number symmetry) and `tests/server.test.mjs` (production CSP and security headers, API hardening, registration/login/session lifecycle, fake vs real auth params, socket auth, invite and pairing rules, tick lifecycle with DB and blob purge, ephemeral and RTC relay isolation, blob limits and cross-room rejection, room caps and eviction, dissolve purge, rate limits, RTC config).
- `npm run test:e2e` launches two headless Chrome contexts with fake media devices against its own production relay on a free port, covering: pairing via one-time code; sent → delivered → read → 3-second vanish with DB verification; encrypted text, GIF and image round-trip with relay ciphertext checks; reactions; screenshot shield, clipboard wipe, partner alert, read gating; audio call, video call (still frame assertion) and screen share with shield; matching safety numbers; vault lock/wrong password/unlock/reload-locked; lightbox auto-close on vanish; room dissolve erasing all tables and uploads. It uses `CHROME_PATH` if set, otherwise common Chrome/Chromium locations. Failure screenshots are written to `tests/artifacts/`.

Latest verified run on this machine: `npm test` 26/26 passing; `npm run test:e2e` all 10 phases passing.

---

## Production notes

- **HTTPS is required** for camera/microphone/screen capture on any host other than localhost. Terminate TLS at a reverse proxy and forward both HTTP and WebSocket traffic to the relay. Set `SOTTO_SECURE_COOKIE=1`, `SOTTO_TRUST_PROXY=1`, and `NODE_ENV=production`.
- **Run one relay process per data directory.** Rate-limit buckets and Socket.IO rooms are in memory; SQLite is local. Do not cluster multiple processes against the same database without an external Socket.IO adapter and shared rate-limit store.
- **TURN:** provision a TURN service (e.g. coturn or a hosted TURN plan) and pass credentials through `SOTTO_ICE_SERVERS` in the environment (or the git-ignored `.env`) so calls connect reliably on mobile and restrictive networks. Serve at least one UDP endpoint and one TCP endpoint (`turn:host:3478`, `turn:host:3478?transport=tcp`, or `turns:host:443?transport=tcp`) to survive networks that block UDP.
- **Persistence and deletion:** `SOTTO_DATA` holds the database and encrypted uploads. Dissolving a room purges its rows and blobs; unread messages stay until read or dissolved. Backups should treat `SOTTO_DATA` as sensitive even though payloads are encrypted.
- **PWA:** the app is installable from the browser (manifest + icons + service worker). The service worker caches the app shell and local GIF assets only — never API responses or messages. It is registered in production builds only.
- **Bundle:** `npm run build` outputs `dist/` with a strict self-only CSP; fonts and images are emitted as files (`assetsInlineLimit: 0`) so no `data:` font sources are required.

---

## Known limitations

- **Screenshot blocking is deterrence, not a guarantee** — see the section above.
- **Metadata is visible to the relay** (usernames, IPs, timing, ciphertext sizes, pairing, online status).
- **No third-party audit**, no Signal-style ratchet, and identity keys are long-term per account.
- **No TURN by default**, so some networks cannot establish calls until you configure `SOTTO_ICE_SERVERS`.
- **One room per user, two members per room.** Unread messages persist on the relay until read or dissolved; there is no separate offline expiry timer.
- **Message and blob caps:** 500 messages and 120 media blobs per room (oldest evicted); 16 MB max blob; 12 MB max image chosen in the client.
- **In-memory rate limits** reset on relay restart.
- **E2E test is Chrome-only** (via `playwright-core`); the app itself targets modern evergreen browsers.

---

## License

No license file is included in this repository. All rights reserved by the author unless a license is added.
