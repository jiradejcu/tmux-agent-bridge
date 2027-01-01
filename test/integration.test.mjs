// Whole system on one box: a local relay (wrangler dev), two bridges on isolated tmux
// servers, a scripted phone (test/phone.mjs) and the real PWA in headless Chrome at
// phone size. A fake agent asks "Do you want to proceed? (y/n)" so it's deterministic.
//
//   npm test                      (wrangler needs Node 22.19+: PATH=~/.local/node22/bin:$PATH npm test)
//
// Skips (doesn't fail) when tmux, relay/node_modules or a runnable wrangler is missing;
// the UI part skips without Chrome (CHROME_BIN or google-chrome/chromium on PATH).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import WebSocket from 'ws';
import { Phone } from './phone.mjs';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tab-it-'));
const RELAY_KEY = crypto.randomBytes(12).toString('base64url');
const secretA = crypto.randomBytes(32).toString('base64url');
const secretB = crypto.randomBytes(32).toString('base64url');
const sockA = `tab-it-${process.pid}-a`, sockB = `tab-it-${process.pid}-b`;
const TOKEN = crypto.randomBytes(12).toString('base64url');
const procs = [];
let relay, httpA, bridgeB, skip = false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
const has = (cmd) => { try { execFileSync('sh', ['-c', `command -v ${cmd}`]); return true; } catch { return false; } };
const tmux = (sock, ...args) => execFileSync('tmux', ['-L', sock, ...args]).toString();
async function until(fn, ms = 20000, what = 'condition') {
  const end = Date.now() + ms;
  for (;;) {
    const v = await Promise.resolve().then(fn).catch((e) => { if (e.message === 'exited') throw e; return null; });
    if (v) return v;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(150);
  }
}
const typeLine = (sock, line) => { tmux(sock, 'send-keys', '-t', 'agent:0', '-l', line); tmux(sock, 'send-keys', '-t', 'agent:0', 'Enter'); };
const FAKE_PROMPT = `bash -c 'read -p "Do you want to proceed? (y/n) " a; echo "answer=$a"'`;

// beta runs without a locale: tmux then rewrites control characters in its output,
// which once made the bridge's info line leak onto the screen ("\\00147 34 26")
const NO_LOCALE = { LANG: '', LC_ALL: '', LC_CTYPE: '' };
function startBridge(name, sock, secret, extra = {}) {
  const p = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env, TMUX_SOCKET: sock, TMUX_SESSION: 'agent', MACHINE_NAME: name,
      RELAY_URL: relay, RELAY_KEY, PAIR_SECRET: secret, LOCAL_HTTP: '0',
      IDLE_MS: '700', PROMPT_MS: '300', POLL_MS: '150', BG_POLL_MS: '250',
      CHROME_URL: 'http://127.0.0.1:1', PUSH_FILE: path.join(TMP, `${name}-push.json`), NTFY_URL: '',
      UPLOAD_DIR: path.join(TMP, `${name}-uploads`), AGENT_CMD: 'echo only-one',
      CLAUDE_CONFIG_DIR: path.join(TMP, 'claude'),
      ...extra,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  p.log = '';
  p.stdout.on('data', (d) => (p.log += d));
  p.stderr.on('data', (d) => (p.log += d));
  procs.push(p);
  return p;
}
const phone = (secret, key = RELAY_KEY) => Phone.connect({ relay, secret, key });
const ov = (m, id = 'agent:0') => m.type === 'overview' && m.targets.find((t) => t.id === id);

before(async () => {
  if (!has('tmux') || !fs.existsSync(path.join(ROOT, 'relay/node_modules/.bin/wrangler'))) { skip = 'needs tmux and `cd relay && npm ci`'; return; }
  const port = await freePort();
  relay = `http://127.0.0.1:${port}`;
  const w = spawn(path.join(ROOT, 'relay/node_modules/.bin/wrangler'),
    ['dev', '--ip', '127.0.0.1', '--port', String(port), '--inspector-port', String(await freePort()),
      '--var', `RELAY_KEY:${RELAY_KEY}`, '--persist-to', path.join(TMP, 'wrangler')],
    { cwd: path.join(ROOT, 'relay'), env: { ...process.env, WRANGLER_HIDE_BANNER: 'true', WRANGLER_SEND_METRICS: 'false', CI: '1' }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  w.log = '';
  w.stdout.on('data', (d) => (w.log += d));
  w.stderr.on('data', (d) => (w.log += d));
  w.isGroup = true;
  procs.push(w);
  try {
    await until(async () => {
      if (w.exitCode !== null) throw new Error('exited');
      return (await fetch(`${relay}/health`).then((r) => r.text()).catch(() => '')) === 'ok';
    }, 60000, 'wrangler dev');
  } catch {
    skip = `wrangler dev did not start (Node 22.19+ needed): ${w.log.trim().split('\n').slice(-2).join(' ')}`;
    return;
  }
  httpA = await freePort();
  startBridge('alpha', sockA, secretA, { LOCAL_HTTP: '1', HOST: '127.0.0.1', PORT: String(httpA), TOKEN, AGENT_CMD: 'echo first; echo second --opt' });
  bridgeB = startBridge('beta', sockB, secretB, NO_LOCALE);
  try {
    await until(async () => procs.filter((p) => /\[relay\] connected/.test(p.log)).length === 2, 45000, 'bridges connected');
  } catch (e) {
    throw new Error(`${e.message}\n${procs.map((p) => p.log.slice(-600)).join('\n----\n')}`);
  }
  // wait for each shell prompt so typed commands aren't lost
  await until(async () => /[$#%]\s*$/.test(tmux(sockA, 'capture-pane', '-p', '-t', 'agent:0').trim()), 10000, 'shell A');
  await until(async () => /[$#%]\s*$/.test(tmux(sockB, 'capture-pane', '-p', '-t', 'agent:0').trim()), 10000, 'shell B');
});

after(async () => {
  for (const p of procs) { try { p.isGroup ? process.kill(-p.pid, 'SIGTERM') : p.kill(); } catch {} }
  for (const s of [sockA, sockB]) { try { tmux(s, 'kill-server'); } catch {} }
  fs.rmSync(TMP, { recursive: true, force: true });
});

const t = (name, fn, opts = {}) => test(name, opts, async (ctx) => { if (skip) return ctx.skip(skip); await fn(ctx); });

t('relay serves the PWA and refuses a wrong relay key', async () => {
  assert.match(await (await fetch(`${relay}/`)).text(), /<script src="app.js">/);
  await assert.rejects(phone(secretA, 'wrong'), /401/);
});

t('phone sees machine and its window', async () => {
  const p = await phone(secretA);
  assert.equal((await p.next((m) => m.type === 'hello')).name, 'alpha');
  assert.ok(ov(await p.next((m) => ov(m))));
  p.close();
});

t('needs you → answer from the phone → idle', async () => {
  const p = await phone(secretA);
  await p.next((m) => ov(m));
  typeLine(sockA, FAKE_PROMPT);
  const w = await p.next((m) => ov(m)?.status === 'waiting', 15000);
  assert.equal(ov(w).last, 'Do you want to proceed?');
  await p.send({ type: 'subscribe', target: 'agent:0' });
  await p.send({ type: 'key', key: 'y' });
  await p.send({ type: 'key', key: 'Enter' });
  await p.next((m) => m.type === 'pane' && /answer=y/.test(m.text), 10000);
  await p.next((m) => ov(m)?.status === 'idle', 10000);
  p.close();
});

t('a swipe reaches a full-screen app as mouse-wheel ticks', async () => {
  // a fake TUI: alternate screen + SGR mouse mode, prints what it receives
  const app = path.join(TMP, 'tui.py');
  fs.writeFileSync(app, [
    'import os, sys, tty',
    'tty.setraw(0)',
    'sys.stdout.write("\\x1b[?1049h\\x1b[?1000h\\x1b[?1006h\\x1b[Hready\\r\\n"); sys.stdout.flush()',
    'buf = b""',
    'while b"q" not in buf:',
    '    buf += os.read(0, 64)',
    '    sys.stdout.write("got:" + buf.decode().replace("\\x1b", "ESC") + "\\r\\n"); sys.stdout.flush()',
    'sys.stdout.write("\\x1b[?1000l\\x1b[?1006l\\x1b[?1049l"); sys.stdout.flush()',
  ].join('\n'));
  const p = await phone(secretB);
  await p.send({ type: 'subscribe', target: 'agent:0' });
  await p.send({ type: 'send', text: `python3 ${app}` });
  await p.next((m) => m.type === 'pane' && m.alt && m.mouse && /ready/.test(m.text), 10000);
  await p.send({ type: 'wheel', up: true, n: 2, x: 3, y: 4 });
  await p.next((m) => m.type === 'pane' && m.text.includes('got:ESC[<64;3;4MESC[<64;3;4M'), 10000);
  p.msgs.length = 0; // older panes (before the app started) would match "not alt" below
  await p.send({ type: 'send', text: 'q', enter: false });
  await p.next((m) => m.type === 'pane' && !m.alt, 10000);
  // a pane without mouse input refuses wheel ticks
  await p.send({ type: 'wheel', up: true, n: 1, x: 1, y: 1 });
  assert.match((await p.next((m) => m.type === 'error', 10000)).message, /mouse/);
  p.close();
});

t('windows running Claude are named after its session; renaming from the phone', async () => {
  // a fake "claude": a copy of python3 named claude (tmux reads the process name) that sets
  // the terminal title the way Claude Code does, then waits
  const bin = path.join(TMP, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.copyFileSync(execFileSync('sh', ['-c', 'command -v python3']).toString().trim(), path.join(bin, 'claude'));
  fs.chmodSync(path.join(bin, 'claude'), 0o755);
  const p = await phone(secretB);
  await p.send({ type: 'newwindow' }); // no name: tmux names it
  const pane = await p.next((m) => m.type === 'pane' && m.target !== 'agent:0', 10000);
  const id = pane.target;
  const name = () => tmux(sockB, 'display-message', '-p', '-t', id, '#{window_name}').trim();
  await p.send({ type: 'send', text: `${path.join(bin, 'claude')} -c 'import sys,time; sys.stdout.write("\\033]2;\u2733 Fix login bug\\007"); sys.stdout.flush(); time.sleep(60)'` });
  await until(async () => name() === 'Fix login bug', 10000, 'window named after the Claude session');
  // renamed by hand: the name sticks
  await p.send({ type: 'renamewindow', target: id, name: 'ทดสอบ mine' });
  await until(async () => name() === 'ทดสอบ mine', 5000, 'renamed');
  await new Promise((r) => setTimeout(r, 3500));
  assert.equal(name(), 'ทดสอบ mine');
  // empty name: automatic again
  await p.send({ type: 'renamewindow', target: id, name: '' });
  await until(async () => name() === 'Fix login bug', 10000, 'automatic again');
  await p.send({ type: 'killwindow', target: id });
  p.close();
});

t('chat to a second machine', async () => {
  const p = await phone(secretB);
  assert.equal((await p.next((m) => m.type === 'hello')).name, 'beta');
  await p.send({ type: 'subscribe', target: 'agent:0' });
  await p.send({ type: 'send', text: 'echo hello-$((6*7))' });
  const pane = await p.next((m) => m.type === 'pane' && /hello-42/.test(m.text), 10000);
  // the bridge's pane-size line stays out of the pane, and the size parses
  assert.doesNotMatch(pane.text, /@@tab-info|\\001|\x01/);
  assert.ok(pane.w > 0 && pane.h > 0, `pane size ${pane.w}x${pane.h}`);
  p.close();
});

t('relay-side attacker: cannot read, inject or replay', async () => {
  const p = await phone(secretA);
  await p.next((m) => m.type === 'hello');
  await p.send({ type: 'subscribe', target: 'agent:0' });
  // the relay knows the room id; an attacker joins it without the secret
  const spy = new WebSocket(`${relay.replace('http', 'ws')}/ws/client?room=${p.room}&key=${RELAY_KEY}`);
  const seen = [];
  spy.on('message', (d, bin) => bin && seen.push(d));
  await new Promise((r) => spy.once('open', r));

  const marker = `once-${Date.now()}`;
  const ct = await p.send({ type: 'send', text: `echo ${marker}` });
  await p.next((m) => m.type === 'pane' && m.text.includes(`\n${marker}`), 10000);
  spy.send(ct); // replay
  spy.send(crypto.randomBytes(80)); // garbage
  await sleep(1500);
  const pane = tmux(sockA, 'capture-pane', '-p', '-J', '-t', 'agent:0', '-S', '-200');
  assert.equal(pane.split(`\n${marker}`).length - 1, 1, 'command ran exactly once');
  assert.ok(seen.length > 0, 'attacker got ciphertext addressed to it');
  const { key: wrongKey } = await globalThis.E2E.derive(crypto.randomBytes(32).toString('base64url'));
  for (const d of seen) await assert.rejects(globalThis.E2E.open(wrongKey, 'a2c', d));
  spy.close(); p.close();
});

t('machine offline and back', async () => {
  const p = await phone(secretB);
  await p.next((m) => m.type === 'hello');
  bridgeB.kill();
  await p.next((m) => m.type === '_agent' && m.online === false, 10000);
  bridgeB = startBridge('beta', sockB, secretB, NO_LOCALE);
  await p.next((m) => m.type === '_agent' && m.online === true, 15000);
  assert.equal((await p.next((m) => m.type === 'hello', 10000)).name, 'beta');
  p.close();
});

t('new window after the session was closed recreates it', async () => {
  const p = await phone(secretB);
  await p.next((m) => m.type === 'hello');
  tmux(sockB, 'kill-session', '-t', 'agent'); // last session: the tmux server exits too
  await p.send({ type: 'newwindow', name: 'fresh' });
  await until(async () => { try { return /fresh/.test(tmux(sockB, 'list-windows', '-t', 'agent', '-F', '#W')); } catch { return false; } }, 10000, 'window in recreated session');
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(tmux(sockB, 'list-windows', '-t', 'agent', '-F', '#W').trim(), 'fresh', 'one tap = one window, not the session\'s own + a new one');
  p.close();
});

t('image from the phone: chunks through the relay → owner-only file, path back', async () => {
  const p = await phone(secretB);
  await p.next((m) => m.type === 'hello');
  const img = crypto.randomBytes(400 * 1024); // 3 chunks of up to 192 KB, like the app sends
  const C = 192 * 1024, n = Math.ceil(img.length / C);
  for (let i = 0; i < n; i++) await p.send({ type: 'upload', id: 'it1', i, n, ext: 'png', data: img.subarray(i * C, (i + 1) * C).toString('base64') });
  const done = await p.next((m) => m.type === 'uploaded' || m.type === 'error', 10000);
  assert.equal(done.type, 'uploaded', done.message);
  assert.equal(path.dirname(done.path), path.join(TMP, 'beta-uploads'));
  assert.match(done.path, /\.png$/);
  assert.ok(fs.readFileSync(done.path).equals(img));
  assert.equal(fs.statSync(done.path).mode & 0o777, 0o600);
  await p.send({ type: 'upload', id: 'it2', i: 0, n: 1, ext: 'sh', data: 'ZWNobw==' });
  assert.match((await p.next((m) => m.type === 'error', 10000)).message, /only png/);
  p.close();
});

t('direct mode (no relay) needs the token', async () => {
  const bad = new WebSocket(`ws://127.0.0.1:${httpA}/ws?token=nope`);
  await new Promise((res) => bad.once('unexpected-response', (_q, r) => { assert.equal(r.statusCode, 401); res(); }));
  const ws = new WebSocket(`ws://127.0.0.1:${httpA}/ws?token=${TOKEN}`);
  const hello = await new Promise((res) => ws.on('message', (d) => { const m = JSON.parse(d); if (m.type === 'hello') res(m); }));
  assert.equal(hello.name, 'alpha');
  ws.close();
});

const which = (cmd) => { try { return execFileSync('sh', ['-c', `command -v ${cmd}`]).toString().trim(); } catch { return ''; } };
const chromeBin = process.env.CHROME_BIN || ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'].map(which).find(Boolean);
t('PWA at phone size: pair link → Needs you inbox → answer with a key button', async () => {
  const puppeteer = (await import('puppeteer-core')).default;
  const browser = await puppeteer.launch({ executablePath: chromeBin, headless: true, args: ['--no-sandbox'], userDataDir: path.join(TMP, 'chrome') });
  try {
    const page = await browser.newPage();
    await page.emulate({ viewport: { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148' });
    await page.goto(`${relay}/#pair=${secretA}&k=${RELAY_KEY}`);
    await page.waitForFunction(() => document.querySelector('#homeList')?.textContent.includes('alpha'), { timeout: 15000 });
    typeLine(sockA, FAKE_PROMPT);
    await page.waitForFunction(() => {
      const t = document.querySelector('#homeList .section-title');
      return t?.textContent === 'Needs you' && document.querySelector('#homeList .agent .pill.waiting');
    }, { timeout: 15000 });
    assert.match(await page.$eval('#homeList .agent', (e) => e.textContent), /Do you want to proceed\?/);
    await page.tap('#homeList .agent');
    await page.waitForFunction(() => document.querySelector('#term')?.textContent.includes('Do you want to proceed?'), { timeout: 10000 });
    // "phone" width (the default): the window is resized to the phone's columns while viewed
    const width = () => Number(tmux(sockA, 'display-message', '-p', '-t', 'agent:0', '#{window_width}').trim());
    await until(async () => width() < 60, 10000, 'window fitted to the phone');
    // the question shows quick-reply buttons; "No" sends n, then ⏎ for `read`
    await page.waitForFunction(() => [...document.querySelectorAll('#choices button')].some((b) => b.textContent === 'No'), { timeout: 10000 });
    await page.evaluate(() => [...document.querySelectorAll('#choices button')].find((b) => b.textContent === 'No').click());
    await page.tap('[data-k="Enter"]');
    await page.waitForFunction(() => document.querySelector('#term')?.textContent.includes('answer=n'), { timeout: 10000 });
    // colors come through as styled spans
    typeLine(sockA, `printf '\\033[31mred-text\\033[0m\\n'`);
    await page.waitForFunction(() => [...document.querySelectorAll('#term span')].some((s) => s.textContent === 'red-text' && s.style.color === 'var(--c1)'), { timeout: 10000 });
    // a link wrapped over several rows: one tap shows it whole, Copy puts it on the clipboard
    await browser.defaultBrowserContext().overridePermissions(relay, ['clipboard-read', 'clipboard-write', 'clipboard-sanitized-write']);
    const url = `https://example.com/${'abcdefghij'.repeat(9)}?a=1&b=2`;
    typeLine(sockA, `clear; echo '${url}'; echo link-end`);
    await page.waitForFunction(() => /\nlink-end/.test(document.querySelector('#term')?.textContent) && document.querySelectorAll('#term .lnk').length >= 3, { timeout: 10000 });
    await (await page.$$('#term .lnk')).at(-2).tap();
    await page.waitForFunction(() => document.querySelector('#linkDlg').open, { timeout: 5000 });
    assert.equal(await page.$eval('#linkUrl', (e) => e.textContent), url);
    if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
    await page.tap('[data-link="copy"]');
    await page.waitForFunction(() => !document.querySelector('#linkDlg').open, { timeout: 5000 });
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), url);
    // a link the app itself cut to the window's width: the sheet gets the whole one
    const cutter = path.join(TMP, 'cutter.py');
    fs.writeFileSync(cutter, [
      'import os, signal, sys',
      'def draw(*_):',
      '    w = os.get_terminal_size().columns; u = sys.argv[1]',
      '    sys.stdout.write("\\x1b[?1049h\\x1b[2J\\x1b[Hcutter\\r\\n" + (u if len(u) <= w else u[:w-1] + "\\u2026")); sys.stdout.flush()',
      'signal.signal(signal.SIGWINCH, draw); draw(); input()',
      'sys.stdout.write("\\x1b[?1049l")',
    ].join('\n'));
    typeLine(sockA, `PYTHONIOENCODING=utf8 python3 ${cutter} '${url}'`);
    await page.waitForFunction(() => /(^|\n)cutter\nhttps.*…/.test(document.querySelector('#term')?.textContent), { timeout: 10000 });
    const narrow = width();
    await (await page.$$('#term .lnk')).at(-1).tap();
    await page.waitForFunction((u) => document.querySelector('#linkUrl').textContent === u, { timeout: 8000 }, url);
    await page.tap('[data-link="copy"]');
    await page.waitForFunction(() => !document.querySelector('#linkDlg').open, { timeout: 5000 });
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), url);
    await until(async () => width() === narrow, 5000, 'width back after reading the link');
    typeLine(sockA, '');
    await page.waitForFunction(() => /link-end/.test(document.querySelector('#term')?.textContent), { timeout: 10000 });
    // the chat box sends text + Enter
    await page.type('#msg', 'echo typed-$((2+3))');
    await page.tap('#sendBtn');
    await page.waitForFunction(() => document.querySelector('#term')?.textContent.includes('typed-5'), { timeout: 10000 });
    // an image picked on the phone is saved on the machine and its path lands in the message box
    const png = path.join(TMP, 'dot.png');
    fs.writeFileSync(png, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
    await (await page.$('#imgInput')).uploadFile(png);
    await page.waitForFunction(() => /alpha-uploads\/[\d_-]+\.png $/.test(document.querySelector('#msg').value), { timeout: 10000 });
    const saved = (await page.$eval('#msg', (e) => e.value)).trim();
    assert.ok(fs.readFileSync(saved).equals(fs.readFileSync(png)));
    await page.$eval('#msg', (e) => { e.value = ''; });
    // leaving gives the window its size back
    await page.tap('#backBtn');
    await until(async () => width() >= 100, 10000, 'window size restored');
    // ＋ on a machine with several start commands asks which one
    const plus = (name) => page.waitForFunction((n) => {
      const card = [...document.querySelectorAll('#homeList .card')].find((c) => c.querySelector('.mname')?.textContent === n && c.querySelector('.dot.online'));
      card?.querySelector('[title="New window"]').click();
      return !!card;
    }, { timeout: 15000 }, name);
    await plus('alpha');
    await page.waitForFunction(() => document.querySelector('#newDlg').open, { timeout: 5000 });
    if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-new.png` });
    assert.deepEqual(await page.$$eval('#newList .cmd', (bs) => bs.map((b) => b.textContent)), ['echo first', 'echo second --opt', 'Shell only']);
    await (await page.$$('#newList .cmd'))[1].tap();
    await page.waitForFunction(() => /\nsecond --opt/.test(document.querySelector('#term')?.textContent), { timeout: 10000 });
    // with only one it starts right away
    await page.goto(`${relay}/?second#pair=${secretB}&k=${RELAY_KEY}`);
    await plus('beta');
    await page.waitForFunction(() => /\nonly-one/.test(document.querySelector('#term')?.textContent), { timeout: 10000 });
    assert.equal(await page.$eval('#newDlg', (d) => d.open), false);
  } finally {
    await browser.close();
  }
}, { skip: chromeBin ? false : 'no Chrome/Chromium' });

t('copy text: a prompt the agent wrote, its whole message, and a shell\'s scrollback', async () => {
  const puppeteer = (await import('puppeteer-core')).default;
  const browser = await puppeteer.launch({ executablePath: chromeBin, headless: true, args: ['--no-sandbox'], userDataDir: path.join(TMP, 'chrome-copy') });
  try {
    // a fake Claude Code: full screen, shows only the end of its message; session files as the real one writes them
    const prompt = Array.from({ length: 300 }, (_, i) => `บรรทัด line ${i + 1} ${'word '.repeat(20)}`.trim()).join('\n') + '\n\n```js\ninner();\n```\nlast line';
    const quote = `quoted prompt ${'q'.repeat(90)}\nsecond row`;
    const message = `Here is your prompt:\n\n\`\`\`\`text\n${prompt}\n\`\`\`\`\n\nOr shorter:\n\n${quote.split('\n').map((l) => `> ${l}`).join('\n')}\n\nend of message`;
    const app = path.join(TMP, 'fake-claude.py');
    fs.writeFileSync(app, [
      'import sys, time',
      'sys.stdout.write("\\x1b[?1049h\\x1b[?1000h\\x1b[?1006h\\x1b[Hlast line\\r\\nend of message"); sys.stdout.flush()',
      'time.sleep(300)',
    ].join('\n'));
    tmux(sockA, 'new-window', '-d', '-t', 'agent', '-n', 'longcopy', `sh -c 'python3 ${app}; true'`);
    const panePid = tmux(sockA, 'display-message', '-p', '-t', 'agent:longcopy', '#{pane_pid}').trim();
    const pid = await until(() => Number(execFileSync('pgrep', ['-P', panePid]).toString().trim().split('\n')[0]), 5000, 'fake claude running');
    const dir = path.join(TMP, 'claude'), proj = path.join(dir, 'projects', '-some-dir');
    fs.mkdirSync(path.join(dir, 'sessions'), { recursive: true });
    fs.mkdirSync(proj, { recursive: true });
    fs.writeFileSync(path.join(dir, 'sessions', `${pid}.json`), JSON.stringify({ pid, sessionId: 'sess-1' }));
    // a session running somewhere else must not show up
    fs.writeFileSync(path.join(dir, 'sessions', `${process.pid}.json`), JSON.stringify({ sessionId: 'other' }));
    fs.writeFileSync(path.join(proj, 'other.jsonl'), JSON.stringify({ type: 'user', message: { content: 'WRONG SESSION' } }));
    fs.writeFileSync(path.join(proj, 'sess-1.jsonl'), [
      { type: 'user', message: { content: 'write me a prompt' } },
      { type: 'assistant', message: { content: [{ type: 'text', text: message }] } },
    ].map((x) => JSON.stringify(x)).join('\n'));

    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.emulate({ viewport: { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148' });
    await browser.defaultBrowserContext().overridePermissions(relay, ['clipboard-read', 'clipboard-write', 'clipboard-sanitized-write']);
    await page.goto(`${relay}/#pair=${secretA}&k=${RELAY_KEY}`);
    const open = async (name, shows) => {
      const row = await page.waitForFunction((n) => [...document.querySelectorAll('#homeList .agent')].find((r) => r.textContent.includes(n)), { timeout: 15000 }, name);
      await row.click();
      await page.waitForFunction((x) => document.querySelector('#term')?.textContent.includes(x), { timeout: 10000 }, shows);
    };
    const menu = async () => { await page.tap('[data-menu="sessMenu"]'); await page.tap('[data-act="copytext"]'); };
    const items = async () => {
      await page.waitForFunction(() => document.querySelector('#copyList .citem'), { timeout: 8000 });
      return page.$$eval('#copyList .citem .chead span', (l) => l.map((s) => s.textContent));
    };
    const copied = async (i) => {
      await (await page.$$('#copyList .citem button'))[i].tap();
      await page.waitForFunction(() => !document.querySelector('#copyDlg').open, { timeout: 5000 });
      return page.evaluate(() => navigator.clipboard.readText());
    };
    await open('longcopy', 'end of message');
    // selecting on the screen offers the whole message
    await page.evaluate(() => getSelection().selectAllChildren(document.querySelector('#term')));
    await page.waitForFunction(() => !document.querySelector('#copyMore').hidden, { timeout: 3000 });
    await page.tap('#copyMore');
    assert.deepEqual(await items(), ['Prompt / code block', 'Prompt / code block', 'Agent, whole message', 'You', 'On screen now']);
    if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-copy.png` });
    assert.equal(await copied(0), prompt); // the ```js block inside stays part of it
    assert.equal(await page.$eval('#copyMore', (b) => b.hidden), true);
    await menu(); await items();
    assert.equal(await copied(1), quote);
    await menu(); await items();
    assert.equal(await copied(2), message);
    // a shell: scrollback beyond the live view, long lines joined
    await page.tap('#backBtn');
    tmux(sockA, 'new-window', '-d', '-t', 'agent', '-n', 'shellcopy', `seq 1 1500; echo ${'x'.repeat(200)}; echo shell-end; sleep 300`);
    await open('shellcopy', 'shell-end');
    await menu();
    assert.deepEqual(await items(), ['Everything in this window']);
    const text = await copied(0);
    assert.ok(text.startsWith('1\n2\n3\n'), text.slice(0, 40));
    assert.ok(text.endsWith(`1500\n${'x'.repeat(200)}\nshell-end`), text.slice(-260));
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    for (const w of ['longcopy', 'shellcopy']) { try { tmux(sockA, 'kill-window', '-t', `agent:${w}`); } catch {} }
  }
}, { skip: chromeBin ? false : 'no Chrome/Chromium' });

t('Live on a computer: Esc, Tab etc. reach the pane wherever the focus is', async () => {
  const puppeteer = (await import('puppeteer-core')).default;
  const browser = await puppeteer.launch({ executablePath: chromeBin, headless: true, args: ['--no-sandbox'], userDataDir: path.join(TMP, 'chrome-live') });
  const file = path.join(TMP, 'live-keys');
  try {
    tmux(sockA, 'new-window', '-d', '-t', 'agent', '-n', 'livekeys', `stty raw -echo; printf live-ready; cat > ${file}`);
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 800 });
    await page.goto(`${relay}/#pair=${secretA}&k=${RELAY_KEY}`);
    const row = await page.waitForFunction(() => [...document.querySelectorAll('#homeList .agent')].find((r) => r.textContent.includes('livekeys')), { timeout: 15000 });
    await row.click();
    await page.waitForFunction(() => document.querySelector('#term')?.textContent.includes('live-ready'), { timeout: 10000 });
    let want = '';
    const got = (bytes, what) => { want += bytes; return until(() => fs.readFileSync(file, 'latin1') === want, 5000, what).catch((e) => { throw new Error(`${e.message}: ${JSON.stringify(fs.readFileSync(file, 'latin1'))}`); }); };
    const blur = () => page.evaluate(() => document.activeElement.blur());
    const combo = async (mod, k) => { await page.keyboard.down(mod); await page.keyboard.press(k); await page.keyboard.up(mod); };
    await page.click('#liveBtn');
    await page.keyboard.press('Escape'); await got('\x1b', 'Esc in the box');
    await page.click('#term');
    await blur();
    await page.keyboard.press('Escape'); await got('\x1b', 'Esc, no focus');
    await blur();
    await page.keyboard.press('Tab'); await got('\t', 'Tab, no focus');
    await blur();
    await combo('Shift', 'Tab'); await got('\x1b[Z', 'Shift+Tab');
    await blur();
    await page.keyboard.press('x'); await got('x', 'a letter, no focus');
    await page.keyboard.press('Backspace'); await got('\x7f', 'Backspace');
    await page.keyboard.press('Delete'); await got('\x1b[3~', 'Delete');
    await combo('Control', 'u'); await got('\x15', 'Ctrl+u');
    await combo('Alt', 'b'); await got('\x1bb', 'Alt+b');
    // after a click on a key button, Enter is Enter and not a second click on it
    await page.click('[data-k="Tab"]'); await got('\t', 'Tab button');
    await page.keyboard.press('Enter'); await got('\r', 'Enter after a button');
    // Live off: keys stay in the browser
    await page.click('#liveBtn');
    await page.keyboard.press('Escape');
    await sleep(500);
    await got('', 'nothing with Live off');
  } finally {
    await browser.close();
    try { tmux(sockA, 'kill-window', '-t', 'agent:livekeys'); } catch {}
  }
}, { skip: chromeBin ? false : 'no Chrome/Chromium' });

t('the cursor is drawn on its cell and follows moves without new output', async () => {
  const puppeteer = (await import('puppeteer-core')).default;
  const browser = await puppeteer.launch({ executablePath: chromeBin, headless: true, args: ['--no-sandbox'], userDataDir: path.join(TMP, 'chrome-cursor') });
  try {
    // cat with echo off: what we print is the screen, escape sequences move the cursor
    tmux(sockA, 'new-window', '-d', '-t', 'agent', '-n', 'curs', `stty raw -echo; printf 'ab\\033[31mcd\\033[0mef \\342\\224\\200\\342\\224\\200 z'; cat`);
    const page = await browser.newPage();
    await page.setViewport({ width: 800, height: 700 });
    await page.goto(`${relay}/#pair=${secretA}&k=${RELAY_KEY}`);
    const row = await page.waitForFunction(() => [...document.querySelectorAll('#homeList .agent')].find((r) => r.textContent.includes('curs')), { timeout: 15000 });
    await row.click();
    const col = () => page.evaluate(() => {
      const c = document.querySelector('#cursor'), l = document.querySelector('#cursorLine');
      if (!c || !l) return null;
      const s = getComputedStyle(c, '::before'), w = parseFloat(s.width);
      return (c.getBoundingClientRect().left + parseFloat(s.left) - l.getBoundingClientRect().left) / w;
    });
    let seen;
    const at = (n) => until(async () => { seen = await col(); return seen !== null && Math.abs(seen - n) < 0.15; }, 8000, `cursor at ${n}`).catch((e) => { throw new Error(`${e.message}, seen ${seen}`); });
    const send = (s) => tmux(sockA, 'send-keys', '-t', 'agent:curs', '-l', s);
    await at(11);
    send('\x1b[4G'); await at(3);   // inside the colored run
    send('\x1b[9G'); await at(8);   // inside box drawing
    send('\x1b[21G'); await at(20); // past the end of the text
    if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}-cursor.png` });
    send('\x1b[?25l');
    await page.waitForFunction(() => !document.querySelector('#cursor'), { timeout: 8000 });
    send('\x1b[?25h'); await at(20);
  } finally {
    await browser.close();
    try { tmux(sockA, 'kill-window', '-t', 'agent:curs'); } catch {}
  }
}, { skip: chromeBin ? false : 'no Chrome/Chromium' });

// A dialog in a full-screen app: the screen is blank for a moment after a resize, and a
// timer above the question keeps changing. Neither may make the phone blink.
const FAKE_DIALOG = String.raw`
let n = 0, blank = false;
const draw = () => blank || process.stdout.write('\x1b[2J\x1b[H' + ['Bash(touch x) ' + n + 's', '', 'Do you want to proceed?', '❯ 1. Yes', '  2. No', '', 'esc to cancel'].join('\r\n'));
process.stdout.write('\x1b[?1049hready');
process.stdout.on('resize', () => { if (!n) return; blank = true; process.stdout.write('\x1b[2J'); setTimeout(() => { blank = false; draw(); }, 300); });
process.stdin.once('data', () => setInterval(() => { n++; draw(); }, 500));
`;
t('a prompt on screen does not blink: one resize for its buttons, one "needs you"', async () => {
  const puppeteer = (await import('puppeteer-core')).default;
  const file = path.join(TMP, 'dialog.cjs');
  fs.writeFileSync(file, FAKE_DIALOG);
  const browser = await puppeteer.launch({ executablePath: chromeBin, headless: true, args: ['--no-sandbox'], userDataDir: path.join(TMP, 'chrome-dialog') });
  try {
    tmux(sockA, 'new-window', '-d', '-t', 'agent', '-n', 'dialog', `${process.execPath} ${file}`);
    const id = `agent:${tmux(sockA, 'display-message', '-p', '-t', 'agent:dialog', '#{window_index}').trim()}`;
    const page = await browser.newPage();
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    await page.goto(`${relay}/#pair=${secretA}&k=${RELAY_KEY}`);
    const row = await page.waitForFunction(() => [...document.querySelectorAll('#homeList .agent')].find((r) => r.textContent.includes('dialog')), { timeout: 15000 });
    await row.click();
    await page.waitForFunction(() => document.querySelector('#term').textContent.includes('ready'), { timeout: 10000 });
    await sleep(1500); // sized to the phone
    await page.evaluate(() => {
      const c = document.querySelector('#choices'), s = document.querySelector('#status');
      window.seen = { shown: [], status: [] };
      const add = (list, v) => { if (list.at(-1) !== v) list.push(v); };
      new MutationObserver(() => add(window.seen.shown, !c.hidden)).observe(c, { attributes: true, childList: true });
      new MutationObserver((ms) => { for (const m of ms) for (const n of m.addedNodes) add(window.seen.status, n.textContent); }).observe(s, { childList: true });
    });
    tmux(sockA, 'send-keys', '-t', id, 'Enter');
    await page.waitForFunction(() => document.querySelector('#status').textContent === 'needs you', { timeout: 10000 });
    await sleep(4000);
    const seen = await page.evaluate(() => window.seen);
    assert.deepEqual(seen.shown, [true], 'quick replies stay');
    assert.deepEqual(seen.status.slice(seen.status.indexOf('needs you')), ['needs you'], 'status stays');
    // answered: the buttons go away
    tmux(sockA, 'respawn-window', '-k', '-t', id, 'cat');
    await page.waitForFunction(() => document.querySelector('#choices').hidden, { timeout: 10000 });
  } finally {
    await browser.close();
    try { tmux(sockA, 'kill-window', '-t', 'agent:dialog'); } catch {}
  }
}, { skip: chromeBin ? false : 'no Chrome/Chromium' });

t('shared list endpoint: relay key, revisions, size limit', async () => {
  const room = crypto.randomBytes(16).toString('hex');
  const call = (method, headers = {}, body, r = room) => fetch(`${relay}/list?room=${r}`, { method, body, headers: { 'x-relay-key': RELAY_KEY, ...headers } });
  assert.equal((await call('GET', { 'x-relay-key': 'wrong' })).status, 401);
  assert.equal((await call('PUT', { 'x-relay-key': 'wrong', 'x-rev': '0' }, 'x')).status, 401);
  assert.equal((await call('GET', {}, undefined, 'nope')).status, 400);
  assert.equal((await call('GET')).headers.get('x-rev'), '0');
  assert.equal((await call('PUT', { 'x-rev': '0' }, 'one')).headers.get('x-rev'), '1');
  assert.equal((await call('PUT', { 'x-rev': '0' }, 'stale')).status, 409);
  assert.equal((await call('PUT', {}, 'no revision')).status, 409);
  assert.equal((await call('PUT', { 'x-rev': '1' }, 'x'.repeat(65 * 1024))).status, 413);
  const got = await call('GET');
  assert.equal(got.headers.get('x-rev'), '1');
  assert.equal(await got.text(), 'one');
  // of several saves based on the same revision exactly one wins
  const race = await Promise.all(['a', 'b', 'c', 'd'].map((x) => call('PUT', { 'x-rev': '1' }, x)));
  assert.deepEqual(race.map((x) => x.status).sort(), [200, 409, 409, 409]);
});

t('one machine list on all devices through the sync link', async () => {
  const puppeteer = (await import('puppeteer-core')).default;
  const browser = await puppeteer.launch({ executablePath: chromeBin, headless: true, args: ['--no-sandbox'], userDataDir: path.join(TMP, 'chrome-sync') });
  try {
    const device = async (url) => {
      const pg = await (await browser.createBrowserContext()).newPage();
      pg.dialogs = [];
      pg.accept = true;
      pg.on('dialog', (d) => { pg.dialogs.push(d.message()); pg.accept ? d.accept() : d.dismiss(); });
      await pg.goto(url);
      return pg;
    };
    const saved = (pg) => pg.evaluate(() => JSON.parse(localStorage.getItem('machines') || '[]'));
    const names = async (pg) => (await saved(pg)).map((m) => m.name || '?').join();
    const online = (pg, n) => pg.waitForFunction((k) => document.querySelectorAll('#homeList .dot.online').length === k, { timeout: 15000 }, n);
    const wake = (pg) => pg.evaluate(() => window.dispatchEvent(new Event('online'))); // = the periodic sync
    const shows = (pg, want) => until(async () => { await wake(pg); await sleep(300); return (await names(pg)) === want; }, 10000, `list ${want}`);
    const act = (pg, a) => pg.evaluate((x) => document.querySelector(`[data-act="${x}"]`).click(), a);
    const syncLink = async (pg) => {
      await pg.evaluate(() => { window.copied = ''; navigator.clipboard.writeText = async (x) => { window.copied = x; }; });
      await act(pg, 'sync');
      await pg.waitForFunction(() => window.copied && /Sync link copied/.test(document.querySelector('#toast').textContent), { timeout: 10000 });
      return pg.evaluate(() => window.copied);
    };
    const fill = async (pg, values, button) => {
      await pg.waitForFunction(() => document.querySelector('#machineDlg').open);
      await pg.evaluate((v) => { for (const [k, x] of Object.entries(v)) { const i = document.querySelector(k); i.value = x; i.dispatchEvent(new Event('input')); } }, values);
      await pg.evaluate((b) => document.querySelector(`#machineForm [value="${b}"]`).click(), button);
    };
    const edit = (pg, i) => pg.evaluate((n) => document.querySelectorAll('#homeList [title="Edit"]')[n].click(), i);
    const linkA = `${relay}/#pair=${secretA}&k=${RELAY_KEY}`, linkB = `${relay}/#pair=${secretB}&k=${RELAY_KEY}`;

    const phoneTab = await device(linkA);
    await online(phoneTab, 1);
    await edit(phoneTab, 0);
    await fill(phoneTab, { '#mdName': 'A' }, 'save');
    const link = await syncLink(phoneTab);
    assert.match(link, /#sync=/);

    // a fresh browser gets the list by opening the link once, without a question
    const pc = await device(link);
    await online(pc, 1);
    assert.equal(await names(pc), 'A');
    assert.equal(await pc.evaluate(() => location.hash), '');
    assert.deepEqual(pc.dialogs, []);

    // add on one, appears on the other, with a live connection
    await pc.evaluate(() => document.querySelector('#addMachineBtn').click());
    await fill(pc, { '#mdLink': linkB, '#mdName': 'B' }, 'save');
    await shows(pc, 'A,B');
    await shows(phoneTab, 'A,B');
    await online(phoneTab, 2);
    // reorder on the phone while the PC renames: both survive
    await Promise.all([
      (async () => { await act(phoneTab, 'reorder'); await phoneTab.waitForSelector('#homeList [title="Move down"]'); await phoneTab.evaluate(() => document.querySelector('#homeList [title="Move down"]').click()); })(),
      (async () => { await edit(pc, 0); await fill(pc, { '#mdName': 'A2' }, 'save'); })(),
    ]);
    await shows(phoneTab, 'B,A2');
    await shows(pc, 'B,A2');
    // a change made offline is merged later, not lost, and doesn't undo others
    await pc.setOfflineMode(true);
    await edit(pc, 0);
    await fill(pc, { '#mdName': 'B2' }, 'save');
    await sleep(500);
    await phoneTab.evaluate(() => [...document.querySelectorAll('#homeList button')].find((b) => b.textContent === 'Done').click());
    await phoneTab.waitForSelector('#homeList [title="Edit"]');
    await edit(phoneTab, 1);
    await fill(phoneTab, {}, 'delete');
    await shows(phoneTab, 'B');
    await pc.setOfflineMode(false);
    await shows(pc, 'B2');
    await shows(phoneTab, 'B2');
    // after a reload the list is still there
    await pc.reload();
    await online(pc, 1);

    // a browser with its own machines is asked first; refusing shares and changes nothing
    const other = await device(linkA);
    await online(other, 1);
    other.accept = false;
    await other.evaluate(() => document.querySelector('#addMachineBtn').click());
    await fill(other, { '#mdLink': link }, 'save');
    await until(() => other.dialogs.length === 1, 10000, 'join question');
    await sleep(500);
    assert.equal((await saved(other)).length, 1);
    await wake(phoneTab); await sleep(500);
    assert.equal(await names(phoneTab), 'B2');
    // accepting merges both lists
    other.accept = true;
    await other.evaluate(() => document.querySelector('#addMachineBtn').click());
    await fill(other, { '#mdLink': link }, 'save');
    await until(async () => (await saved(other)).length === 2, 10000, 'merged');
    await until(async () => { await wake(phoneTab); await sleep(300); return (await saved(phoneTab)).length === 2; }, 10000, 'merged on the phone');

    // "stop syncing" keeps the machines here and leaves the others alone
    await act(other, 'unsync');
    await edit(other, 0);
    await fill(other, {}, 'delete');
    await until(async () => (await saved(other)).length === 1, 5000, 'removed locally');
    await wake(phoneTab); await sleep(500);
    assert.equal((await saved(phoneTab)).length, 2);
    // an incomplete link joins nothing
    const bad = await device(link.replace(/#sync=.{6}/, '#sync=AAAAAA'));
    await bad.waitForFunction(() => /no list yet/.test(document.querySelector('#toast').textContent), { timeout: 10000 });
    assert.equal(await bad.evaluate(() => JSON.parse(localStorage.getItem('shared') || 'null')), null);

    // the relay holds ciphertext only
    const { room } = await globalThis.E2E.derive(new URLSearchParams(new URL(link).hash.slice(1)).get('sync'));
    const raw = Buffer.from(await (await fetch(`${relay}/list?room=${room}`, { headers: { 'x-relay-key': RELAY_KEY } })).arrayBuffer());
    assert.ok(raw.length > 100);
    for (const x of [secretA, secretB, 'machines', 'B2']) assert.equal(raw.includes(x), false);
  } finally {
    await browser.close();
  }
}, { skip: chromeBin ? false : 'no Chrome/Chromium' });
