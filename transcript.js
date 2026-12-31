// The whole text of an agent's recent messages, for copying on the phone.
//
// Claude Code is a full-screen app: tmux has only the rows on screen, broken at the
// window's width, so a long answer can't be selected there. Claude Code also writes the
// conversation to disk: sessions/<pid>.json names the session a process runs, and
// projects/<dir>/<session>.jsonl holds its messages.
import fs from 'node:fs/promises';
import path from 'node:path';

const TAIL = 8 * 1024 * 1024; // read at most this much from the end of a transcript
const MAX_MESSAGES = 40;
const MAX_BYTES = 500 * 1024; // all messages together: a relay frame is capped at 1 MB
const MAX_CHARS = 160_000; // one message (Thai is 3 bytes a character)

// commands, notifications and reminders are stored as user messages too
const NOT_TYPED = /^\s*(?:<(?:command-|local-command|task-notification|system-reminder|bash-)|\[Request interrupted)/;

// transcript lines → [{ who: 'agent' | 'you', text, cut? }], newest first
export function messages(jsonl) {
  const out = [];
  let bytes = 0;
  const lines = jsonl.split('\n');
  for (let i = lines.length - 1; i >= 0 && out.length < MAX_MESSAGES; i--) {
    let e;
    try { e = JSON.parse(lines[i]); } catch { continue; } // blank, or cut by TAIL
    if ((e?.type !== 'user' && e?.type !== 'assistant') || e.isMeta || e.isSidechain || e.isCompactSummary) continue;
    if (e.origin?.kind && e.origin.kind !== 'human') continue;
    const c = e.message?.content;
    let text = (typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b) => b?.type === 'text').map((b) => b.text).join('\n\n') : '').trim();
    if (!text || (e.type === 'user' && NOT_TYPED.test(text))) continue;
    const m = { who: e.type === 'user' ? 'you' : 'agent', text };
    if (text.length > MAX_CHARS) { m.text = text.slice(0, MAX_CHARS); m.cut = true; }
    bytes += Buffer.byteLength(JSON.stringify(m));
    if (bytes > MAX_BYTES && out.length) break;
    out.push(m);
  }
  return out;
}

// how many parents up from pid is `ancestor`? -1: not one of them
async function depth(pid, ancestor) {
  for (let n = 0; pid > 1 && n < 30; n++) {
    if (pid === ancestor) return n;
    const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8').catch(() => '');
    pid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]) || 0; // "pid (name) state ppid …"
  }
  return -1;
}

// the Claude Code session running in a pane (the outermost, if it started others)
async function sessionOf(panePid, dir) {
  let best = null;
  for (const f of await fs.readdir(path.join(dir, 'sessions')).catch(() => [])) {
    if (!/^\d+\.json$/.test(f)) continue;
    const n = await depth(parseInt(f, 10), panePid);
    if (n < 0 || (best && best.n <= n)) continue;
    try {
      const id = JSON.parse(await fs.readFile(path.join(dir, 'sessions', f), 'utf8')).sessionId;
      if (/^[\w-]+$/.test(id)) best = { n, id };
    } catch {}
  }
  return best?.id;
}

export async function paneMessages(panePid, dir) {
  const id = await sessionOf(panePid, dir);
  if (!id) return [];
  // the project folder follows the session's working directory, which may change: look in all
  const root = path.join(dir, 'projects');
  let file = null;
  for (const p of await fs.readdir(root).catch(() => [])) {
    const f = path.join(root, p, `${id}.jsonl`);
    const st = await fs.stat(f).catch(() => null);
    if (st && (!file || st.mtimeMs > file.at)) file = { f, at: st.mtimeMs, size: st.size };
  }
  if (!file) return [];
  const h = await fs.open(file.f);
  try {
    const len = Math.min(TAIL, file.size), buf = Buffer.alloc(len);
    const { bytesRead } = await h.read(buf, 0, len, file.size - len);
    return messages(buf.toString('utf8', 0, bytesRead));
  } finally {
    await h.close();
  }
}
