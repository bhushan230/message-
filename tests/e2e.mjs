/**
 * Sotto end-to-end test — two real browser contexts talking through a real
 * relay server.
 *
 * Covers: signup + invite pairing, sent/delivered/read ticks, the 10-second
 * vanish with server-side purge (DB rows + attachment files), encrypted text,
 * GIF and image messages, expanded + custom reactions, the screenshot shield
 * (clipboard wipe + partner alert + read-receipt gating while shielded),
 * print/save/selection hardening, audio/video calls with screen sharing locked
 * off and Meet/WhatsApp layouts, safety-number equality, encrypted profile
 * photos (upload, decrypt, remove, persistence, purge), vault lock + reload,
 * lightbox auto-close and room dissolution.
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
  async function waitForNewNotices(page, before, expected, timeout = 16_000) {
    await page.waitForFunction(({ before: seen, expected: want }) => {
      const ids = [...document.querySelectorAll('.vanish-notice')]
        .map((el) => el.getAttribute('data-vanish-id'))
        .filter(Boolean);
      return ids.filter((id) => !seen.includes(id)).length >= want;
    }, { before, expected }, { timeout });
  }
  async function waitForRowsGone(page, timeout = 16_000) {
    await page.waitForFunction(() => document.querySelectorAll('.msg-row').length === 0, null, { timeout });
  }
  async function waitForAvatarImg(page, selector, timeout = 8000) {
    await page.waitForFunction((sel) => {
      const img = document.querySelector(sel);
      return !!(img && img.complete && img.naturalWidth > 0);
    }, selector, { timeout });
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
  async function waitForVideoPlaying(page, timeout = 10_000) {
    await page.waitForFunction(() => {
      const video = document.querySelector('.call-remote-video');
      return !!video && !!video.srcObject && !video.paused && !video.ended
        && video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0 && video.currentTime > 0;
    }, null, { timeout });
    const before = await page.evaluate(() => document.querySelector('.call-remote-video')?.currentTime || 0);
    await sleep(650);
    const after = await page.evaluate(() => document.querySelector('.call-remote-video')?.currentTime || 0);
    assert.ok(after > before + 0.15, `remote video must be advancing, not frozen: ${before.toFixed(2)} → ${after.toFixed(2)}`);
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
  console.log('2. Ticks: sent → delivered → read → vanish everywhere after 10s');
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
  check('message + row purged from both clients, DB and server state after 10s');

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
  check('all three rich messages and their attachment purged after 10s');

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
  const reactionCount = await pageA.locator('.reaction-grid button').count();
  assert.ok(reactionCount >= 40, `expected an expanded reaction set, found ${reactionCount}`);
  check(`reaction picker exposes ${reactionCount} preset reactions + custom emoji input`);
  await pageA.locator('.reaction-picker [aria-label="React with 🔥"]').click();
  await pageB.waitForSelector('.reaction-pill', { timeout: 4500 });
  assert.match(await pageB.locator('.reaction-pill').first().innerText(), /🔥/);
  check('encrypted reaction delivered to the sender as a pill on the bubble');

  // Custom emoji beyond the presets
  await pageA.locator('.msg-row--them .msg-tool-btn').click();
  await pageA.waitForSelector('.reaction-picker', { timeout: 3000 });
  await pageA.locator('.reaction-picker input[aria-label="React with any emoji"]').fill('🦄');
  assert.equal(await pageA.locator('.reaction-custom button[type="submit"]').isEnabled(), true);
  await pageA.locator('.reaction-custom button[type="submit"]').click();
  await pageB.waitForFunction(() => {
    const pill = document.querySelector('.reaction-pill');
    return !!pill && (pill.textContent || '').includes('🦄');
  }, null, { timeout: 4500 });
  check('custom emoji reaction delivered over the encrypted pair channel');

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
  await waitForRowsGone(pageA, 16_000);
  await waitForRowsGone(pageB, 16_000);
  assertRoomClean('after shielded read burn');
  check('shield released → deferred read tick arrives → message burns');

  // Print / save / selection hardening
  await dismissToasts(pageA);
  await pageA.keyboard.press('Control+p');
  await pageA.waitForFunction(() => {
    const host = document.querySelector('.toast-host');
    return !!host && /Printing is disabled/i.test(host.textContent || '');
  }, null, { timeout: 2500 });
  await pageA.emulateMedia({ media: 'print' });
  const printState = await pageA.evaluate(() => {
    const root = document.getElementById('root');
    return {
      rootDisplay: root ? getComputedStyle(root).display : 'missing',
      shellSelect: getComputedStyle(document.querySelector('.chat-shell')).userSelect,
      selectionPrevented: (() => {
        const target = document.querySelector('.chat-shell');
        const ev = new Event('selectstart', { bubbles: true, cancelable: true });
        target.dispatchEvent(ev);
        return ev.defaultPrevented;
      })(),
    };
  });
  assert.equal(printState.rootDisplay, 'none', 'app root hidden in print media');
  assert.equal(printState.shellSelect, 'none', 'chat text selection disabled');
  assert.equal(printState.selectionPrevented, true, 'selectstart blocked inside the chat shell');
  await pageA.emulateMedia({ media: 'screen' });
  // Chromium may fire `beforeprint` during print emulation, which raises the shield.
  await pageA.waitForSelector('[data-testid="screenshot-shield"]', { state: 'detached', timeout: 6000 });
  await dismissToasts(pageA);
  await dismissToasts(pageB);
  check('Ctrl+P blocked with toast; print media hides the app; selection is disabled');

  // =========================================================================
  console.log('6. Calls: audio, video, Meet/WhatsApp layouts, screen sharing disabled');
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
  assert.equal(await pageA.locator('[aria-label="Share screen"], [aria-label="Stop sharing screen"]').count(), 0, 'no screen-share control in call UI');
  assert.equal(await pageA.locator('.call-sharing-banner').count(), 0);
  check('audio call connected with live remote audio on both sides');
  await pageA.locator('[aria-label="End call"]').click();
  await pageA.waitForSelector('.call-overlay', { state: 'detached', timeout: 6000 });
  await pageB.waitForSelector('.call-overlay', { state: 'detached', timeout: 6000 });
  await sleep(300);
  await dismissToasts(pageA);
  await dismissToasts(pageB);

  // Video call
  await pageA.locator('[data-testid="call-video"]').click();
  await pageA.waitForSelector('.call-overlay--outgoing', { timeout: 8000 });
  await pageB.waitForSelector('.call-overlay--incoming', { timeout: 8000 });
  await pageB.locator('[aria-label="Accept call"]').click();
  await pageA.waitForSelector('.call-overlay--active', { timeout: 15_000 });
  await pageB.waitForSelector('.call-overlay--active', { timeout: 15_000 });
  await waitForRemoteTrack(pageA, 'video');
  await waitForRemoteTrack(pageB, 'video');
  await waitForRemoteTrack(pageA, 'audio');
  await pageA.waitForSelector('.call-remote-stage.is-visible', { timeout: 8000 });
  await pageB.waitForSelector('.call-remote-stage.is-visible', { timeout: 8000 });
  await waitForVideoPlaying(pageA);
  await waitForVideoPlaying(pageB);
  const videoPlayback = await pageA.evaluate(() => {
    const overlay = document.querySelector('.call-overlay');
    const video = document.querySelector('.call-remote-video');
    const v = video;
    return {
      zoomVar: overlay ? getComputedStyle(overlay).getPropertyValue('--call-zoom').trim() : '',
      zoomScale: video ? new DOMMatrixReadOnly(getComputedStyle(video).transform).a : 0,
      srcObjectStable: v ? v.srcObject instanceof MediaStream : false,
    };
  });
  assert.equal(videoPlayback.zoomVar, '1.12', 'remote video starts with a slightly closer crop');
  assert.ok(videoPlayback.zoomScale >= 1.1, `remote video is digitally zoomed closer: ${videoPlayback.zoomScale}`);
  assert.equal(videoPlayback.srcObjectStable, true, 'remote video keeps one stable MediaStream');
  check('remote video plays and advances on both devices (not frozen), default framing is slightly closer');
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
  const displayCapture = await pageA.evaluate(() =>
    navigator.mediaDevices.getDisplayMedia({ video: true }).then(
      () => 'allowed',
      (err) => err?.name || String(err),
    ),
  );
  assert.equal(displayCapture, 'NotAllowedError', 'getDisplayMedia rejects screen capture');
  assert.equal(await pageA.locator('[aria-label="Share screen"], [aria-label="Stop sharing screen"]').count(), 0, 'share controls are absent');
  assert.equal(await pageA.locator('.call-sharing-banner').count(), 0, 'no sharing banner exists');
  check('video call connected with live remote video + audio; screen stays still; screen sharing locked off');

  const camera = await pageA.evaluate(() => {
    const track = document.querySelector('.call-local-video')?.srcObject?.getVideoTracks?.()[0];
    if (!track) return null;
    const settings = track.getSettings();
    return {
      contentHint: track.contentHint,
      width: settings.width || 0,
      height: settings.height || 0,
      frameRate: settings.frameRate || 0,
    };
  });
  assert.ok(camera && camera.width >= 1280 && camera.height >= 720, `camera captures at least 720p: ${JSON.stringify(camera)}`);
  assert.equal(camera.contentHint, 'motion', 'camera track uses motion content hint');
  check(`camera captures high resolution (${camera.width}×${camera.height} @ ${Math.round(camera.frameRate)}fps)`);

  // Desktop layout (Google Meet style): framed remote video, bottom-right self PiP,
  // centred pill with circular icon buttons and labels.
  const boxScript = `
    const box = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom, radius: cs.borderRadius, display: cs.display };
    };
  `;
  const desktop = await pageA.evaluate(`(() => {
    ${boxScript}
    const label = document.querySelector('.call-ctrl-label');
    const mobileTitle = document.querySelector('.call-mobile-title');
    return {
      vw: window.innerWidth,
      vh: window.innerHeight,
      overlay: getComputedStyle(document.querySelector('.call-overlay')).display,
      remote: box('.call-remote-stage.is-visible'),
      pip: box('.call-pip'),
      controls: box('.call-controls'),
      icon: box('.call-ctrl-icon'),
      labelDisplay: label ? getComputedStyle(label).display : 'missing',
      mobileTitleDisplay: mobileTitle ? getComputedStyle(mobileTitle).display : 'missing',
    };
  })()`);
  assert.equal(desktop.overlay, 'flex', 'call overlay is a flex column');
  assert.ok(desktop.remote && desktop.remote.w > desktop.vw * 0.8 && desktop.remote.h > desktop.vh * 0.8, `remote video framed large: ${JSON.stringify(desktop.remote)}`);
  assert.ok(desktop.remote.x >= 8 && desktop.remote.y >= 8 && desktop.remote.right <= desktop.vw - 8 && desktop.remote.bottom <= desktop.vh - 8, `remote frame inset from edges: ${JSON.stringify(desktop.remote)}`);
  assert.ok(parseFloat(desktop.remote.radius) >= 16, `remote frame has rounded corners: ${desktop.remote.radius}`);
  assert.ok(desktop.pip && desktop.pip.x > desktop.vw / 2 && desktop.pip.y > desktop.vh / 2, `self preview sits bottom-right: ${JSON.stringify(desktop.pip)}`);
  assert.ok(desktop.controls && Math.abs(desktop.controls.x + desktop.controls.w / 2 - desktop.vw / 2) < 2, `controls centred: ${JSON.stringify(desktop.controls)}`);
  assert.ok(desktop.controls.bottom <= desktop.vh && desktop.controls.y > desktop.vh / 2, 'controls pill anchored to the bottom');
  assert.equal(desktop.icon.w, desktop.icon.h, 'desktop call button icon is circular');
  assert.notEqual(desktop.labelDisplay, 'none', 'desktop call buttons show labels');
  assert.equal(desktop.mobileTitleDisplay, 'none', 'mobile title hidden on desktop');
  check('desktop call layout matches Meet: framed remote, bottom-right PiP, centred labelled pill');

  // Mobile layout (WhatsApp style): full-bleed video, top-right portrait self PiP,
  // contact name + timer at the top, round icon-only controls at the bottom.
  await pageB.setViewportSize({ width: 390, height: 844 });
  await sleep(300);
  const mobile = await pageB.evaluate(`(() => {
    ${boxScript}
    const label = document.querySelector('.call-ctrl-label');
    const pills = document.querySelector('.call-top-pills');
    return {
      vw: window.innerWidth,
      vh: window.innerHeight,
      remote: box('.call-remote-stage.is-visible'),
      pip: box('.call-pip'),
      controls: box('.call-controls'),
      icon: box('.call-ctrl-icon'),
      endIcon: box('.call-ctrl--end .call-ctrl-icon'),
      mobileTitle: box('.call-mobile-title'),
      zoomBtnVisible: (() => {
        const b = document.querySelector('.call-zoom-btn');
        return !!b && getComputedStyle(b).display !== 'none' && getComputedStyle(b).opacity !== '0';
      })(),
      labelDisplay: label ? getComputedStyle(label).display : 'missing',
      topPillsDisplay: pills ? getComputedStyle(pills).display : 'missing',
    };
  })()`);
  assert.ok(mobile.remote && mobile.remote.x <= 1 && mobile.remote.y <= 1 && mobile.remote.right >= mobile.vw - 1 && mobile.remote.bottom >= mobile.vh - 1, `mobile remote video is full-bleed: ${JSON.stringify(mobile.remote)}`);
  assert.ok(parseFloat(mobile.remote.radius) <= 1, `mobile remote video is edge-to-edge: ${mobile.remote.radius}`);
  assert.ok(mobile.pip && mobile.pip.x > mobile.vw / 2 && mobile.pip.bottom < mobile.vh / 2 && mobile.pip.h > mobile.pip.w, `mobile self PiP is top-right portrait: ${JSON.stringify(mobile.pip)}`);
  assert.ok(mobile.controls && Math.abs(mobile.controls.x + mobile.controls.w / 2 - mobile.vw / 2) < 2 && mobile.controls.bottom >= mobile.vh - 40, `mobile controls pinned to the bottom: ${JSON.stringify(mobile.controls)}`);
  assert.equal(mobile.icon.w, mobile.icon.h, 'mobile control is a round icon');
  assert.ok(mobile.endIcon.w > mobile.endIcon.h && parseFloat(mobile.endIcon.radius) >= 24, `mobile end call is a red pill: ${JSON.stringify(mobile.endIcon)}`);
  assert.equal(mobile.labelDisplay, 'none', 'mobile controls are icon-only');
  assert.notEqual(mobile.mobileTitle ? mobile.mobileTitle.display : 'missing', 'none', 'mobile name + timer overlay shown');
  assert.equal(mobile.topPillsDisplay, 'none', 'desktop top pills hidden on mobile');
  assert.equal(mobile.zoomBtnVisible, true, 'zoom control is available over the mobile video');
  await pageB.locator('.call-zoom-btn').click();
  await sleep(120);
  const mobileZoom = await pageB.evaluate(() => ({
    cssVar: getComputedStyle(document.querySelector('.call-overlay')).getPropertyValue('--call-zoom').trim(),
    label: document.querySelector('.call-zoom-btn')?.textContent?.trim() || '',
  }));
  assert.equal(mobileZoom.cssVar, '1.35', 'zoom button switches to the next closer crop');
  assert.match(mobileZoom.label, /1\.35×/, 'zoom label reflects the current level');
  await pageB.setViewportSize({ width: 1440, height: 900 });
  await sleep(150);
  check('mobile call layout matches WhatsApp: full-bleed video, top-right PiP, round bottom controls, tap zoom');

  // Camera off → partner's remote video hides; camera on → live playback resumes.
  await pageA.locator('[aria-label="Turn camera off"]').click();
  await pageB.waitForSelector('.call-remote-stage.is-visible', { state: 'detached', timeout: 6000 });
  await pageA.waitForSelector('[aria-label="Turn camera on"]', { timeout: 4000 });
  await pageA.locator('[aria-label="Turn camera on"]').click();
  await pageB.waitForSelector('.call-remote-stage.is-visible', { timeout: 8000 });
  await pageB.waitForFunction(() => {
    const video = document.querySelector('.call-remote-video');
    const track = video?.srcObject?.getVideoTracks?.()[0];
    return !!video && !!track && track.readyState === 'live' && !track.muted
      && !video.paused && video.readyState >= 2 && video.videoWidth > 0;
  }, null, { timeout: 8000 });
  await waitForVideoPlaying(pageB);
  const localResumed = await pageA.evaluate(() => {
    const video = document.querySelector('.call-local-video');
    const track = video?.srcObject?.getVideoTracks?.()[0];
    return !!video && !!track && track.readyState === 'live' && !video.paused;
  });
  assert.equal(localResumed, true, 'local preview resumes after turning the camera back on');
  check('camera off/on hides and resumes live video on both sides');

  await pageA.locator('[aria-label="End call"]').click();
  await pageA.waitForSelector('.call-overlay', { state: 'detached', timeout: 6000 });
  await pageB.waitForSelector('.call-overlay', { state: 'detached', timeout: 6000 });
  await sleep(300);
  await dismissToasts(pageA);
  await dismissToasts(pageB);
  check('video call ended cleanly');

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

  // ---- Encrypted profile photo: upload, decrypt, remove, upload again ----
  const avatarDir = path.join(relay.dataDir, 'avatars');
  await pageA.locator('[data-testid="avatar-input"]').setInputFiles(FIXTURE);
  await waitForAvatarImg(pageA, '[data-testid="ident-self"] .avatar img');
  await waitForAvatarImg(pageB, '[data-testid="ident-partner"] .avatar img');
  await waitForAvatarImg(pageB, '.chat-person-avatar img');
  assert.match(await pageA.locator('.avatar-upload').innerText(), /Change photo/);
  assert.equal(await pageA.locator('[data-testid="avatar-remove"]').count(), 1);
  check('encrypted profile photo uploaded and decrypted on both devices');

  const avatarUserId = db.prepare("SELECT id FROM users WHERE username = 'maya'").get().id;
  const storedAvatarPath = path.join(avatarDir, avatarUserId);
  assert.deepEqual(fs.readdirSync(avatarDir), [avatarUserId]);
  const storedAvatar = fs.readFileSync(storedAvatarPath);
  assert.equal(storedAvatar.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])), false, 'relay stores ciphertext, not a JPEG');
  assert.equal(storedAvatar.includes(Buffer.from('Exif')), false, 'EXIF metadata never reaches the relay');
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'avatars'").get(), undefined, 'no avatars table in SQLite');
  assert.equal(fs.statSync(storedAvatarPath).size, storedAvatar.length);
  assert.equal(fs.statSync(storedAvatarPath).mode & 0o777, 0o600);
  check('relay stores only opaque ciphertext for the profile photo, with no DB rows');

  await dismissToasts(pageA);
  await pageA.locator('[data-testid="avatar-remove"]').click();
  await pageA.waitForSelector('[data-testid="ident-self"] .avatar img', { state: 'detached', timeout: 5000 });
  await pageB.waitForSelector('[data-testid="ident-partner"] .avatar img', { state: 'detached', timeout: 5000 });
  await pageB.waitForSelector('.chat-person-avatar img', { state: 'detached', timeout: 5000 });
  assert.deepEqual(fs.readdirSync(avatarDir), []);
  assert.equal(await pageA.locator('[data-testid="avatar-remove"]').count(), 0);
  assert.match(await pageA.locator('.avatar-upload').innerText(), /Add photo/);
  check('removing the profile photo erases it for both partners');

  await pageA.locator('[data-testid="avatar-input"]').setInputFiles(FIXTURE);
  await waitForAvatarImg(pageA, '[data-testid="ident-self"] .avatar img');
  await waitForAvatarImg(pageB, '.chat-person-avatar img');
  await dismissToasts(pageA);
  await dismissToasts(pageB);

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
  check('reload requires re-unlocking with the password; chat restored afterwards');
  await pageA.locator('[data-testid="open-security"]').click();
  await pageA.waitForSelector('[data-testid="security-drawer"]', { timeout: 3000 });
  await waitForAvatarImg(pageA, '[data-testid="ident-self"] .avatar img');
  check('profile photo survives lock + reload and decrypts again after unlock');
  await pageA.locator('[data-testid="close-security"]').click();
  await pageA.waitForSelector('[data-testid="security-drawer"]', { state: 'detached', timeout: 3000 });
  await dismissToasts(pageA);
  await dismissToasts(pageB);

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
  await pageB.waitForSelector('[data-testid="lightbox"]', { state: 'detached', timeout: 16_000 });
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
  assert.deepEqual(fs.readdirSync(path.join(relay.dataDir, 'avatars')), []);
  check('room dissolved on both sides; DB tables empty, uploads and avatars wiped');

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
