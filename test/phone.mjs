// A scriptable "phone": connects to a relay like the PWA does (same e2e.js),
// so tests and smoke checks can drive a real bridge without a browser.
//
//   const p = await Phone.connect({ relay, secret, key });
//   p.send({ type: 'subscribe', target: 'agent:0' });
//   const msg = await p.next((m) => m.type === 'pane');
import crypto from 'node:crypto';
import WebSocket from 'ws';

if (!globalThis.crypto?.subtle) globalThis.crypto = crypto.webcrypto;
await import('../public/e2e.js');
const { E2E } = globalThis;

export class Phone {
  static async connect({ relay, secret, key = '', timeout = 15000 }) {
    const p = new Phone();
    const { room, key: aes } = await E2E.derive(secret);
    p.aes = aes;
    p.room = room;
    const u = new URL('/ws/client', relay.replace(/^http/, 'ws'));
    u.searchParams.set('room', room);
    if (key) u.searchParams.set('key', key);
    p.ws = new WebSocket(u);
    p.ws.binaryType = 'nodebuffer';
    p.msgs = [];
    p.waiters = [];
    p.agentOnline = null;
    p.ws.on('message', async (data, isBinary) => {
      if (!isBinary) {
        let m;
        try { m = JSON.parse(String(data)); } catch { return; }
        if (m.sys === 'agent') p.deliver({ type: '_agent', online: m.online });
        return;
      }
      try {
        const { header, body } = await E2E.open(p.aes, 'a2c', data);
        const m = typeof header === 'string' ? JSON.parse(header) : header;
        if (body) m._body = body;
        p.deliver(m);
      } catch {
        p.deliver({ type: '_undecryptable' });
      }
    });
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('relay connect timeout')), timeout);
      p.ws.once('open', () => { clearTimeout(t); res(); });
      p.ws.once('unexpected-response', (_req, r) => { clearTimeout(t); rej(new Error(`relay said ${r.statusCode}`)); });
      p.ws.once('error', (e) => { clearTimeout(t); rej(e); });
    });
    return p;
  }

  deliver(m) {
    if (m.type === '_agent') this.agentOnline = m.online;
    this.msgs.push(m);
    for (const w of [...this.waiters]) if (w.pred(m)) { this.waiters.splice(this.waiters.indexOf(w), 1); w.res(m); }
  }

  // resolves with the first message (already received or future) matching pred
  next(pred = () => true, timeout = 15000) {
    const i = this.msgs.findIndex(pred);
    if (i >= 0) return Promise.resolve(this.msgs.splice(i, 1)[0]);
    return new Promise((res, rej) => {
      const w = { pred, res: (m) => { clearTimeout(t); this.msgs.splice(this.msgs.indexOf(m), 1); res(m); } };
      const t = setTimeout(() => { this.waiters.splice(this.waiters.indexOf(w), 1); rej(new Error('timeout waiting for message')); }, timeout);
      this.waiters.push(w);
    });
  }

  async send(msg, { t = Date.now(), n = crypto.randomUUID() } = {}) {
    const ct = await E2E.seal(this.aes, 'c2a', { ...msg, _t: t, _n: n });
    this.ws.send(ct);
    return ct;
  }

  sendRaw(bytes) { this.ws.send(bytes); }

  close() { this.ws.close(); }
}

// CLI smoke check: node test/phone.mjs  (reads ~/.config/tmux-agent-bridge/env)
if (import.meta.url === `file://${process.argv[1]}`) {
  const fs = await import('node:fs');
  const env = Object.fromEntries(
    fs.readFileSync(`${process.env.HOME}/.config/tmux-agent-bridge/env`, 'utf8')
      .split('\n').filter((l) => /^\w+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])
  );
  const p = await Phone.connect({ relay: env.RELAY_URL, secret: env.PAIR_SECRET, key: env.RELAY_KEY });
  const hello = await p.next((m) => m.type === 'hello');
  const ov = await p.next((m) => m.type === 'overview');
  console.log(`relay ok, agent online, machine "${hello.name}"`);
  for (const t of ov.targets) console.log(`  ${t.id.padEnd(16)} ${t.status.padEnd(8)} ${t.cmd.padEnd(8)} ${t.last.slice(0, 70)}`);
  p.close();
}
