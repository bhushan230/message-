/**
 * Sotto end-to-end test — two real browser contexts talking through a real
 * relay server.
 *
 * Covers: signup + invite pairing, sent/delivered/read ticks, the 3-second
 * vanish with server-side purge (DB rows + attachment files), encrypted text,
 * GIF and image messages, reactions, the screenshot shield (clipboard wipe +
 * partner alert + read-receipt gating while shielded), audio/video/screen-share
 * calls, safety-number equality, vault lock + reload, lightbox auto-close and
 * room dissolution.
 *
 * Run with:  npm run test:e2e
 * Requires:  npm run build (dist/), Chrome/Chromium and playwright-core.
 *            Set CHROME_PATH if Chrome is not in a standard location.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE = path.join(ROOT, 'tests', 'fixtures', 'photo.jpg');
const ARTIFACTS = path.join(ROOT, 'tests', 'artifacts');
const PASS_A = 'mint-vanish-42!sky';
const PASS_B = 'obsidian-ember-77!moon';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error('No Chrome/Chromium binary found. Set CHROME_PATH to your browser executable.');
}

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

async function startRelay() {
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sotto-e2e-'));
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: { ...process.env, NODE_ENV: 'production', PORT: String(port), SOTTO_DATA: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 15_000;
  let up = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`relay exited early:\n${log}`);
    try {
      const res = await fetch(`${url}/api/__probe__`);
      if (res.status === 404) { up = true; break; }
    } catch { /* not listening yet */ }
    await sleep(60);
  }
  if (!up) {
    child.kill('SIGKILL');
    throw new Error(`relay did not start:\n${log}`);
  }
  return {
    url,
    dataDir,
    uploadsDir: path.join(dataDir, 'uploads'),
    log: () => log,
    async stop() {
      if (child.exitCode === null) {
        const exited = new Promise((resolve) => child.once('exit', resolve));
        child.kill('SIGTERM');
        await Promise.race([exited, sleep(1500)]);
        if (child.exitCode === null) child.kill('SIGKILL');
      }
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
if (!fs.existsSync(path.join(ROOT, 'dist', 'index.html'))) {
  console.error('dist/index.html is missing. Run `npm run build` before `npm run test:e2e`.');
  process.exit(1);
}
if (!fs.existsSync(FIXTURE)) {
  console.error(`Missing test fixture: ${FIXTURE}`);
  process.exit(1);
}

const relay = await startRelay();
const db = new DatabaseSync(path.join(relay.dataDir, 'sotto.db'));
db.exec('PRAGMA busy_timeout = 3000');
const countRows = (sql) => db.prepare(sql).get().n;

function assertRoomClean(label) {
  assert.equal(countRows('SELECT COUNT(*) AS n FROM messages'), 0, `${label}: messages table must be empty`);
  assert.equal(countRows('SELECT COUNT(*) AS n FROM blobs'), 0, `${label}: blobs table must be empty`);
  assert.deepEqual(fs.readdirSync(relay.uploadsDir), [], `${label}: uploads directory must be empty`);
}

const pageErrors = [];
const consoleErrors = [];
const check = (name) => console.log(`  ✓ ${name}`);

let browser;
let ctxA;
let ctxB;
let pageA;
let pageB;

try {
  browser = await chromium.launch({
    executablePath: findChrome(),
    headless: true,
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
      '--auto-select-desktop-capture-source=Sotto',
      '--enable-usermedia-screen-capturing',
    ],
  });

  ctxA = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  ctxB = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  pageA = await ctxA.newPage();
  pageB = await ctxB.newPage();
  for (const [tag, page] of [['A', pageA], ['B', pageB]]) {
    page.on('pageerror', (err) => {
      pageErrors.push(`[${tag}] ${err.message}`);
      console.error(`[${tag}] pageerror:`, err.message);
    });
    page.on('console', (msg) => {
      if (msg.type() !== 'error') return;
      const text = msg.text();
      // Expected: /auth/me returns 401 before signing in.
      if (text.includes('401')) return;
      consoleErrors.push(`[${tag}] ${text.slice(0, 240)}`);
    });
    page.on('dialog', (dialog) => { void dialog.dismiss().catch(() => {}); });
  }

  // ---- DOM helpers --------------------------------------------------------
  const blur = (page) => page.evaluate(() => window.dispatchEvent(new Event('blur')));
  const focus = (page) => page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const noticeIds = (page) => page.locator('.vanish-notice').evaluateAll(
    (els) => els.map((el) => el.getAttribute('data-vanish-id')).filter(Boolean),
  );
  async function waitForNewNotices(page, before, expected, timeout = 10_000) {
    await page.waitForFunction(({ before: seen, expected: want }) => {
      const ids = [...document.querySelectorAll('.vanish-notice')]
        .map((el) => el.getAttribute('data-vanish-id'))
        .filter(Boolean);
      return ids.filter((id) => !seen.includes(id)).length >= want;
    }, { before, expected }, { timeout });
  }
  async function waitForRowsGone(page, timeout = 9000) {
    await page.waitForFunction(() => document.querySelectorAll('.msg-row').length === 0, null, { timeout });
  }
  async function dismissToasts(page) {
    for (let i = 0; i < 8; i++) {
      const btn = page.locator('.toast-close').first();
      if (!(await btn.count())) break;
      await btn.click({ timeout: 600 }).catch(() => {});
      await sleep(70);
    }
  }
  async function signup(page, username, password) {
    await page.getByRole('tab', { name: /Create identity/i }).click();
    await page.locator('input[name="username"]').fill(username);
    await page.locator('input[name="password"]').fill(password);
    await page.locator('input[name="confirm"]').fill(password);
    await page.getByRole('button', { name: /Create private identity/i }).click();
  }
  function waitForRemoteTrack(page, kind, timeout = 14_000) {
    return page.waitForFunction((trackKind) => {
      const video = document.querySelector('.call-remote-video');
      const stream = video && video.srcObject;
      return !!stream && stream.getTracks().some((t) => t.kind === trackKind && t.readyState === 'live');
    }, kind, { timeout });
  }

  // =========================================================================
  console.log('1. Signup, one-time invite, pairing');
  // =========================================================================
  await pageA.goto(relay.url, { waitUntil: 'domcontentloaded' });
  await signup(pageA, 'maya', PASS_A);
  await pageA.waitForSelector('.pair-page', { timeout: 30_000 });
  await pageA.getByRole('button', { name: /Generate invite code/i }).click();
  await pageA.waitForSelector('.invite-code .invite-char', { timeout: 8000 });
  const rawCode = (await pageA.locator('.invite-code').innerText()).replace(/[^A-Z2-9]/g, '');
  assert.equal(rawCode.length, 8, `expected an 8-character invite code, got "${rawCode}"`);
  const inviteCode = `${rawCode.slice(0, 4)}-${rawCode.slice(4)}`;

  await pageB.goto(`${relay.url}/?invite=${encodeURIComponent(inviteCode)}`, { waitUntil: 'domcontentloaded' });
  await signup(pageB, 'theo', PASS_B);
  await pageB.waitForSelector('.pair-page', { timeout: 30_000 });
  assert.equal(await pageB.locator('input[aria-label="Invite code"]').inputValue(), inviteCode);
  await pageB.getByRole('button', { name: /Join private room/i }).click();
  await pageB.waitForSelector('.chat-shell[data-loaded="true"]', { timeout: 20_000 });
  await pageA.waitForSelector('.chat-shell[data-loaded="true"]', { timeout: 20_000 });
  await sleep(900);
  assert.match(await pageA.locator('.chat-header').innerText(), /Theo/);
  assert.match(await pageB.locator('.chat-header').innerText(), /Maya/);
  check('two accounts paired through a one-time invite');
  await dismissToasts(pageA);
  await dismissToasts(pageB);

  const inputA = pageA.locator('.composer-input');
  const inputB = pageB.locator('.composer-input');

  // =========================================================================
  console.log('2. Ticks: sent → delivered → read → vanish everywhere after 3s');
  // =========================================================================
  await blur(pageB);
  await pageB.waitForSelector('[data-testid="privacy-veil"]', { timeout: 2500 });
  assert.equal(await pageB.locator('.msg-row').count(), 0, 'blurred recipient hides all bubbles behind the veil');
  const burn1A = await noticeIds(pageA);
  const burn1B = await noticeIds(pageB);

  await inputA.click();
  await inputA.fill('Delivered, not yet read. 👀');
  await inputA.press('Enter');
  await pageA.waitForSelector('.msg-row--me[data-status="delivered"] .tick[data-tick="double"]', { timeout: 6000 });
  // Still unread on the recipient side: stays delivered, no burn countdown yet.
  await pageA.waitForTimeout(800);
  assert.equal(await pageA.locator('.msg-row--me').first().getAttribute('data-status'), 'delivered');
  assert.equal(await pageA.locator('.msg-row--me .tick').first().getAttribute('data-tick'), 'double');
  assert.equal(db.prepare('SELECT status FROM messages').get()?.status, 'delivered');
  check('double tick once delivered while recipient is blurred');

  await focus(pageB);
  await pageB.waitForSelector('[data-testid="privacy-veil"]', { state: 'detached', timeout: 2500 });
  await pageB.waitForSelector('.msg-row--them', { timeout: 5000 });
  assert.match(await pageB.locator('.msg-row--them').innerText(), /Delivered, not yet read/);
  await pageA.waitForSelector('.msg-row--me .tick[data-tick="read"]', { timeout: 5000 });
  await pageB.waitForSelector('.msg-row--them.is-burning', { timeout: 2500 });
  assert.equal(await pageA.locator('.msg-row--me .tick').first().getAttribute('data-tick'), 'read');
  check('blue read tick on sender and burn countdown on both sides');

  await waitForNewNotices(pageA, burn1A, 1);
  await waitForNewNotices(pageB, burn1B, 1);
  await waitForRowsGone(pageA);
  await waitForRowsGone(pageB);
  assertRoomClean('after text burn');
  assert.equal(await pageB.locator('.vanish-notice').count() >= 1, true);
  check('message + row purged from both clients, DB and server state after 3s');

  // =========================================================================
  console.log('3. Rich messages: encrypted text, GIF and image');
  // =========================================================================
  await blur(pageB);
  await pageB.waitForSelector('[data-testid="privacy-veil"]', { timeout: 2500 });
  const burn2A = await noticeIds(pageA);
  const burn2B = await noticeIds(pageB);

  await inputA.fill('Sunset from the rooftop. 🌇');
  await inputA.press('Enter');
  await pageA.waitForSelector('.msg-row--me', { timeout: 5000 });
  await pageA.locator('[aria-label="Open reaction GIFs"]').click();
  await pageA.waitForSelector('.gif-picker', { timeout: 4000 });
  const gifCount = await pageA.locator('.gif-tile').count();
  assert.ok(gifCount >= 45, `expected the local GIF library, found ${gifCount} tiles`);
  await pageA.locator('.gif-tile[aria-label="Send GIF: Cheers to good times"]').click();
  await pageA.waitForSelector('.msg-row--me .bubble--gif img.is-loaded', { timeout: 10_000 });
  await pageA.locator('input[type=file]').setInputFiles(FIXTURE);
  await pageA.waitForSelector('.msg-row--me .bubble--image img.is-loaded', { timeout: 12_000 });
  await pageA.waitForFunction(() => {
    const rows = [...document.querySelectorAll('.msg-row--me')];
    return rows.length === 3 && rows.every((r) => r.dataset.status === 'delivered');
  }, null, { timeout: 8000 });
  // Three messages are sitting on the relay: text, GIF and image. Both media payloads
  // (the GIF and the photo) are uploaded as encrypted blobs.
  assert.equal(countRows('SELECT COUNT(*) AS n FROM messages'), 3);
  assert.equal(countRows('SELECT COUNT(*) AS n FROM blobs'), 2);
  const storedFiles = fs.readdirSync(relay.uploadsDir);
  assert.equal(storedFiles.length, 2);
  // The plaintext media never reaches the server: every stored blob is ciphertext.
  const originalBytes = fs.readFileSync(FIXTURE);
  const storedBlobs = storedFiles.map((f) => fs.readFileSync(path.join(relay.uploadsDir, f)));
  for (const blob of storedBlobs) {
    assert.equal(blob.includes(Buffer.from('JFIF')), false, 'JPEG marker is not present in any ciphertext');
    assert.equal(blob.includes(Buffer.from('WEBP')), false, 'WebP marker is not present in any ciphertext');
  }
  const photoBlob = storedBlobs.find((b) => b.length === originalBytes.length + 16);
  assert.ok(photoBlob, 'photo blob stored with exactly the 16-byte GCM tag overhead');
  assert.notDeepEqual(photoBlob, originalBytes);
  const sentText = db.prepare('SELECT envelope FROM messages ORDER BY created_at ASC').all().map((r) => r.envelope).join('\n');
  assert.equal(sentText.includes('rooftop'), false, 'message text is not stored in plaintext');
  check('3 encrypted rows + 2 encrypted media blobs stored on relay; no plaintext leaked');

  await focus(pageB);
  await pageB.waitForSelector('.msg-row--them', { timeout: 5000 });
  await pageB.waitForSelector('.msg-row--them .bubble--gif img.is-loaded', { timeout: 6000 });
  await pageB.waitForSelector('.msg-row--them .bubble--image img.is-loaded', { timeout: 6000 });
  assert.equal(await pageB.locator('.msg-row--them').count(), 3);
  assert.match(await pageB.locator('.chat-stream').innerText(), /Sunset from the rooftop\./);
  const imgState = await pageB.locator('.msg-row--them .bubble--image img').evaluate(
    (el) => [el.naturalWidth, el.naturalHeight, el.complete],
  );
  assert.ok(imgState[0] > 0 && imgState[1] > 0 && imgState[2], `image decrypted & decoded: ${JSON.stringify(imgState)}`);
  const gifState = await pageB.locator('.msg-row--them .bubble--gif img').evaluate(
    (el) => [el.naturalWidth, el.naturalHeight, el.complete],
  );
  assert.ok(gifState[0] > 0 && gifState[2], `GIF decrypted & decoded: ${JSON.stringify(gifState)}`);
  check('recipient decrypted text, animated GIF and full-size image');

  await waitForNewNotices(pageA, burn2A, 3);
  await waitForNewNotices(pageB, burn2B, 3);
  await waitForRowsGone(pageA);
  await waitForRowsGone(pageB);
  assertRoomClean('after rich-media burn');
  check('all three rich messages and their attachment purged after 3s');

  // =========================================================================
  console.log('4. Reactions');
  // =========================================================================
  await blur(pageA);
  await pageA.waitForSelector('[data-testid="privacy-veil"]', { timeout: 2500 });
  const burn3A = await noticeIds(pageA);
  const burn3B = await noticeIds(pageB);

  await inputB.click();
  await inputB.fill('Best noodles in the city. 🍜');
  await inputB.press('Enter');
  await pageB.waitForSelector('.msg-row--me[data-status="delivered"]', { timeout: 5000 });
  await pageA.waitForTimeout(350);
  assert.equal(await pageA.locator('.msg-row').count(), 0, 'incoming message stays unrendered while blurred');

  await focus(pageA);
  await pageA.waitForSelector('.msg-row--them', { timeout: 5000 });
  await pageA.locator('.msg-row--them .msg-tool-btn').click();
  await pageA.waitForSelector('.reaction-picker', { timeout: 3000 });
  await pageA.locator('.reaction-picker [aria-label="React with 🔥"]').click();
  await pageB.waitForSelector('.reaction-pill', { timeout: 4500 });
  assert.match(await pageB.locator('.reaction-pill').first().innerText(), /🔥/);
  check('encrypted reaction delivered to the sender as a pill on the bubble');

  await waitForNewNotices(pageA, burn3A, 1);
  await waitForNewNotices(pageB, burn3B, 1);
  await waitForRowsGone(pageA);
  await waitForRowsGone(pageB);
  assertRoomClean('after reaction burn');
  check('reacted message vanished on schedule');

  // =========================================================================
  console.log('5. Screenshot shield, clipboard wipe, partner alert, read gating');
  // =========================================================================
  await dismissToasts(pageA);
  await dismissToasts(pageB);
  await pageA.evaluate(() => navigator.clipboard.writeText('sensitive clipboard text'));
  assert.equal(await pageA.evaluate(() => navigator.clipboard.readText()), 'sensitive clipboard text');

  await pageA.keyboard.press('PrintScreen');
  await pageA.waitForSelector('[data-testid="screenshot-shield"]', { timeout: 2000 });
  let clipboardText = 'sensitive clipboard text';
  for (let attempt = 0; attempt < 20 && clipboardText !== ''; attempt++) {
    clipboardText = await pageA.evaluate(() => navigator.clipboard.readText());
    if (clipboardText !== '') await pageA.waitForTimeout(50);
  }
  assert.equal(clipboardText, '', 'clipboard wiped on screenshot attempt');
  const alertToast = await pageB.waitForSelector('.toast--warning', { timeout: 4000 });
  const alertText = (await alertToast.innerText()).replace(/\s+/g, ' ');
  assert.match(alertText, /screenshot/i);
  assert.match(alertText, /Maya/);
  check('critical shield engaged, clipboard wiped, partner warned with Maya’s name');

  // While A is shielded, B sends a message: A must NOT send a read receipt.
  await inputB.click();
  await inputB.fill('Hold the line while the shield is up.');
  await inputB.press('Enter');
  await pageB.waitForSelector('.msg-row--me[data-status="delivered"] .tick[data-tick="double"]', { timeout: 4000 });
  assert.equal(await pageA.locator('[data-testid="screenshot-shield"]').count(), 1, 'shield still up during gating check');
  await pageB.waitForTimeout(650);
  assert.equal(await pageB.locator('.msg-row--me .tick').first().getAttribute('data-tick'), 'double', 'no read receipt while shielded');
  const shieldedRow = db.prepare('SELECT status, read_at, vanish_at FROM messages ORDER BY created_at DESC LIMIT 1').get();
  assert.equal(shieldedRow.status, 'delivered');
  assert.equal(shieldedRow.read_at, null);
  assert.equal(shieldedRow.vanish_at, null);
  check('no read receipt is sent while the privacy shield is active');

  await pageA.waitForSelector('[data-testid="screenshot-shield"]', { state: 'detached', timeout: 5000 });
  await pageB.waitForSelector('.msg-row--me .tick[data-tick="read"]', { timeout: 5000 });
  await waitForRowsGone(pageA, 8000);
  await waitForRowsGone(pageB, 8000);
  assertRoomClean('after shielded read burn');
  check('shield released → deferred read tick arrives → message burns');

  // =========================================================================
  console.log('6. Calls: audio, video, screen share');
  // =========================================================================
  await dismissToasts(pageA);
  await dismissToasts(pageB);

  // Audio call
  await pageA.locator('[data-testid="call-audio"]').click();
  await pageA.waitForSelector('.call-overlay--outgoing', { timeout: 8000 });
  await pageB.waitForSelector('.call-overlay--incoming', { timeout: 8000 });
  await pageB.locator('[aria-label="Accept call"]').click();
  await pageA.waitForSelector('.call-overlay--active', { timeout: 15_000 });
  await pageB.waitForSelector('.call-overlay--active', { timeout: 15_000 });
  await waitForRemoteTrack(pageA, 'audio');
  await waitForRemoteTrack(pageB, 'audio');
  assert.equal(await pageA.locator('.call-sharing-banner').count(), 0);
  check('audio call connected with live remote audio on both sides');
  await pageA.locator('[aria-label="End call"]').click();
  await pageA.waitForSelector('.call-overlay', { state: 'detached', timeout: 6000 });
  await pageB.waitForSelector('.call-overlay', { state: 'detached', timeout: 6000 });
  await sleep(300);
  await dismissToasts(pageA);
  await dismissToasts(pageB);

  // Video call + screen share
  await pageA.locator('[data-testid="call-video"]').click();
  await pageA.waitForSelector('.call-overlay--outgoing', { timeout: 8000 });
  await pageB.waitForSelector('.call-overlay--incoming', { timeout: 8000 });
  await pageB.locator('[aria-label="Accept call"]').click();
  await pageA.waitForSelector('.call-overlay--active', { timeout: 15_000 });
  await pageB.waitForSelector('.call-overlay--active', { timeout: 15_000 });
  await waitForRemoteTrack(pageA, 'video');
  await waitForRemoteTrack(pageB, 'video');
  await waitForRemoteTrack(pageA, 'audio');
  const videoStill = await pageA.evaluate(() => {
    const overlay = document.querySelector('.call-overlay');
    const blob = document.querySelector('.call-blob--one');
    return {
      videoClass: overlay?.classList.contains('call-overlay--video') ?? false,
      blobAnimation: blob ? getComputedStyle(blob).animationName : '',
    };
  });
  assert.equal(videoStill.videoClass, true, 'video call overlay is flagged as video');
  assert.equal(videoStill.blobAnimation, 'none', 'video call backdrop stays still (no drifting animation)');
  check('video call connected with live remote video + audio; screen stays still');

  await pageA.locator('[aria-label="Share screen"]').click();
  await pageA.waitForSelector('.call-sharing-banner', { timeout: 8000 });
  const bannerText = (await pageA.locator('.call-sharing-banner').innerText()).replace(/\s+/g, ' ').trim();
  assert.match(bannerText, /messages are shielded/i);
  const box = await pageA.locator('.call-sharing-banner').boundingBox();
  const vp = pageA.viewportSize();
  assert.ok(
    box && box.x >= 0 && box.x + box.width <= vp.width && Math.abs(box.x + box.width / 2 - vp.width / 2) < 2,
    `sharing banner centred and inside viewport: ${JSON.stringify(box)}`,
  );
  // Chat is shielded while sharing.
  assert.equal(await pageA.locator('[data-testid="privacy-veil"]').count(), 1, 'soft shield mounted while sharing');
  assert.match((await pageA.locator('[data-testid="privacy-veil"]').innerText()).replace(/\s+/g, ' '), /Screen sharing is on/i);
  assert.equal((await pageA.locator('.call-pip-label').innerText()).trim(), 'Your screen');
  await waitForRemoteTrack(pageB, 'video');
  assert.equal(await pageB.locator('.call-sharing-banner').count(), 0, 'only the sharer sees the sharing banner');
  check('screen share live, sharing banner shown, chat shielded under soft shield');

  await pageA.locator('[aria-label="Stop sharing screen"]').click();
  await pageA.waitForSelector('.call-sharing-banner', { state: 'detached', timeout: 6000 });
  await pageA.waitForSelector('[data-testid="privacy-veil"]', { state: 'detached', timeout: 3000 });
  await pageA.locator('[aria-label="End call"]').click();
  await pageA.waitForSelector('.call-overlay', { state: 'detached', timeout: 6000 });
  await pageB.waitForSelector('.call-overlay', { state: 'detached', timeout: 6000 });
  await sleep(300);
  await dismissToasts(pageA);
  await dismissToasts(pageB);
  check('stopping share lifts the shield; call ended cleanly');

  // =========================================================================
  console.log('7. Security Center + matching safety numbers');
  // =========================================================================
  await pageA.locator('[data-testid="open-security"]').click();
  await pageB.locator('[data-testid="open-security"]').click();
  await pageA.waitForSelector('[data-testid="security-drawer"]', { timeout: 3000 });
  await pageB.waitForSelector('[data-testid="security-drawer"]', { timeout: 3000 });
  const groupsSel = '[data-testid="safety-number"] .safety-group code';
  await pageA.waitForFunction((sel) => {
    const els = [...document.querySelectorAll(sel)];
    return els.length === 12 && els.every((el) => /^\d{5}$/.test(el.textContent.trim()));
  }, groupsSel, { timeout: 5000 });
  await pageB.waitForFunction((sel) => {
    const els = [...document.querySelectorAll(sel)];
    return els.length === 12 && els.every((el) => /^\d{5}$/.test(el.textContent.trim()));
  }, groupsSel, { timeout: 5000 });
  const numA = (await pageA.locator(groupsSel).allInnerTexts()).map((s) => s.trim());
  const numB = (await pageB.locator(groupsSel).allInnerTexts()).map((s) => s.trim());
  assert.equal(numA.length, 12);
  assert.ok(numA.every((g) => /^\d{5}$/.test(g)));
  assert.deepEqual(numA, numB, 'both devices derive the same safety number');
  check(`safety numbers match on both devices (${numA.slice(0, 3).join(' ')} …)`);
  await pageA.locator('[data-testid="close-security"]').click();
  await pageB.locator('[data-testid="close-security"]').click();
  await pageA.waitForSelector('[data-testid="security-drawer"]', { state: 'detached', timeout: 3000 });
  await pageB.waitForSelector('[data-testid="security-drawer"]', { state: 'detached', timeout: 3000 });

  // =========================================================================
  console.log('8. Lock vault, wrong password, unlock, reload stays locked');
  // =========================================================================
  await pageA.locator('[data-testid="lock-vault"]').click();
  await pageA.waitForSelector('.lock-page', { timeout: 3000 });
  assert.equal(await pageA.locator('.chat-shell').count(), 0, 'chat unmounted while locked');
  await pageA.locator('input[aria-label="Password"]').fill('definitely-not-the-password');
  await pageA.getByRole('button', { name: /Unlock Sotto/i }).click();
  await pageA.waitForSelector('.form-error', { timeout: 5000 });
  assert.match(await pageA.locator('.form-error').innerText(), /Incorrect password/i);
  assert.equal(await pageA.locator('.lock-page').count(), 1);
  assert.equal(await pageB.locator('.chat-shell[data-loaded="true"]').count(), 1, 'partner unaffected');

  await pageA.locator('input[aria-label="Password"]').fill(PASS_A);
  await pageA.getByRole('button', { name: /Unlock Sotto/i }).click();
  await pageA.waitForSelector('.chat-shell[data-loaded="true"]', { timeout: 20_000 });
  check('wrong password rejected; correct password unlocks locally');

  await pageA.reload({ waitUntil: 'domcontentloaded' });
  await pageA.waitForSelector('.lock-page', { timeout: 10_000 });
  assert.equal(await pageA.locator('.chat-shell').count(), 0, 'reload locks because keys live only in memory');
  await pageA.locator('input[aria-label="Password"]').fill(PASS_A);
  await pageA.getByRole('button', { name: /Unlock Sotto/i }).click();
  await pageA.waitForSelector('.chat-shell[data-loaded="true"]', { timeout: 20_000 });
  await pageA.waitForTimeout(500);
  assert.equal(await pageB.locator('.chat-shell[data-loaded="true"]').count(), 1);
  await dismissToasts(pageA);
  await dismissToasts(pageB);
  check('reload requires re-unlocking with the password; chat restored afterwards');

  // =========================================================================
  console.log('9. Image lightbox auto-closes when the message vanishes');
  // =========================================================================
  await blur(pageB);
  await pageB.waitForSelector('[data-testid="privacy-veil"]', { timeout: 2500 });
  const burn4A = await noticeIds(pageA);
  const burn4B = await noticeIds(pageB);

  await pageA.locator('input[type=file]').setInputFiles(FIXTURE);
  await pageA.waitForSelector('.msg-row--me .bubble--image img.is-loaded', { timeout: 12_000 });
  await focus(pageB);
  await pageB.waitForSelector('.msg-row--them .bubble--image img.is-loaded', { timeout: 6000 });
  await pageB.locator('.msg-row--them .bubble--image img').click();
  await pageB.waitForSelector('[data-testid="lightbox"]', { timeout: 2500 });
  await pageB.waitForSelector('[data-testid="lightbox"]', { state: 'detached', timeout: 7000 });
  await waitForNewNotices(pageA, burn4A, 1);
  await waitForNewNotices(pageB, burn4B, 1);
  await waitForRowsGone(pageA);
  await waitForRowsGone(pageB);
  assertRoomClean('after lightbox burn');
  check('lightbox closed automatically and the image was purged everywhere');

  // =========================================================================
  console.log('10. Dissolving the room unpairs both sides and erases everything');
  // =========================================================================
  await dismissToasts(pageA);
  await dismissToasts(pageB);
  await pageB.locator('[data-testid="open-security"]').click();
  await pageB.waitForSelector('[data-testid="security-drawer"]', { timeout: 3000 });
  await pageB.locator('.drawer-body').evaluate((el) => { el.scrollTop = el.scrollHeight; });
  const dissolveBtn = pageB.locator('[data-testid="dissolve-room"]');
  await dissolveBtn.scrollIntoViewIfNeeded();
  await dissolveBtn.click();
  await pageB.waitForFunction(
    () => (document.querySelector('[data-testid="dissolve-room"]')?.textContent || '').includes('Tap again'),
    null,
    { timeout: 2000 },
  );
  await dissolveBtn.click();

  await pageA.waitForSelector('.pair-page', { timeout: 10_000 });
  await pageB.waitForSelector('.pair-page', { timeout: 10_000 });
  assert.equal(await pageA.locator('.chat-shell').count(), 0);
  assert.equal(await pageB.locator('.chat-shell').count(), 0);
  await sleep(250);
  assert.match((await pageA.locator('.toast-host').innerText()).replace(/\s+/g, ' '), /dissolved/i);
  assert.match((await pageB.locator('.toast-host').innerText()).replace(/\s+/g, ' '), /Room dissolved/i);
  assert.equal(countRows('SELECT COUNT(*) AS n FROM rooms'), 0);
  assert.equal(countRows('SELECT COUNT(*) AS n FROM room_members'), 0);
  assert.equal(countRows('SELECT COUNT(*) AS n FROM messages'), 0);
  assert.equal(countRows('SELECT COUNT(*) AS n FROM blobs'), 0);
  assert.deepEqual(fs.readdirSync(relay.uploadsDir), []);
  check('room dissolved on both sides; DB tables empty and uploads wiped');

  assert.deepEqual(pageErrors, [], `uncaught page errors: ${pageErrors.join(' | ')}`);
  console.log(`\n✔ Sotto E2E passed${consoleErrors.length ? ` (console errors ignored: ${consoleErrors.length})` : ''}`);
} catch (err) {
  console.error('\n✖ Sotto E2E failed:', err && err.stack ? err.stack : err);
  try {
    fs.mkdirSync(ARTIFACTS, { recursive: true });
    if (pageA) await pageA.screenshot({ path: path.join(ARTIFACTS, 'failure-A.png'), fullPage: false }).catch(() => {});
    if (pageB) await pageB.screenshot({ path: path.join(ARTIFACTS, 'failure-B.png'), fullPage: false }).catch(() => {});
    console.error(`Screenshots saved to ${ARTIFACTS}`);
  } catch { /* ignore */ }
  const tail = relay.log().slice(-1500);
  if (tail.trim()) console.error(`\n--- relay log (tail) ---\n${tail}`);
  process.exitCode = 1;
} finally {
  try { db.close(); } catch { /* ignore */ }
  if (browser) await browser.close().catch(() => {});
  await relay.stop().catch(() => {});
}
