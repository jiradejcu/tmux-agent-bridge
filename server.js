// tmux-agent-bridge
// One small server per machine. It talks to the agent ONLY through tmux,
// and to Chrome ONLY through the DevTools protocol on localhost.
// The phone gets a web page + one WebSocket.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import WebSocket, { WebSocketServer } from 'ws';
import puppeteer from 'puppeteer-core';
import { classify, strongPrompt, dialogKey, summary, activity, makeConfig, choices, stripAnsi } from './status.js';
import { paneMessages } from './transcript.js';
import { PushStore } from './webpush.js';
import './public/links.js'; // globalThis.Links, shared with the phone

const run = promisify(execFile);
if (!globalThis.crypto?.subtle) globalThis.crypto = crypto.webcrypto; // Node 18
await import('./public/e2e.js'); // defines globalThis.E2E (same code the phone runs)
const { E2E } = globalThis;
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---------- config (env) ----------
const cfg = {
  host: process.env.HOST || '127.0.0.1',
  port: Number(process.env.PORT || 3000),
  token: process.env.TOKEN || '',
  session: process.env.TMUX_SESSION || 'agent',
  chromeUrl: process.env.CHROME_URL || 'http://127.0.0.1:9222',
  pollMs: Number(process.env.POLL_MS || 700),
  bgPollMs: Number(process.env.BG_POLL_MS || 2000),
  idleMs: Number(process.env.IDLE_MS || 6000),
  promptMs: Number(process.env.PROMPT_MS || 1500), // quiet time when the screen is an unmistakable prompt
  historyLines: Number(process.env.HISTORY_LINES || 400),
  autoRename: process.env.AUTO_RENAME !== '0',
  ntfyUrl: process.env.NTFY_URL || '', // e.g. https://ntfy.sh/my-secret-topic
  pushFile: process.env.PUSH_FILE || path.join(process.env.HOME || '.', '.config/tmux-agent-bridge/push.json'),
  notifyIdle: process.env.NOTIFY_IDLE === '1',
  jpegQuality: Number(process.env.JPEG_QUALITY || 60),
  maxWidth: Number(process.env.SCREENCAST_MAX_WIDTH || 900),
  maxHeight: Number(process.env.SCREENCAST_MAX_HEIGHT || 1600),
  detect: makeConfig({ waitRegex: process.env.WAIT_REGEX, shellRegex: process.env.SHELL_PROMPT_REGEX }),
  // cloud relay (no Tailscale): the bridge dials out, everything is end-to-end encrypted
  relayUrl: process.env.RELAY_URL || '',
  relayKey: process.env.RELAY_KEY || '',
  pairSecret: process.env.PAIR_SECRET || '',
  localHttp: process.env.LOCAL_HTTP !== '0',
  name: process.env.MACHINE_NAME || (await run('hostname')).stdout.trim(),
  claudeDir: process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME || '.', '.claude'),
  uploadDir: process.env.UPLOAD_DIR || path.join(process.env.HOME || '.', '.cache/tmux-agent-bridge/uploads'),
};

// ---------- images from the phone ----------
// The phone sends an image in base64 chunks (relay frames are capped at 1 MB); the
// bridge saves it under uploadDir (owner-only) and hands back the path, which the
// phone drops into the message box so the agent can open the file.
const UPLOAD_EXT = { png: 'png', jpeg: 'jpg', jpg: 'jpg', gif: 'gif', webp: 'webp' };
const UPLOAD_MAX = 20 * 1024 * 1024;
const UPLOAD_KEEP_MS = 7 * 24 * 3600 * 1000;

function pruneUploads() {
  let names = [];
  try { names = fs.readdirSync(cfg.uploadDir); } catch { return; }
  const old = Date.now() - UPLOAD_KEEP_MS;
  for (const n of names) {
    const f = path.join(cfg.uploadDir, n);
    try { if (fs.statSync(f).mtimeMs < old) fs.unlinkSync(f); } catch {}
  }
}

function saveUpload(ext, buf) {
  fs.mkdirSync(cfg.uploadDir, { recursive: true, mode: 0o700 });
  pruneUploads();
  const d = new Date();
  const p2 = (x) => String(x).padStart(2, '0');
  const stamp = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}_${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
  for (let k = 0; ; k++) {
    const f = path.join(cfg.uploadDir, `${stamp}${k ? `-${k}` : ''}.${ext}`);
    try {
      fs.writeFileSync(f, buf, { flag: 'wx', mode: 0o600 });
      return f;
    } catch (e) {
      if (e.code !== 'EEXIST' || k > 50) throw e;
    }
  }
}

// one upload in progress per id: { ext, n, parts[], size }
function receiveUpload(uploads, m) {
  const id = String(m.id || '');
  const i = Number(m.i), n = Number(m.n);
  if (!/^[\w-]{1,40}$/.test(id) || !Number.isInteger(n) || n < 1 || n > 200 || !Number.isInteger(i) || i < 0 || i >= n) throw new Error('bad upload');
  let u = uploads.get(id);
  if (!u) {
    const ext = UPLOAD_EXT[String(m.ext || '').toLowerCase()];
    if (!ext) throw new Error('only png, jpg, gif or webp images');
    if (uploads.size >= 4) uploads.delete(uploads.keys().next().value); // drop abandoned ones
    uploads.set(id, (u = { ext, n, parts: new Array(n), got: 0, size: 0 }));
  }
  if (n !== u.n || u.parts[i]) throw new Error('bad upload chunk');
  const part = Buffer.from(String(m.data || ''), 'base64');
  u.size += part.length;
  if (u.size > UPLOAD_MAX) { uploads.delete(id); throw new Error('image too large (20 MB max)'); }
  u.parts[i] = part;
  if (++u.got < n) return null;
  uploads.delete(id);
  return saveUpload(u.ext, Buffer.concat(u.parts));
}

if (!cfg.token && cfg.localHttp) {
  console.warn('[warn] TOKEN is empty: anyone who can reach this port controls the agent and the browser.');
}

// ---------- tmux ----------
// TMUX_SOCKET lets one machine run several isolated bridges (tmux -L <name>)
const tmuxSock = process.env.TMUX_SOCKET ? ['-L', process.env.TMUX_SOCKET] : [];
const tmux = (...args) => run('tmux', [...tmuxSock, ...args], { maxBuffer: 16 * 1024 * 1024 });

// keys the phone may send as tmux key names: letters/digits, named keys, with Ctrl/Alt
// (C-x, M-x, M-Left …); never arbitrary strings, which tmux could read as commands
const KEY_RE = /^(?:C-|M-){0,2}(?:[a-z0-9]|Enter|Escape|Tab|BTab|Space|BSpace|Up|Down|Left|Right|PageUp|PageDown|Home|End|DC)$/;

// Returns the new session's first window ("agent:0") if it had to create the session, else null.
async function ensureSession() {
  try {
    await tmux('has-session', '-t', cfg.session);
    return null;
  } catch {
    const { stdout } = await tmux('new-session', '-d', '-P', '-F', '#{session_name}:#{window_index}', '-s', cfg.session, '-x', '120', '-y', '40', '-c', process.env.AGENT_DIR || process.env.HOME || '/');
    console.log(`[tmux] created session "${cfg.session}"`);
    return stdout.trim();
  }
}

// Windows running Claude Code are named after its session: Claude puts the topic in the
// terminal title ("✳ Fix login bug", a spinner in front while it works), which tmux keeps
// as #{pane_title}. tmux does the renaming (automatic-rename), so the name is the same in
// the app and in tmux's status bar, and a window you renamed by hand keeps its name.
// Only replaces tmux's default format, never one you set yourself.
const TMUX_DEFAULT_RENAME = '#{?pane_in_mode,[tmux],#{pane_current_command}}#{?pane_dead,[dead],}';
const CLAUDE_RENAME = `#{?#{==:#{pane_current_command},claude},#{=32:#{s/^[^ ]+ //:pane_title}},${TMUX_DEFAULT_RENAME}}`;
async function setupAutoRename() {
  if (!cfg.autoRename) return;
  try {
    const { stdout } = await tmux('show-options', '-gwv', 'automatic-rename-format');
    const cur = stdout.trim();
    if (cur === CLAUDE_RENAME) return;
    if (cur !== TMUX_DEFAULT_RENAME) { console.log('[tmux] automatic-rename-format is customised; not naming windows after Claude sessions'); return; }
    await tmux('set-option', '-gw', 'automatic-rename-format', CLAUDE_RENAME);
    console.log('[tmux] windows running Claude Code are named after their session');
  } catch (e) {
    console.warn('[tmux] auto-rename:', e.message);
  }
}

async function listTargets() {
  try {
    const { stdout } = await tmux(
      // tmux escapes control chars like \t in -F output, so use a printable separator
      'list-windows', '-a', '-F', '#{session_name}:#{window_index}|~|#{window_name}|~|#{pane_current_command}|~|#{automatic-rename}|~|#{E:automatic-rename-format}'
    );
    return stdout.trim().split('\n').filter(Boolean).map((l) => {
      const [id, name, cmd, auto, autoName] = l.split('|~|');
      return { id, name, cmd, auto: auto === '1', autoName };
    });
  } catch {
    return [];
  }
}

// a window name from the phone: any text, no control characters, kept short
const cleanName = (n) => String(n ?? '').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 40);

const validTarget = (t) => typeof t === 'string' && /^[\w.\-]+:\d+$/.test(t);

// The pane in one tmux call: its rows with colors (-e: SGR escapes) for the phone to
// show, the same lines joined where tmux wrapped them (-J) for reading prompts (a footer
// wrapped at phone width must still read "esc to cancel"), then its size and cursor.
// Parts are split by printable markers: tmux rewrites control characters in format
// output depending on the locale (\x01 came out as "\001" or "_", and the info line
// leaked onto the screen as "\00147 34 26").
const MARK = `@@tab-info-${crypto.randomBytes(6).toString('hex')}@@`;
const JOIN = `@@tab-joined-${crypto.randomBytes(6).toString('hex')}@@`;
const INFO = MARK + '#{pane_width} #{pane_height} #{cursor_x} #{cursor_y} #{window_width} #{window_height} #{alternate_on} #{mouse_any_flag} #{mouse_sgr_flag} #{cursor_flag}';
async function capture(target) {
  const S = `-${cfg.historyLines}`;
  const { stdout } = await tmux(
    'capture-pane', '-p', '-e', '-t', target, '-S', S, ';',
    'display-message', '-p', '-t', target, JOIN, ';',
    'capture-pane', '-p', '-J', '-t', target, '-S', S, ';',
    'display-message', '-p', '-t', target, INFO
  );
  const cut = stdout.lastIndexOf(MARK), mid = stdout.lastIndexOf(JOIN, cut);
  if (cut < 0 || mid < 0) throw new Error('tmux info line missing');
  const [w, h, cx, cy, ww, wh, alt, mouse, sgr, cur] = stdout.slice(cut + MARK.length).trim().split(' ').map(Number);
  // history + every row of the screen, blank ones too: the phone lays the screen out
  // like a terminal, so after `clear`/`reset` the prompt is at the top, not under old output
  const ansi = stdout.slice(0, mid).replace(/\n$/, '');
  const text = stdout.slice(mid + JOIN.length + 1, cut).replace(/\s+$/, '');
  return { ansi, text, w, h, cx, cy, ww, wh, alt: !!alt, mouse: !!mouse, sgr: !!sgr, cur: !!cur };
}

// for "Copy text" on the phone: the agent's messages if we can find them, and the pane's
// text with far more history than the live view (a full-screen app has none: its screen)
async function copyText(target) {
  const { stdout: info } = await tmux('display-message', '-p', '-t', target, '#{pane_pid} #{alternate_on}');
  const [pid, alt] = info.trim().split(' ').map(Number);
  const [msgs, pane] = await Promise.all([
    paneMessages(pid, cfg.claudeDir).catch((e) => { console.warn('[copy]', e.message); return []; }),
    tmux('capture-pane', '-p', '-J', '-t', target, ...(alt ? [] : ['-S', '-5000'])),
  ]);
  const text = pane.stdout.replace(/[ \t]+$/gm, '').trim();
  return { messages: msgs, alt: !!alt, screen: text.slice(-100_000) };
}

async function sendText(target, text, enter = true) {
  if (text) await tmux('send-keys', '-t', target, '-l', '--', text);
  if (enter) {
    // tiny gap so TUIs (Claude Code, etc.) don't treat Enter as part of a paste
    await new Promise((r) => setTimeout(r, 120));
    await tmux('send-keys', '-t', target, 'Enter');
  }
}

async function sendKey(target, key) {
  if (typeof key !== 'string' || !KEY_RE.test(key)) throw new Error(`key not allowed: ${key}`);
  await tmux('send-keys', '-t', target, key);
}

// Full-screen TUIs (Claude Code, Codex, vim, less with mouse) keep their history to
// themselves: tmux only has the visible screen, so the phone can't scroll it. A swipe
// becomes mouse-wheel ticks sent to the app, as a terminal would for a trackpad.
async function sendWheel(target, cap, up, n, x, y) {
  if (!cap?.mouse) throw new Error('this pane does not take mouse input');
  n = Math.max(1, Math.min(30, Math.round(n) || 1));
  x = Math.max(1, Math.min(cap.w || 80, Math.round(x) || 1));
  y = Math.max(1, Math.min(cap.h || 24, Math.round(y) || 1));
  const b = up ? 64 : 65;
  const one = cap.sgr ? `\x1b[<${b};${x};${y}M` : `\x1b[M${String.fromCharCode(32 + b, 32 + x, 32 + y)}`;
  await tmux('send-keys', '-t', target, '-l', '--', one.repeat(n));
}

// ---------- fitting a window to the phone ----------
// A phone in "phone width" mode asks for its own columns/rows while it looks at a
// window: TUIs like Claude Code then redraw for a 45-column screen instead of being
// wrapped. The window's own size comes back when no phone is looking any more.
const fitted = new Map(); // target -> { w, h, by: Set<client>, timer }
async function fitWindow(target, client, cols, rows) {
  await widening.get(target);
  cols = Math.max(20, Math.min(400, Math.round(cols) || 0));
  rows = Math.max(5, Math.min(200, Math.round(rows) || 0));
  let f = fitted.get(target);
  if (!f) {
    const { stdout } = await tmux('display-message', '-p', '-t', target, '#{window_width} #{window_height}');
    const [w, h] = stdout.trim().split(' ').map(Number);
    f = { w, h, by: new Set() };
    fitted.set(target, f);
  }
  clearTimeout(f.timer);
  f.by.add(client);
  await tmux('resize-window', '-t', target, '-x', String(cols), '-y', String(rows));
}
// the phone left: give the window its size back (after a moment, so switching
// between agents or a brief reconnect doesn't make every TUI redraw twice)
function unfitWindow(target, client, delay = 2500) {
  const f = fitted.get(target);
  if (!f || !f.by.delete(client) || f.by.size) return;
  clearTimeout(f.timer);
  f.timer = setTimeout(() => restoreWindow(target), delay);
}
async function restoreWindow(target) {
  await widening.get(target);
  const f = fitted.get(target);
  if (!f || f.by.size) return;
  fitted.delete(target);
  await freeSize(target, f.w, f.h);
}
// back to the old size, then let tmux size it from attached clients again (if any)
async function freeSize(target, w, h) {
  await tmux('resize-window', '-t', target, '-x', String(w), '-y', String(h)).catch(() => {});
  await tmux('set-option', '-w', '-u', '-t', target, 'window-size').catch(() => {});
}
async function restoreAll() {
  for (const [t, f] of fitted) { clearTimeout(f.timer); f.by.clear(); await restoreWindow(t); }
}

// ---------- links the app cut short ----------
// Claude Code shortens a long link in a code block or table to the window's width ("…"),
// so the rest of it isn't in tmux at all. Make the window very wide for a moment, read the
// link from the redrawn screen, and put the size back; the phone's view is held meanwhile.
const WIDE_COLS = 1000;
const widening = new Map(); // target -> promise, settled once its size is back
async function fullLink(watcher, key, found) {
  const { target } = watcher;
  while (widening.has(target)) await widening.get(target);
  let done;
  widening.set(target, new Promise((r) => (done = r)));
  watcher.held = true;
  try {
    const { stdout } = await tmux('display-message', '-p', '-t', target, '#{window_width} #{window_height}');
    const [w, h] = stdout.trim().split(' ').map(Number);
    let url = null;
    try {
      await tmux('resize-window', '-t', target, '-x', String(WIDE_COLS), '-y', String(h));
      // the same answer twice in a row: one capture may catch the app halfway through a redraw
      for (let last = null, end = Date.now() + 2500; !url && Date.now() < end;) {
        await new Promise((r) => setTimeout(r, 100));
        const cap = await capture(target);
        const got = Links.full(Links.find(stripAnsi(cap.ansi), cap.w), key);
        if (got && got === last) url = got;
        last = got;
      }
    } finally {
      found(url);
      if (fitted.has(target)) await tmux('resize-window', '-t', target, '-x', String(w), '-y', String(h)).catch(() => {});
      else await freeSize(target, w, h);
      await new Promise((r) => setTimeout(r, 300)); // the app redraws at its old size
    }
  } finally {
    watcher.held = false;
    widening.delete(target);
    done();
  }
}

// ---------- notifications ----------
// Web Push to every phone that turned notifications on (end-to-end encrypted to the
// phone), plus ntfy if configured.
const push = new PushStore(cfg.pushFile);
async function notify(title, body, target) {
  if (push.subs.length) {
    const res = await push.sendAll({ title, body, t: target });
    for (const r of res) if (r.error) console.warn('[push]', new URL(r.endpoint).host, r.status, r.error);
  }
  if (!cfg.ntfyUrl) return;
  try {
    await fetch(cfg.ntfyUrl, { method: 'POST', headers: { Title: title, Tags: 'robot' }, body });
  } catch (e) {
    console.warn('[ntfy]', e.message);
  }
}

// ---------- pane watchers ----------
// Every tmux window on the machine is watched, so the app's home screen can show
// all agents and notifications fire for any of them. Windows someone is looking at
// are polled fast; the rest slowly.
const clients = new Set(); // every connected phone/browser

const FAST_POLL_MS = Number(process.env.FAST_POLL_MS || 40), FAST_FOR_MS = 1500;
const SETTLE_MS = 1000; // time an app gets to redraw after a resize
class Watcher {
  constructor(target) {
    this.target = target;
    this.subs = new Set();
    this.text = '';
    this.status = 'unknown';
    this.lastChange = Date.now();
    this.dead = false;
    this.loop();
  }
  async loop() {
    if (this.dead) return;
    this.running = true;
    await this.tick().catch(() => {});
    this.running = false;
    if (this.dead) return;
    const fast = this.subs.size && Date.now() < (this.fastUntil || 0);
    this.timer = setTimeout(() => this.loop(), fast ? FAST_POLL_MS : this.subs.size ? cfg.pollMs : cfg.bgPollMs);
  }
  // input just went in (a swipe, a key, a message): show the app's reaction right away,
  // capturing every FAST_POLL_MS for a moment instead of waiting for the next poll
  kick() {
    this.fastUntil = Date.now() + FAST_FOR_MS;
    if (this.running || this.dead) return; // the running tick reschedules itself fast
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.loop(), 10);
  }
  stop() {
    this.dead = true;
    clearTimeout(this.timer);
  }
  async tick() {
    if (this.held) return; // see fullLink
    let cap;
    try {
      cap = await capture(this.target);
    } catch {
      this.setStatus('gone');
      return;
    }
    if (this.held) return;
    const { text } = cap;
    const now = Date.now();
    const first = this.status === 'unknown';
    if (this.cap && (cap.w !== this.cap.w || cap.h !== this.cap.h)) this.settleUntil = now + SETTLE_MS;
    if (cap.ansi !== this.cap?.ansi || cap.w !== this.cap?.w || cap.h !== this.cap?.h || cap.mouse !== this.cap?.mouse) {
      this.cap = cap;
      this.text = text;
      this.choices = choices(text);
      this.broadcast(this.paneMsg());
      overviewSoon();
    } else if (cap.cx !== this.cap.cx || cap.cy !== this.cap.cy || cap.cur !== this.cap.cur) {
      // only the cursor moved (←/→ in a prompt)
      this.cap = cap;
      this.broadcast(this.paneMsg());
    }
    // resized: the app is redrawing, so a dialog missing from this capture isn't answered
    if (this.status === 'waiting' && now < (this.settleUntil || 0)) return;
    // "activity" ignores blinking glyphs (Claude Code blinks ● on a tool call waiting for permission)
    const act = activity(text);
    if (act !== this.act) {
      this.act = act;
      this.lastChange = now;
      // the very first capture isn't "activity"
      // and neither is a timer or the menu cursor moving in the dialog we're waiting on
      const dialog = strongPrompt(text) ? dialogKey(text) : null;
      if (!first && !(this.status === 'waiting' && dialog && dialog === this.dialog)) this.setStatus('working');
      this.dialog = dialog;
    }
    // a dialog footer that stays up for PROMPT_MS is an answer we're waiting for, quiet or not
    if (strongPrompt(text)) this.promptSince ??= now;
    else this.promptSince = null;
    if (first || now - this.lastChange >= cfg.idleMs || now - (this.promptSince ?? Infinity) >= cfg.promptMs) {
      this.setStatus(classify(text, cfg.detect));
    }
  }
  paneMsg() {
    const c = this.cap || { ansi: '', w: 0, h: 0 };
    return { type: 'pane', target: this.target, text: c.ansi, ansi: true, w: c.w, h: c.h, cx: c.cx, cy: c.cy, cur: c.cur, alt: c.alt, mouse: c.mouse, choices: this.choices || [] };
  }
  setStatus(s) {
    if (s === this.status) return;
    const prev = this.status;
    this.status = s;
    this.broadcast({ type: 'status', target: this.target, status: s });
    overviewSoon(true);
    if (prev === 'working' && (s === 'waiting' || (s === 'idle' && cfg.notifyIdle))) {
      const name = targetList.find((t) => t.id === this.target)?.name || this.target;
      notify(`${cfg.name} · ${name} ${s === 'waiting' ? 'needs you' : 'is idle'}`, summary(this.text, s) || s, this.target);
    }
  }
  broadcast(msg) {
    const data = JSON.stringify(msg);
    for (const ws of this.subs) if (ws.readyState === 1) ws.send(data);
  }
}
const watchers = new Map();
let targetList = [];

// tmux re-evaluates automatic names only when a pane prints something, and an idle
// Claude prints nothing; apply the name ourselves (and keep automatic-rename on, so it
// keeps following what runs there). Windows renamed by hand have it off: left alone.
async function applyAutoNames(list) {
  if (!cfg.autoRename) return list;
  for (const t of list) {
    if (!t.auto || !t.autoName || t.autoName === t.name) continue;
    try {
      await tmux('rename-window', '-t', t.id, t.autoName, ';', 'set-option', '-w', '-t', t.id, 'automatic-rename', 'on');
      t.name = t.autoName;
    } catch {}
  }
  return list;
}

async function syncTargets() {
  const list = (await applyAutoNames(await listTargets())).map(({ id, name, cmd }) => ({ id, name, cmd }));
  const ids = new Set(list.map((t) => t.id));
  let changed = list.length !== targetList.length || list.some((t, i) => JSON.stringify(t) !== JSON.stringify(targetList[i]));
  for (const t of list) if (!watchers.has(t.id)) watchers.set(t.id, new Watcher(t.id));
  for (const [id, w] of watchers) {
    if (!ids.has(id)) {
      w.stop();
      watchers.delete(id);
      changed = true;
    }
  }
  targetList = list;
  if (changed) overviewSoon(true);
}

// AGENT_CMD: what a new window can start, several commands separated by ";" (the first is the default)
const agentCmds = [...new Set((process.env.AGENT_CMD || '').split(';').map((c) => c.trim()).filter(Boolean))];

function overview() {
  return {
    type: 'overview',
    name: cfg.name,
    targets: targetList.map((t) => {
      const w = watchers.get(t.id);
      return { ...t, status: w?.status || 'unknown', last: w ? summary(w.text, w.status) : '' };
    }),
  };
}
// coalesce: status changes go out within 150ms, plain output changes at most once a second
let ovTimer = null, ovUrgent = false;
function overviewSoon(urgent = false) {
  if (!clients.size) return;
  if (urgent && !ovUrgent && ovTimer) { clearTimeout(ovTimer); ovTimer = null; }
  ovUrgent ||= urgent;
  if (ovTimer) return;
  ovTimer = setTimeout(() => {
    ovTimer = null; ovUrgent = false;
    const data = JSON.stringify(overview());
    for (const ws of clients) if (ws.readyState === 1) ws.send(data);
  }, urgent ? 150 : 1000);
}

// ---------- Chrome screencast ----------
class Browser {
  constructor() {
    this.browser = null;
    this.page = null;
    this.cdp = null;
    this.viewers = new Set();
    this.meta = { deviceWidth: 0, deviceHeight: 0 };
    this.connecting = null;
  }
  get connected() {
    return !!this.browser?.connected;
  }
  async connect() {
    if (this.connected) return;
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      this.browser = await puppeteer.connect({ browserURL: cfg.chromeUrl, defaultViewport: null });
      this.browser.on('disconnected', () => {
        this.browser = this.page = this.cdp = null;
        this.send({ type: 'browser', connected: false });
      });
      const tabsChanged = () => this.sendTabs().catch(() => {});
      this.browser.on('targetcreated', tabsChanged);
      this.browser.on('targetchanged', tabsChanged);
      this.browser.on('targetdestroyed', async (t) => {
        if (this.page && t === this.page.target()) {
          this.page = this.cdp = null;
          await this.selectTab(0).catch(() => {});
        }
        tabsChanged();
      });
      const pages = await this.pages();
      if (!pages.length) await this.browser.newPage();
      await this.selectTab(0);
    })();
    try {
      await this.connecting;
    } finally {
      this.connecting = null;
    }
  }
  async pages() {
    const pages = await this.browser.pages();
    return pages.filter((p) => !p.url().startsWith('devtools://'));
  }
  async selectTab(index) {
    const pages = await this.pages();
    const page = pages[index] || pages[0];
    if (!page) return;
    await this.stopCast();
    this.page = page;
    this.cdp = await page.createCDPSession();
    this.cdp.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
      this.meta = metadata;
      this.cdp?.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
      const head = { type: 'frame', w: metadata.deviceWidth, h: metadata.deviceHeight };
      let json = null, bytes = null;
      for (const ws of this.viewers) {
        // drop frames for slow phones instead of queueing them
        if (ws.readyState !== 1 || ws.bufferedAmount > 1_500_000) continue;
        if (ws.sendFrame) ws.sendFrame(head, (bytes ??= Buffer.from(data, 'base64'))); // relay: raw JPEG bytes
        else ws.send((json ??= JSON.stringify({ ...head, data })));
      }
    });
    await page.bringToFront().catch(() => {});
    if (this.viewers.size) await this.startCast();
    await this.sendTabs();
  }
  async startCast() {
    if (!this.cdp) return;
    await this.cdp.send('Page.startScreencast', {
      format: 'jpeg',
      quality: cfg.jpegQuality,
      maxWidth: cfg.maxWidth,
      maxHeight: cfg.maxHeight,
      everyNthFrame: 1,
    });
  }
  async stopCast() {
    if (this.cdp) {
      await this.cdp.send('Page.stopScreencast').catch(() => {});
      await this.cdp.detach().catch(() => {});
    }
  }
  async addViewer(ws) {
    this.viewers.add(ws);
    try {
      await this.connect();
      this.send({ type: 'browser', connected: true });
      if (this.viewers.size === 1) await this.startCast();
      else await this.sendTabs();
    } catch (e) {
      ws.send(JSON.stringify({ type: 'browser', connected: false, error: `Chrome not reachable at ${cfg.chromeUrl}: ${e.message}` }));
    }
  }
  async removeViewer(ws) {
    this.viewers.delete(ws);
    if (!this.viewers.size && this.cdp) await this.cdp.send('Page.stopScreencast').catch(() => {});
  }
  async sendTabs() {
    if (!this.connected) return;
    const pages = await this.pages();
    const tabs = await Promise.all(
      pages.map(async (p) => ({ title: await p.title().catch(() => ''), url: p.url() }))
    );
    this.send({ type: 'tabs', tabs, current: pages.indexOf(this.page) });
  }
  send(msg) {
    const data = JSON.stringify(msg);
    for (const ws of this.viewers) if (ws.readyState === 1) ws.send(data);
  }
  // phone sends x/y as 0..1 of the frame, we map to CSS pixels
  xy(m) {
    return {
      x: Math.max(0, Math.min(1, +m.x || 0)) * this.meta.deviceWidth,
      y: Math.max(0, Math.min(1, +m.y || 0)) * this.meta.deviceHeight,
    };
  }
  async input(m) {
    if (!this.cdp || !this.page) throw new Error('browser not connected');
    const c = this.cdp;
    switch (m.type) {
      case 'tap': {
        const { x, y } = this.xy(m);
        await c.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
        await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
        await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
        break;
      }
      case 'scroll': {
        const { x, y } = this.xy(m);
        await c.send('Input.dispatchMouseEvent', {
          type: 'mouseWheel', x, y, deltaX: +m.dx || 0, deltaY: +m.dy || 0,
        });
        break;
      }
      case 'btext':
        await c.send('Input.insertText', { text: String(m.text || '') });
        break;
      case 'bkey': {
        const keys = new Set(['Enter', 'Backspace', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
        if (!keys.has(m.key)) throw new Error('key not allowed');
        await this.page.keyboard.press(m.key);
        break;
      }
      case 'nav': {
        let url = String(m.url || '').trim();
        if (!url) return;
        if (!/^[a-z][\w+.-]*:/i.test(url)) {
          url = /\s/.test(url) || !url.includes('.')
            ? `https://www.google.com/search?q=${encodeURIComponent(url)}`
            : `https://${url}`;
        }
        this.page.goto(url, { timeout: 30000 }).catch(() => {});
        break;
      }
      case 'back': this.page.goBack().catch(() => {}); break;
      case 'forward': this.page.goForward().catch(() => {}); break;
      case 'reload': this.page.reload().catch(() => {}); break;
      case 'tab': await this.selectTab(Number(m.index) || 0); break;
      case 'newtab': {
        const p = await this.browser.newPage();
        const pages = await this.pages();
        await this.selectTab(pages.indexOf(p));
        break;
      }
      default:
        throw new Error(`unknown browser message ${m.type}`);
    }
  }
}
const chrome = new Browser();

// ---------- HTTP (static UI) ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png' };
const publicDir = path.join(__dirname, 'public');

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  let file = path.normalize(path.join(publicDir, url.pathname === '/' ? 'index.html' : url.pathname));
  if (!file.startsWith(publicDir)) {
    res.writeHead(403).end();
    return;
  }
  fs.readFile(file, (err, buf) => {
    if (err) {
      res.writeHead(404).end('not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
});

// ---------- WebSocket ----------
const safeEqual = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname !== '/ws' || (cfg.token && !safeEqual(url.searchParams.get('token') || '', cfg.token))) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws));
});

wss.on('connection', (ws) => handleClient(ws));

// one phone/browser connection: a local WebSocket, or a VirtualSocket from the relay
function handleClient(ws) {
  let current = null; // Watcher this client is looking at
  const uploads = new Map(); // images arriving in chunks
  const reply = (m) => ws.readyState === 1 && ws.send(JSON.stringify(m));
  const fail = (e) => reply({ type: 'error', message: e.message || String(e) });
  clients.add(ws);
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));

  const unsubscribe = () => {
    if (current) unfitWindow(current.target, ws);
    current?.subs.delete(ws);
    current = null;
  };
  const subscribe = async (target) => {
    if (!validTarget(target)) throw new Error('bad target');
    if (!watchers.has(target)) await syncTargets();
    const w = watchers.get(target);
    if (!w) throw new Error(`no tmux window ${target}`);
    unsubscribe();
    current = w;
    w.subs.add(ws);
    if (!w.cap) await w.tick().catch(() => {});
    reply(w.paneMsg());
    reply({ type: 'status', target, status: w.status });
  };

  reply({ type: 'hello', name: cfg.name, session: cfg.session, agentCmd: agentCmds.length > 0, agentCmds });
  reply(overview());

  ws.on('message', async (raw) => {
    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    try {
      switch (m.type) {
        case 'subscribe': await subscribe(m.target); break;
        case 'unsubscribe': unsubscribe(); break;
        case 'overview': await syncTargets(); reply(overview()); break;
        case 'send':
          if (!current) throw new Error('open an agent first');
          current.kick();
          await sendText(current.target, String(m.text ?? ''), m.enter !== false);
          current.kick();
          break;
        case 'key':
          if (!current) throw new Error('open an agent first');
          for (const k of [].concat(m.keys || m.key)) await sendKey(current.target, k);
          current.kick();
          break;
        case 'wheel': // { up: bool, n: ticks, x, y: 1-based cell }
          if (!current) throw new Error('open an agent first');
          await sendWheel(current.target, current.cap, !!m.up, m.n, m.x, m.y);
          current.kick();
          break;
        case 'resize': // { cols, rows } while viewing, or { cols: 0 } to give the window its size back
          if (!current) throw new Error('open an agent first');
          if (m.cols) await fitWindow(current.target, ws, m.cols, m.rows);
          else unfitWindow(current.target, ws, 0);
          await current.tick().catch(() => {});
          current.kick(); // that capture may be halfway through the app's redraw
          break;
        case 'fulllink': { // { id, url, i, n }: see Links.key → { type: 'fulllink', id, url or null }
          if (!current) throw new Error('open an agent first');
          if (typeof m.url !== 'string' || !/^https?:\/\//i.test(m.url)) throw new Error('bad link');
          await fullLink(current, { url: m.url, i: Number(m.i), n: Number(m.n) }, (url) => reply({ type: 'fulllink', id: m.id, url }));
          break;
        }
        case 'copytext': // { id } → { type: 'copytext', id, messages (newest first), screen, alt }
          if (!current) throw new Error('open an agent first');
          reply({ type: 'copytext', id: m.id, ...(await copyText(current.target)) });
          break;
        case 'newwindow': { // { name, startAgent, cmd }: cmd is one of agentCmds, else the first
          // no name: tmux names it after what runs there (the Claude session, see setupAutoRename)
          const name = cleanName(m.name);
          const dir = process.env.AGENT_DIR || process.env.HOME || '/';
          // the session may have been closed since startup (last window exited): recreate it,
          // and then its own first window is the new window (else every tap made two)
          let id = await ensureSession();
          if (id) {
            if (name) await tmux('rename-window', '-t', id, name);
          } else {
            const { stdout } = await tmux('new-window', '-P', '-F', '#{session_name}:#{window_index}', '-t', `${cfg.session}:`, ...(name ? ['-n', name] : []), '-c', dir);
            id = stdout.trim();
          }
          if (m.startAgent && agentCmds.length) await sendText(id, agentCmds.includes(m.cmd) ? m.cmd : agentCmds[0], true);
          await syncTargets();
          await subscribe(id);
          break;
        }
        case 'upload': { // { id, i, n, ext, data: base64 } → { type: 'uploaded', id, path }
          const file = receiveUpload(uploads, m);
          if (file) { console.log(`[upload] ${file}`); reply({ type: 'uploaded', id: m.id, path: file }); }
          break;
        }
        case 'renamewindow': { // { target, name }; empty name = automatic again
          if (!validTarget(m.target)) throw new Error('bad target');
          const name = cleanName(m.name);
          if (name) await tmux('rename-window', '-t', m.target, name);
          else await tmux('set-option', '-w', '-t', m.target, 'automatic-rename', 'on');
          await syncTargets();
          break;
        }
        case 'killwindow': {
          if (!validTarget(m.target)) throw new Error('bad target');
          await tmux('kill-window', '-t', m.target);
          if (current?.target === m.target) unsubscribe();
          await syncTargets();
          break;
        }
        case 'push-sub': // { sub: PushSubscription JSON, vapid: private JWK, sender: app origin, mid }
          push.add(m);
          console.log(`[push] subscription from ${new URL(m.sub.endpoint).host} (app at ${m.sender}); ${push.subs.length} on file`);
          reply({ type: 'push-ok', subs: push.subs.length });
          break;
        case 'push-unsub':
          push.remove(String(m.endpoint || ''));
          break;
        case 'browser':
          if (m.on) await chrome.addViewer(ws);
          else await chrome.removeViewer(ws);
          break;
        default:
          await chrome.input(m);
      }
    } catch (e) {
      fail(e);
    }
  });

  ws.on('close', () => {
    clients.delete(ws);
    unsubscribe();
    chrome.removeViewer(ws);
  });
}

// keep connections alive through proxies (tailscale serve) and drop dead phones
setInterval(() => {
  for (const ws of clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 25000);

// ---------- start ----------
// give fitted windows their size back when the bridge stops (systemctl restart, Ctrl-C)
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.once(sig, async () => {
    await Promise.race([restoreAll(), new Promise((r) => setTimeout(r, 2000))]);
    process.exit(0);
  });
}

await ensureSession();
await setupAutoRename();
await syncTargets();
setInterval(() => syncTargets().catch(() => {}), 3000);

if (cfg.localHttp) {
  server.listen(cfg.port, cfg.host, () => {
    console.log(`[bridge] ${cfg.name} listening on http://${cfg.host}:${cfg.port}  (tmux session "${cfg.session}", chrome ${cfg.chromeUrl})`);
  });
}
if (cfg.relayUrl) {
  if (!cfg.pairSecret) console.error('[relay] RELAY_URL is set but PAIR_SECRET is empty; not connecting');
  else startRelay().catch((e) => console.error('[relay]', e));
}

// ---------- cloud relay client ----------
// The bridge keeps one outbound WebSocket to the relay. Each phone in the room shows
// up as a VirtualSocket that behaves like a local `ws` connection, so handleClient()
// doesn't care where a phone came from. Everything is sealed with the pairing key.
async function startRelay() {
  const { room, key } = await E2E.derive(cfg.pairSecret);
  const phones = new Map(); // relay client id -> VirtualSocket
  const seen = new Map(); // replay protection: message nonce -> time
  const REPLAY_WINDOW = 120_000;
  let rws = null, retry = 0, pingTimer = null;

  const rawSend = (id, ct) => {
    if (!rws || rws.readyState !== 1) return;
    const idb = Buffer.from(id);
    rws.send(Buffer.concat([Buffer.from([idb.length]), idb, Buffer.from(ct)]));
  };

  class VirtualSocket extends EventEmitter {
    constructor(id) {
      super();
      this.id = id;
      this.readyState = 1;
      this.q = Promise.resolve(); // keep encrypted messages in order
    }
    get bufferedAmount() { return rws?.bufferedAmount || 0; }
    push(header, body) {
      if (this.readyState !== 1) return;
      this.q = this.q.then(() => E2E.seal(key, 'a2c', header, body)).then((ct) => rawSend(this.id, ct)).catch(() => {});
    }
    send(str) { this.push(str); }
    sendFrame(head, bytes) { this.push(head, bytes); }
    ping() { this.emit('pong'); } // liveness is handled by the relay connection
    terminate() { this.drop(); }
    close() { this.drop(); }
    drop() {
      if (this.readyState !== 1) return;
      this.readyState = 3;
      phones.delete(this.id);
      this.emit('close');
    }
  }
  const phone = (id) => {
    let v = phones.get(id);
    if (!v) {
      v = new VirtualSocket(id);
      phones.set(id, v);
      handleClient(v);
    }
    return v;
  };

  const connect = () => {
    const u = new URL('/ws/agent', cfg.relayUrl.replace(/^http/, 'ws'));
    u.searchParams.set('room', room);
    if (cfg.relayKey) u.searchParams.set('key', cfg.relayKey);
    const ws = (rws = new WebSocket(u, { perMessageDeflate: false }));
    ws.on('open', () => {
      retry = 0;
      console.log(`[relay] connected to ${u.origin} (room ${room.slice(0, 6)}…)`);
      clearInterval(pingTimer);
      pingTimer = setInterval(() => ws.readyState === 1 && ws.send('ping'), 25000);
    });
    ws.on('message', async (data, isBinary) => {
      if (!isBinary) {
        let m;
        try { m = JSON.parse(String(data)); } catch { return; } // "pong"
        if (m.sys === 'join') { console.log(`[relay] phone ${m.id} joined (${phones.size + 1} connected)`); phone(m.id); }
        if (m.sys === 'leave') { phones.get(m.id)?.drop(); console.log(`[relay] phone ${m.id} left (${phones.size} connected)`); }
        return;
      }
      const n = data[0];
      const id = data.subarray(1, 1 + n).toString();
      let header;
      try {
        ({ header } = await E2E.open(key, 'c2a', data.subarray(1 + n)));
      } catch {
        return; // not from someone holding the pairing secret
      }
      // reject replays of old commands by the relay or anyone in between
      const now = Date.now();
      if (typeof header._t !== 'number' || Math.abs(now - header._t) > REPLAY_WINDOW || !header._n || seen.has(header._n)) {
        phone(id).send(JSON.stringify({ type: 'error', message: 'Rejected a stale or repeated message (check the phone clock)' }));
        return;
      }
      seen.set(header._n, now);
      if (seen.size > 5000) for (const [k, t] of seen) if (now - t > REPLAY_WINDOW) seen.delete(k);
      phone(id).emit('message', JSON.stringify(header));
    });
    ws.on('close', (code, reason) => {
      clearInterval(pingTimer);
      for (const v of [...phones.values()]) v.drop();
      if (rws !== ws) return;
      const wait = Math.min(30000, 1000 * 2 ** retry++);
      console.warn(`[relay] disconnected (${code} ${reason || ''}); retrying in ${wait / 1000}s`);
      setTimeout(connect, wait);
    });
    ws.on('error', (e) => console.warn('[relay]', e.message));
  };
  connect();
}
