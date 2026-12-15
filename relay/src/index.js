// Cloudflare Worker: serves the PWA and relays end-to-end encrypted traffic
// between phones and machines. One Durable Object ("room") per machine.
//
// It never sees plaintext: rooms are named by a hash derived from the pairing
// secret, and every binary message is AES-GCM ciphertext it can't open.
//
//   machine bridge ──wss /ws/agent?room=R──┐
//                                          ├── Room R (Durable Object) forwards bytes
//   phone app      ──wss /ws/client?room=R─┘
//
// Wire format (binary frames):
//   phone   → relay : ciphertext
//   relay   → agent : [idLen u8][client id][ciphertext]
//   agent   → relay : [idLen u8][client id][ciphertext]
//   relay   → phone : ciphertext
// Text frames are only relay control messages ({sys: ...}) and "ping"/"pong".

const enc = new TextEncoder();
const dec = new TextDecoder();

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/ws/agent' || url.pathname === '/ws/client') {
      if (req.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
      if (env.RELAY_KEY && !timingSafeEqual(url.searchParams.get('key') || '', env.RELAY_KEY)) {
        return new Response('bad relay key', { status: 401 });
      }
      const room = url.searchParams.get('room') || '';
      if (!/^[0-9a-f]{32}$/.test(room)) return new Response('bad room', { status: 400 });
      return env.ROOMS.get(env.ROOMS.idFromName(room)).fetch(req);
    }
    if (url.pathname === '/health') return new Response('ok');
    return env.ASSETS.fetch(req);
  },
};

function timingSafeEqual(a, b) {
  const x = enc.encode(a), y = enc.encode(b);
  if (x.length !== y.length) return false;
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}

export class Room {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    // answered by the runtime without waking the object
    state.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  agent(except) {
    return this.state.getWebSockets('agent').find((w) => w !== except && w.readyState === 1);
  }
  phones(except) {
    return this.state.getWebSockets('client').filter((w) => w !== except && w.readyState === 1);
  }
  static sys(ws, msg) {
    try { ws.send(JSON.stringify({ sys: msg.sys, ...msg })); } catch {}
  }

  async fetch(req) {
    const role = new URL(req.url).pathname === '/ws/agent' ? 'agent' : 'client';
    const [clientEnd, server] = Object.values(new WebSocketPair());

    if (role === 'agent') {
      // a machine reconnecting replaces its old connection
      for (const old of this.state.getWebSockets('agent')) {
        try { old.close(4000, 'replaced by a new connection'); } catch {}
      }
      this.state.acceptWebSocket(server, ['agent']);
      server.serializeAttachment({ role });
      // tell the machine who is already here, and the phones that it's back
      for (const p of this.phones()) Room.sys(server, { sys: 'join', id: p.deserializeAttachment().id });
      for (const p of this.phones()) Room.sys(p, { sys: 'agent', online: true });
    } else {
      const id = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
      this.state.acceptWebSocket(server, ['client', `c:${id}`]);
      server.serializeAttachment({ role, id });
      const agent = this.agent();
      Room.sys(server, { sys: 'agent', online: !!agent });
      if (agent) Room.sys(agent, { sys: 'join', id });
    }
    return new Response(null, { status: 101, webSocket: clientEnd });
  }

  async webSocketMessage(ws, msg) {
    if (typeof msg === 'string') return; // only "ping", handled by auto-response
    const u = new Uint8Array(msg);
    const { role, id } = ws.deserializeAttachment() || {};
    if (role === 'agent') {
      const n = u[0];
      const to = dec.decode(u.subarray(1, 1 + n));
      const phone = this.state.getWebSockets(`c:${to}`)[0];
      if (phone) try { phone.send(u.subarray(1 + n)); } catch {}
    } else {
      const agent = this.agent();
      if (!agent) return;
      const idb = enc.encode(id);
      const out = new Uint8Array(1 + idb.length + u.length);
      out[0] = idb.length;
      out.set(idb, 1);
      out.set(u, 1 + idb.length);
      try { agent.send(out); } catch {}
    }
  }

  async webSocketClose(ws, code) {
    this.gone(ws);
    try { ws.close(code === 1005 || code === 1006 ? 1000 : code, 'bye'); } catch {}
  }
  async webSocketError(ws) {
    this.gone(ws);
  }
  gone(ws) {
    const { role, id } = ws.deserializeAttachment() || {};
    if (role === 'agent') {
      if (!this.agent(ws)) for (const p of this.phones()) Room.sys(p, { sys: 'agent', online: false });
    } else {
      const agent = this.agent();
      if (agent) Room.sys(agent, { sys: 'leave', id });
    }
  }
}
