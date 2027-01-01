// tmux-agent-bridge PWA: one app, many machines, many agents. No build step.
(() => {
  const $ = (s) => document.querySelector(s);
  const el = (tag, props = {}, ...kids) => {
    const e = Object.assign(document.createElement(tag), props);
    for (const k of kids) if (k != null) e.append(k);
    return e;
  };
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
  };
  function toast(text, ms = 2500) {
    const t = $('#toast');
    t.textContent = text;
    t.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => (t.hidden = true), ms);
  }
  const STATUS_LABEL = { working: 'working', waiting: 'needs you', idle: 'idle', gone: 'gone', offline: 'offline', unknown: '…' };
  const RANK = { waiting: 0, working: 1, idle: 2, unknown: 3, gone: 4 };

  // ---------- machines ----------
  // direct: { id, name, url, token }            url = origin of that machine's bridge
  // relay:  { id, name, relay, secret, key }     via the cloud relay, end-to-end encrypted
  let machines = store.get('machines', []);
  const FIELDS = ['id', 'name', 'url', 'token', 'relay', 'secret', 'key'];
  const plain = (list) => list.map((m) => Object.fromEntries(FIELDS.filter((f) => m[f]).map((f) => [f, m[f]])));
  // The list shared with this person's other devices (see "one list" below), or null:
  //   { secret, key, base }   base = the shared list as this app last saw it
  let shared = store.get('shared', null);
  // written together: base only means something next to the list it was merged into
  const storeMachines = () => { store.set('machines', plain(machines)); store.set('shared', shared); };
  const saveMachines = () => { storeMachines(); syncSoon(); };
  const newId = () => Math.random().toString(36).slice(2, 10);

  // links printed by install.sh:
  //   relay:  https://<relay>/#pair=<secret>[&k=<relay key>]
  //   direct: https://<machine>/#token=<token>
  function parseLink(link) {
    try {
      const u = new URL(link.trim());
      const p = new URLSearchParams(u.hash.slice(1));
      if (p.get('pair')) return { relay: u.origin, secret: p.get('pair'), key: p.get('k') || '' };
      return { url: u.origin, token: p.get('token') || u.searchParams.get('token') || '' };
    } catch {
      return null;
    }
  }
  function upsertMachine(info) {
    const { name = '' } = info;
    let m;
    if (info.secret) {
      m = machines.find((x) => x.secret === info.secret);
      if (!m) machines.push((m = { id: newId(), name }));
      Object.assign(m, { relay: info.relay.replace(/\/+$/, ''), secret: info.secret, key: info.key || '' });
    } else {
      const url = info.url.replace(/\/+$/, '');
      m = machines.find((x) => x.url === url);
      if (!m) machines.push((m = { id: newId(), url, name }));
      if (info.token) m.token = info.token;
    }
    if (name) m.name = name;
    saveMachines();
    return m;
  }

  // ---------- one list on all devices ----------
  // The relay keeps one encrypted copy of the machine list. A sync link opens it:
  //   https://<relay>/#sync=<secret>[&k=<relay key>]
  // Room id and AES key come from the secret like for a machine, so the relay can't read it.
  // Every device merges its own changes since `base` into the shared copy.
  function parseSyncLink(link) {
    try {
      const u = new URL(link.trim());
      const p = new URLSearchParams(u.hash.slice(1));
      return p.get('sync') ? { origin: u.origin, secret: p.get('sync'), key: p.get('k') || '' } : null;
    } catch {
      return null;
    }
  }
  const syncLink = () => `${location.origin}/#sync=${shared.secret}${shared.key ? `&k=${shared.key}` : ''}`;
  const sameList = (a, b) => JSON.stringify(plain(a)) === JSON.stringify(plain(b));
  const address = (m) => m.secret || m.url;
  function mergeLists(base, mine, theirs) {
    const by = (list) => new Map(list.map((m) => [m.id, m]));
    const b = by(base), t = by(theirs);
    // the same machine added on both sides: keep the shared entry
    const known = new Set(theirs.map(address));
    mine = mine.filter((m) => t.has(m.id) || b.has(m.id) || !known.has(address(m)));
    const m = by(mine);
    const pick = (id) => {
      const [x, y, z] = [b.get(id), m.get(id), t.get(id)];
      const changedHere = x && y ? !sameList([x], [y]) : !!x !== !!y;
      return changedHere ? y : z;
    };
    const order = (list, other) => list.map((e) => e.id).filter((id) => other.has(id)).join();
    const reordered = order(mine, b) !== order(base, m);
    const [first, then] = reordered ? [mine, theirs] : [theirs, mine];
    return [...new Set([...first, ...then].map((e) => e.id))].map(pick).filter(Boolean);
  }
  // show `list`, keeping live connections whose address did not change
  function applyList(list) {
    if (sameList(list, machines)) return;
    const old = new Map(machines.map((m) => [m.id, m]));
    machines = list.map((n) => {
      const m = old.get(n.id);
      if (!m) return { ...n };
      if (['url', 'token', 'relay', 'secret', 'key'].some((f) => (m[f] || '') !== (n[f] || ''))) { conns.get(m.id)?.close(); conns.delete(m.id); }
      for (const f of FIELDS) delete m[f];
      return Object.assign(m, n);
    });
    syncConns();
    if (view.conn && conns.get(view.conn.m.id) !== view.conn) showHome();
    renderHome();
  }
  async function listRequest(s, method, rev, body) {
    s.e2e ??= await E2E.derive(s.secret);
    const headers = { 'x-relay-key': s.key || '' };
    if (method === 'PUT') headers['x-rev'] = String(rev);
    const res = await fetch(`/list?room=${s.e2e.room}`, { method, headers, body, cache: 'no-store' });
    if (res.status === 409) return null;
    if (!res.ok || !res.headers.has('x-rev')) throw new Error(`relay said ${res.status}`);
    return { rev: Number(res.headers.get('x-rev')), data: new Uint8Array(await res.arrayBuffer()) };
  }
  async function fetchList(s) {
    const { rev, data } = await listRequest(s, 'GET');
    if (!rev) return { rev, list: null };
    const { header } = await E2E.open(s.e2e.key, 'list', data);
    const web = (u) => typeof u === 'string' && /^https?:\/\//.test(u);
    const list = header.machines.filter((m) => m?.id && FIELDS.every((f) => m[f] === undefined || typeof m[f] === 'string') && (m.secret ? web(m.relay) : web(m.url)));
    return { rev, list: plain(list) };
  }
  // the e2e keys stay out of localStorage: they can't be serialised
  let listAccess = null;
  const access = () => (listAccess?.secret === shared.secret ? listAccess : (listAccess = { secret: shared.secret, key: shared.key }));
  async function syncOnce() {
    for (let i = 0; i < 6; i++) {
      const s = shared && access();
      if (!s) return;
      const { rev, list } = await fetchList(s);
      if (dlg.open) return; // editing a machine: closing the dialog syncs
      if (shared?.secret !== s.secret) continue;
      // nothing there (the relay lost it): put ours back rather than emptying it here
      const merged = plain(mergeLists(shared.base, plain(machines), list || shared.base));
      applyList(merged);
      if (!list || !sameList(merged, list)) {
        const ok = await listRequest(s, 'PUT', rev, await E2E.seal(s.e2e.key, 'list', { machines: merged }));
        if (!ok) continue; // another device saved first: merge with that
        if (shared?.secret !== s.secret) continue;
      }
      shared.base = merged;
      storeMachines();
      return;
    }
    throw new Error('the list keeps changing');
  }
  let syncing = null, syncAgain = false;
  // resolves to true once the shared list and this one agree
  function syncNow() {
    if (!shared) return Promise.resolve(false);
    if (syncing) { syncAgain = true; return syncing; }
    syncing = (async () => {
      try {
        do { syncAgain = false; await syncOnce(); } while (syncAgain);
        return true;
      } catch (e) {
        console.warn('list sync', e); // offline or relay trouble: the next round retries
        return false;
      } finally {
        syncing = null;
      }
    })();
    return syncing;
  }
  function syncSoon() { clearTimeout(syncSoon.timer); if (shared) syncSoon.timer = setTimeout(syncNow, 200); }

  // another tab of this browser started, stopped or switched syncing
  window.addEventListener('storage', (e) => {
    if (e.key !== 'shared') return;
    const now = store.get('shared', null);
    if (now?.secret === shared?.secret) return;
    shared = now && { ...now, base: [] };
    syncSoon();
  });
  window.addEventListener('online', syncSoon);
  setInterval(() => { if (!document.hidden) syncSoon(); }, 60000);

  async function joinList({ origin, secret, key }) {
    if (origin !== location.origin) { toast(`Open that sync link at ${origin}`, 5000); return; }
    if (shared?.secret === secret) { toast(await syncNow() ? 'Already synced' : 'Could not reach the shared list', 3000); return; }
    let found;
    try { found = await fetchList({ secret, key }); } catch { toast('Could not open the shared list: is the sync link complete?', 5000); return; }
    if (!found.list) { toast('That sync link has no list yet. On the device you copied it from, open the app and try again', 6000); return; }
    // joining uploads this browser's machines too, so a stranger's link must not do it silently
    const n = machines.length;
    if (n && !confirm(`This browser already has ${n} machine${n > 1 ? 's' : ''}. Joining shares ${n > 1 ? 'them' : 'it'} with everyone who has this sync link, and they can control ${n > 1 ? 'them' : 'it'}. Only continue if the link is your own.`)) return;
    shared = { secret, key, base: [] };
    storeMachines();
    toast(await syncNow() ? 'Synced: this browser now uses the shared list' : 'Joined, but the list could not be loaded yet', 4000);
  }

  // Opening a pairing link (…/#pair=… or …/#token=…) adds that machine; a sync link (…/#sync=…) joins that list.
  {
    const h = new URLSearchParams(location.hash.slice(1));
    if (h.get('sync')) {
      const link = parseSyncLink(location.href);
      history.replaceState(null, '', location.pathname);
      setTimeout(() => joinList(link), 0); // once the rest of the app is set up
    } else if (h.get('pair') || h.get('token')) {
      const added = upsertMachine(parseLink(location.href));
      history.replaceState(null, '', location.pathname);
      setTimeout(() => toast(`Added machine${added.name ? ` ${added.name}` : ''}`), 300);
    }
  }

  // ---------- one live connection per machine ----------
  class Conn {
    constructor(m) {
      this.m = m;
      this.targets = [];
      this.state = 'connecting';
      this.retry = 0;
      this.connect();
    }
    get isRelay() { return !!this.m.secret; }
    async connect() {
      if (this.closed) return;
      this.state = 'connecting';
      let wsUrl;
      if (this.isRelay) {
        try {
          this.e2e ??= await E2E.derive(this.m.secret);
        } catch (e) {
          this.state = 'offline'; this.error = `bad pairing secret: ${e.message}`; renderHome();
          return;
        }
        const u = new URL('/ws/client', this.m.relay.replace(/^http/, 'ws'));
        u.searchParams.set('room', this.e2e.room);
        if (this.m.key) u.searchParams.set('key', this.m.key);
        wsUrl = u.href;
      } else {
        wsUrl = `${this.m.url.replace(/^http/, 'ws')}/ws?token=${encodeURIComponent(this.m.token || '')}`;
      }
      let ws;
      try {
        ws = this.ws = new WebSocket(wsUrl);
        ws.binaryType = 'arraybuffer';
      } catch (e) {
        this.state = 'offline';
        this.error = e.message;
        renderHome();
        return;
      }
      const online = () => {
        this.state = 'online'; this.retry = 0; this.error = '';
        renderHome();
        if (view.conn === this) view.attach();
      };
      ws.onopen = () => {
        if (!this.isRelay) return online();
        // relay is up; the machine itself may not be. Wait for {sys:'agent'}.
        this.state = 'waiting-machine';
        clearInterval(this.pinger);
        this.pinger = setInterval(() => ws.readyState === 1 && ws.send('ping'), 25000);
        renderHome();
      };
      this.rq = Promise.resolve(); // decrypt in order
      ws.onmessage = (e) => {
        if (!this.isRelay) return this.handle(JSON.parse(e.data));
        if (typeof e.data === 'string') {
          if (e.data === 'pong') return;
          const m = JSON.parse(e.data);
          if (m.sys === 'agent') {
            if (m.online) online();
            else { this.state = 'machine-offline'; this.targets = []; renderHome(); if (view.conn === this) setStatus('offline'); }
          }
          return;
        }
        this.rq = this.rq.then(async () => {
          let msg;
          try {
            const { header, body } = await E2E.open(this.e2e.key, 'a2c', e.data);
            msg = header;
            if (body) msg.bytes = body;
          } catch {
            this.error = 'could not decrypt (wrong pairing secret?)';
            return;
          }
          this.handle(msg);
        });
      };
      ws.onclose = () => {
        if (this.ws !== ws) return;
        clearInterval(this.pinger);
        this.state = 'offline';
        this.targets = [];
        renderHome();
        if (view.conn === this) setStatus('offline');
        if (!this.closed) this.timer = setTimeout(() => this.connect(), Math.min(15000, 700 * 2 ** this.retry++));
      };
    }
    reconnectNow() {
      clearTimeout(this.timer);
      this.retry = 0;
      if (this.ws && this.ws.readyState <= 1) this.ws.close();
      else this.connect();
    }
    close() {
      this.closed = true;
      clearTimeout(this.timer);
      this.ws?.close();
    }
    send(msg, quiet = false) {
      if (this.ws?.readyState !== 1 || this.state !== 'online') {
        if (!quiet) toast(`${this.label} is offline`);
        return false;
      }
      if (!this.isRelay) { this.ws.send(JSON.stringify(msg)); return true; }
      // timestamp + nonce let the machine reject replayed commands
      const sealed = { ...msg, _t: Date.now(), _n: E2E.b64u.enc(crypto.getRandomValues(new Uint8Array(9))) };
      const ws = this.ws;
      this.sq = (this.sq || Promise.resolve())
        .then(() => E2E.seal(this.e2e.key, 'c2a', sealed))
        .then((ct) => ws.readyState === 1 && ws.send(ct))
        .catch(() => {});
      return true;
    }
    get where() { return this.isRelay ? `via ${new URL(this.m.relay).host}` : new URL(this.m.url).host; }
    get label() { return this.m.name || this.hostname || (this.isRelay ? 'machine' : new URL(this.m.url).hostname); }
    handle(msg) {
      switch (msg.type) {
        case 'hello':
          this.hostname = msg.name;
          this.agentCmd = msg.agentCmd;
          this.agentCmds = msg.agentCmds;
          sharePush(this); // every (re)connect: new machines and refreshed subscriptions get it too
          break;
        case 'push-ok':
          break;
        case 'overview': {
          const before = new Map(this.targets.map((t) => [t.id, t.status]));
          this.targets = msg.targets;
          this.hostname = msg.name || this.hostname;
          for (const t of msg.targets) {
            if (t.status === 'waiting' && before.has(t.id) && before.get(t.id) !== 'waiting') alertWaiting(this, t);
          }
          renderHome();
          if (view.conn === this) view.renderTargets();
          break;
        }
        default:
          if (view.conn === this) view.handle(msg);
      }
    }
  }
  const conns = new Map(); // machine id -> Conn
  function syncConns() {
    for (const m of machines) if (!conns.has(m.id)) conns.set(m.id, new Conn(m));
    for (const [id, c] of conns) if (!machines.find((m) => m.id === id)) {
      conns.delete(id);
      // removed: first tell it to stop pushing to this phone, then give that a moment to go out
      unsharePush(c).catch(() => {}).finally(() => setTimeout(() => c.close(), 500));
    }
  }

  // ---------- notifications ----------
  // Web Push (app closed too): this phone makes one VAPID key pair + push subscription
  // and gives both to each machine over the encrypted channel; each machine then
  // pushes to the phone's push service directly, encrypted to this phone.
  const pushSupported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  async function vapid() {
    let v = store.get('vapid', null);
    if (!v) {
      const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
      const { kty, crv, d, x, y } = await crypto.subtle.exportKey('jwk', kp.privateKey);
      v = { kty, crv, d, x, y };
      store.set('vapid', v);
    }
    const pub = new Uint8Array(65);
    pub[0] = 4;
    pub.set(E2E.b64u.dec(v.x), 1);
    pub.set(E2E.b64u.dec(v.y), 33);
    return { jwk: v, pub };
  }
  async function pushSubscription(create) {
    const reg = await navigator.serviceWorker.ready;
    const { pub } = await vapid();
    let sub = await reg.pushManager.getSubscription();
    const key = sub?.options?.applicationServerKey;
    if (sub && key && E2E.b64u.enc(new Uint8Array(key)) !== E2E.b64u.enc(pub)) { await sub.unsubscribe(); sub = null; }
    if (!sub && create) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: pub });
    return sub;
  }
  async function sharePush(conn) {
    if (!pushSupported || !store.get('push', false) || Notification.permission !== 'granted') return;
    try {
      const sub = await pushSubscription(true);
      const { jwk } = await vapid();
      conn.send({ type: 'push-sub', sub: sub.toJSON(), vapid: jwk, sender: location.origin, mid: conn.m.id }, true);
    } catch (e) {
      console.warn('push', e);
    }
  }
  async function unsharePush(conn) {
    if (!pushSupported || !store.get('push', false)) return;
    const sub = await pushSubscription(false).catch(() => null);
    if (sub) conn.send({ type: 'push-unsub', endpoint: sub.endpoint }, true);
  }

  // while the app is open/backgrounded (and the fallback without Web Push)
  async function alertWaiting(conn, t) {
    updateBadge();
    const looking = !document.hidden && view.conn === conn && view.target === t.id;
    if (looking) return;
    if (!document.hidden) toast(`${conn.label} · ${t.name}: needs you`, 4000);
    if (store.get('push', false)) return; // the machine pushes it; don't show it twice
    if (store.get('notify', false) && 'Notification' in window && Notification.permission === 'granted') {
      const reg = await navigator.serviceWorker?.getRegistration();
      const opts = { body: t.last || 'waiting for input', tag: `${conn.m.id}|${t.id}`, renotify: true, data: { m: conn.m.id, t: t.id } };
      if (reg) reg.showNotification(`${conn.label} · ${t.name} needs you`, opts);
      else new Notification(`${conn.label} · ${t.name} needs you`, opts);
    }
  }
  function updateBadge() {
    let n = 0;
    for (const c of conns.values()) n += c.targets.filter((t) => t.status === 'waiting').length;
    if (navigator.setAppBadge) (n ? navigator.setAppBadge(n) : navigator.clearAppBadge()).catch(() => {});
    document.title = n ? `(${n}) Agents` : 'Agents';
  }

  // ---------- home view ----------
  // the list is rebuilt on every update: start the pulse where the old one was, or it jumps
  const pill = (status) => {
    const p = el('span', { className: `pill ${status}`, textContent: STATUS_LABEL[status] || status });
    if (status === 'waiting') p.style.animationDelay = `-${Math.round(performance.now() % 1400)}ms`; // 1.4s: see @keyframes pulse
    return p;
  };

  function agentRow(conn, t, showMachine) {
    const row = el('div', { className: 'agent' },
      el('div', { className: 'aname' },
        showMachine ? el('span', { className: 'mtag', textContent: `${conn.label} · ` }) : null,
        `${t.name} `, el('small', { textContent: `${t.id}${t.cmd && t.cmd !== t.name ? ` · ${t.cmd}` : ''}` })),
      pill(t.status),
      el('div', { className: 'last', textContent: t.last || ' ' }));
    row.onclick = () => openSession(conn, t.id);
    return row;
  }

  // reorder mode (⋯ → Reorder machines): ↑/↓ on each machine card, Done to leave
  let reordering = false;
  function moveMachine(i, d) {
    const j = i + d;
    if (j < 0 || j >= machines.length) return;
    [machines[i], machines[j]] = [machines[j], machines[i]];
    saveMachines();
    renderHome();
  }

  let homeQueued = false;
  function renderHome() {
    if (homeQueued) return;
    homeQueued = true;
    requestAnimationFrame(() => {
      homeQueued = false;
      const list = $('#homeList');
      const y = list.scrollTop;
      list.replaceChildren();
      updateBadge();
      if (!machines.length) {
        list.append(el('div', { className: 'welcome', innerHTML:
          'No machines yet.<br><br>On each machine run <code>./install.sh --relay ' + location.origin + '</code>, then open or paste the pairing link it prints.' },
          el('br'), el('button', { className: 'primary', textContent: 'Add machine', onclick: () => editMachine() })));
        return;
      }
      // everything that needs you, across all machines, first
      const waiting = [];
      for (const c of conns.values()) for (const t of c.targets) if (t.status === 'waiting') waiting.push([c, t]);
      if (machines.length < 2) reordering = false;
      if (reordering) {
        list.append(el('div', { className: 'reorderbar' },
          el('span', { textContent: 'Reorder machines' }),
          el('button', { className: 'primary', textContent: 'Done', onclick: () => { reordering = false; renderHome(); } })));
      }
      if (waiting.length && !reordering) {
        list.append(el('div', { className: 'section-title', textContent: 'Needs you' }));
        const card = el('div', { className: 'card urgent' });
        for (const [c, t] of waiting) card.append(agentRow(c, t, true));
        list.append(card);
        list.append(el('div', { className: 'section-title', textContent: 'Machines' }));
      }
      machines.forEach((m, i) => {
        const c = conns.get(m.id);
        if (!c) return;
        const buttons = reordering ? [
          el('button', { textContent: '↑', title: 'Move up', disabled: i === 0, onclick: () => moveMachine(i, -1) }),
          el('button', { textContent: '↓', title: 'Move down', disabled: i === machines.length - 1, onclick: () => moveMachine(i, 1) }),
        ] : [
          el('button', { textContent: '↻', title: 'Reconnect', onclick: () => c.reconnectNow() }),
          el('button', { textContent: '＋', title: 'New window', onclick: () => newAgent(c) }),
          el('button', { textContent: '✎', title: 'Edit', onclick: () => editMachine(m) }),
        ];
        const head = el('div', { className: 'mhead' },
          el('span', { className: `dot ${c.state === 'online' ? 'online' : /offline/.test(c.state) ? 'offline' : 'connecting'}` }),
          el('span', { className: 'mname', textContent: c.label }),
          el('span', { className: 'host', textContent:
            c.state === 'offline' ? `offline${c.error ? ` · ${c.error}` : ''} · tap ↻`
            : c.state === 'machine-offline' ? 'machine offline (bridge not connected to relay)'
            : c.state === 'waiting-machine' ? 'connecting…'
            : c.where }),
          ...buttons);
        const card = el('div', { className: 'card' }, head);
        if (reordering) { list.append(card); return; }
        const ts = [...c.targets].sort((a, b) => (RANK[a.status] ?? 9) - (RANK[b.status] ?? 9));
        if (!ts.length) card.append(el('div', { className: 'empty', textContent: c.state === 'online' ? 'No tmux windows' : 'Not connected' }));
        for (const t of ts) card.append(agentRow(c, t, false));
        list.append(card);
      });
      list.scrollTop = y;
    });
  }

  // no name: the window names itself after what runs there (Claude's session topic);
  // rename it later from the ⋯ menu
  function newWindow(conn, opts) {
    // the server subscribes us to the new window; open it
    if (conn.send({ type: 'newwindow', name: '', ...opts })) openSession(conn, null);
  }

  // start the agent in a new window; asks which command only if the machine's AGENT_CMD has several
  const newDlg = $('#newDlg');
  function newAgent(conn) {
    const cmds = conn.agentCmds || []; // older bridges don't send the list
    if (cmds.length < 2) { newWindow(conn, { startAgent: !!conn.agentCmd }); return; }
    const row = (label, opts) => el('button', { className: 'cmd', textContent: label, onclick: () => { newDlg.close(); newWindow(conn, opts); } });
    $('#newTitle').textContent = `New window on ${conn.label}`;
    $('#newList').replaceChildren(...cmds.map((cmd) => row(cmd, { startAgent: true, cmd })), row('Shell only', {}));
    newDlg.showModal();
  }
  newDlg.addEventListener('click', (e) => { if (e.target === newDlg) newDlg.close(); });

  // ---------- add / edit machine ----------
  const dlg = $('#machineDlg');
  let editing = null;
  function editMachine(m = null) {
    editing = m;
    $('#mdTitle').textContent = m ? 'Edit machine' : 'Add machine';
    $('#mdLink').value = '';
    $('#mdUrl').value = m?.url || m?.relay || '';
    $('#mdToken').value = m?.token || (m?.secret ? `pair:${m.secret}${m.key ? `&k=${m.key}` : ''}` : '');
    $('#mdName').value = m?.name || '';
    $('#mdDelete').hidden = !m;
    dlg.showModal();
  }
  $('#mdLink').addEventListener('input', (e) => {
    if (parseSyncLink(e.target.value)) return; // Save joins that list
    const p = parseLink(e.target.value);
    if (!p) return;
    $('#mdUrl').value = p.url || p.relay;
    $('#mdToken').value = p.secret ? `pair:${p.secret}${p.key ? `&k=${p.key}` : ''}` : p.token;
  });
  // the token field also accepts "pair:<secret>[&k=<relay key>]" for relay machines
  const readForm = () => {
    const raw = $('#mdUrl').value.trim();
    const origin = new URL(/^https?:/.test(raw) ? raw : `https://${raw}`).origin;
    const tok = $('#mdToken').value.trim();
    const name = $('#mdName').value.trim();
    if (tok.startsWith('pair:')) {
      const p = new URLSearchParams(`pair=${tok.slice(5)}`);
      return { relay: origin, secret: p.get('pair'), key: p.get('k') || '', name };
    }
    return { url: origin, token: tok, name };
  };
  dlg.addEventListener('close', () => {
    const v = dlg.returnValue;
    if (v === 'delete' && editing && confirm(`Remove ${editing.name || editing.url}?`)) {
      machines = machines.filter((x) => x !== editing);
    } else if (v === 'save' && !editing && parseSyncLink($('#mdLink').value)) {
      joinList(parseSyncLink($('#mdLink').value));
      return;
    } else if (v === 'save') {
      let info;
      try { info = readForm(); } catch { toast('Invalid URL'); return; }
      if (editing) {
        for (const f of ['url', 'token', 'relay', 'secret', 'key']) delete editing[f];
        Object.assign(editing, info);
        conns.get(editing.id)?.close();
        conns.delete(editing.id);
      } else {
        upsertMachine(info);
      }
      const origin = info.url || info.relay;
      if (location.protocol === 'https:' && origin.startsWith('http:')) toast('This app is on https; the machine must be https too', 6000);
    } else {
      syncSoon(); // changes from other devices waited while this was open
      return;
    }
    saveMachines();
    syncConns();
    renderHome();
  });
  $('#addMachineBtn').onclick = () => editMachine();

  // ---------- menus ----------
  document.querySelectorAll('.menuBtn').forEach((b) => (b.onclick = (e) => {
    e.stopPropagation();
    const menu = $(`#${b.dataset.menu}`);
    const open = menu.hidden;
    document.querySelectorAll('.menu').forEach((x) => (x.hidden = true));
    menu.hidden = !open;
    $('[data-act="unsync"]').hidden = !shared;
  }));
  document.addEventListener('click', () => document.querySelectorAll('.menu').forEach((x) => (x.hidden = true)));

  $('#homeMenu').onclick = async (e) => {
    const act = e.target.dataset.act;
    if (act === 'refresh') for (const c of conns.values()) c.reconnectNow();
    if (act === 'notify') {
      if (!('Notification' in window)) { toast('Notifications need the app installed to the home screen (iOS 16.4+) or a supporting browser', 6000); return; }
      const p = await Notification.requestPermission();
      store.set('notify', p === 'granted');
      if (p !== 'granted') { toast('Notifications blocked', 5000); return; }
      if (!pushSupported) { toast('Notifications on while the app is running (no Web Push here; use ntfy for when it is closed)', 6000); return; }
      try {
        await pushSubscription(true);
        store.set('push', true);
        for (const c of conns.values()) if (c.state === 'online') sharePush(c);
        toast('Notifications on, also when the app is closed', 5000);
      } catch (err) {
        toast(`Push subscription failed: ${err.message}`, 6000);
      }
    }
    if (act === 'sync') {
      const own = machines.find((m) => m.relay === location.origin);
      if (!shared && !own) { toast(machines.length ? 'Sync needs the app opened from your relay' : 'Add a machine first', 4000); return; }
      if (!shared) { shared = { secret: E2E.newSecret(), key: own.key || '', base: [] }; storeMachines(); }
      const copied = await copyText(syncLink(), document.body); // first: iPhones only allow it right after the tap
      const saved = await syncNow();
      if (!copied) toast('Could not copy the link', 3500);
      else if (!saved) toast('Link copied, but the list is not on the relay yet: check the connection and tap again', 6000);
      else toast('Sync link copied. Open it once in your other browser. It controls all your machines: keep it like a password', 7000);
    }
    if (act === 'unsync') {
      if (!confirm('Stop syncing in this browser? It keeps its current machines; your other devices stay synced.')) return;
      shared = null;
      storeMachines();
      toast('This browser no longer syncs');
    }
    if (act === 'reorder') {
      if (machines.length < 2) { toast('Add another machine first'); return; }
      reordering = true;
      renderHome();
    }
  };

  // ---------- session view ----------
  const term = $('#term'), statusEl = $('#status'), jumpBtn = $('#jump'), choicesEl = $('#choices');
  const canvas = $('#screen'), ctx = canvas.getContext('2d'), screenMsg = $('#screenMsg');
  let browserOn = store.get('browserOn', false);

  function setStatus(s) {
    statusEl.className = `pill ${s}`;
    statusEl.textContent = STATUS_LABEL[s] || s;
  }

  // ----- terminal rendering: tmux `capture-pane -e` (SGR colors) → HTML -----
  const esc = (s) => s.replace(/[&<>]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;'));
  // Symbols (box drawing ─│╭, ●, ⎿, ✻, arrows…) are often missing from the phone's
  // monospace font (Android) and come from a wider fallback font, so box lines spill
  // past the screen and wrap. Pin each one to its terminal cell: 1ch, or 2ch if wide.
  const WIDE = /^(?:\p{Emoji_Presentation}|[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6\u{20000}-\u{3FFFD}])/u;
  // one symbol plus what joins onto it (emoji presentation/skin tone/ZWJ sequences: 👍🏽 ⚠️ 👩‍💻)
  const SYM = /[\u2000-\u200A\u2010-\u2027\u2030-\u205E\u2070-\u20CF\u2100-\uFDFF\uFE10-\uFE1F\uFE30-\uFEFE\uFF00-\uFFFD\u{10000}-\u{10FFFF}](?:[\uFE0E\uFE0F\u20E3]|[\u{1F3FB}-\u{1F3FF}]|\u200D[\u2000-\uFFFF\u{10000}-\u{10FFFF}]\uFE0F?)*/gu;
  const TEXTSYM = /^(?!\p{Emoji_Presentation})\p{Emoji}$/u;
  // A symbol the font draws at exactly its cell width is left as plain text (iPhone,
  // desktop: nothing to do). Otherwise it gets its own element pinned to its cells; a run
  // of box drawing is one element, scaled as a whole to exactly n cells.
  const CELLS = new RegExp(`[\\u2500-\\u259F]+|${SYM.source}`, 'gu');
  const cells = (s) => s.replace(CELLS, (c) => {
    if (c[0] >= '\u2500' && c[0] <= '\u259F') {
      if (fits(c, 1)) return c;
      let w = 0;
      for (const ch of c) w += glyph(ch);
      const sx = cellW && w ? Math.max(0.3, Math.min(3, (c.length * cellW) / w)).toFixed(3) : 1;
      return `<i class="b" style="width:${c.length}ch;--bx:${sx}">${c}</i>`;
    }
    const n = WIDE.test(c) ? 2 : 1;
    // text-style symbols (⏺ ☑ ⚠ ↔) stay text, as in a terminal, not colour emoji
    if (n === 1 && c.length <= 2 && TEXTSYM.test(c)) c += '\uFE0E';
    if (fits(c, n)) return c;
    const r = cellW && glyph(c) ? (n * cellW) / glyph(c) : 1;
    // drawn wider than its cell(s) (● from a fallback font): shrink it so it doesn't cover the next letter
    const st = r < 0.95 ? ` style="transform:scale(${Math.max(0.4, r).toFixed(2)})"` : '';
    return `<i class="${n === 2 ? 'g2' : 'g'}"${st}>${c}</i>`;
  });
  // rendered glyph widths, measured once per symbol and font size
  let cellW = 0;
  const glyphW = new Map();
  function glyph(c) {
    let w = glyphW.get(c);
    if (w === undefined) {
      measure.textContent = c.repeat(10);
      w = measure.getBoundingClientRect().width / 10;
      measure.textContent = 'M'.repeat(100);
      glyphW.set(c, w);
    }
    return w;
  }
  // every distinct character of c is drawn n cells wide (to within half a percent)
  function fits(c, n) {
    if (!cellW) return false;
    if (c.length > 1 && c[0] >= '\u2500' && c[0] <= '\u259F') {
      for (const ch of new Set(c)) if (!fits(ch, n)) return false;
      return true;
    }
    return Math.abs(glyph(c) - n * cellW) < n * cellW * 0.005;
  }

  const CUBE = [0, 95, 135, 175, 215, 255];
  function color256(n) {
    if (n < 16) return `var(--c${n})`;
    if (n < 232) { n -= 16; return `rgb(${CUBE[Math.floor(n / 36)]},${CUBE[Math.floor(n / 6) % 6]},${CUBE[n % 6]})`; }
    const g = 8 + (n - 232) * 10;
    return `rgb(${g},${g},${g})`;
  }
  function sgr(st, params) {
    const p = params === '' ? [0] : params.split(/[;:]/).map((x) => (x === '' ? 0 : Number(x)));
    for (let i = 0; i < p.length; i++) {
      const c = p[i];
      if (c === 0) Object.assign(st, { fg: null, bg: null, b: 0, d: 0, i: 0, u: 0, r: 0, s: 0 });
      else if (c === 1) st.b = 1; else if (c === 2) st.d = 1; else if (c === 3) st.i = 1;
      else if (c === 4) st.u = 1; else if (c === 7) st.r = 1; else if (c === 9) st.s = 1;
      else if (c === 22) st.b = st.d = 0; else if (c === 23) st.i = 0; else if (c === 24) st.u = 0;
      else if (c === 27) st.r = 0; else if (c === 29) st.s = 0;
      else if (c >= 30 && c <= 37) st.fg = `var(--c${c - 30})`;
      else if (c >= 90 && c <= 97) st.fg = `var(--c${c - 82})`;
      else if (c >= 40 && c <= 47) st.bg = `var(--c${c - 40})`;
      else if (c >= 100 && c <= 107) st.bg = `var(--c${c - 92})`;
      else if (c === 39) st.fg = null; else if (c === 49) st.bg = null;
      else if (c === 38 || c === 48) {
        let v = null;
        if (p[i + 1] === 5) { v = color256(p[i + 2] | 0); i += 2; }
        else if (p[i + 1] === 2) {
          // 38;2;r;g;b  or the colon form 38:2:<colorspace>:r:g:b
          const rgb = params.includes(':') && p.length - i > 5 ? p.slice(i + 3, i + 6) : p.slice(i + 2, i + 5);
          v = `rgb(${rgb.map((x) => x | 0).join(',')})`;
          i += params.includes(':') && p.length - i > 5 ? 5 : 4;
        }
        if (c === 38) st.fg = v; else st.bg = v;
      }
    }
  }
  function styleOf(st) {
    let fg = st.fg, bg = st.bg;
    if (st.r) { fg = st.bg || 'var(--tbg)'; bg = st.fg || 'var(--tfg)'; }
    let css = '';
    if (fg) css += `color:${fg};`;
    if (bg) css += `background:${bg};`;
    if (st.b) css += 'font-weight:700;';
    if (st.d) css += 'opacity:.6;';
    if (st.i) css += 'font-style:italic;';
    if (st.u || st.s) css += `text-decoration:${st.u ? 'underline' : ''} ${st.s ? 'line-through' : ''};`;
    return css;
  }
  const OSC_CSI = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;:?]*[A-Za-z]|\x1b/g;
  let links = []; // the links on the rendered screen; <span class="lnk" data-l="index">
  function ansiToHtml(text, width) {
    const st = { fg: null, bg: null, b: 0, d: 0, i: 0, u: 0, r: 0, s: 0 };
    let out = '', pos = 0;
    const parts = text.split(/\x1b\[([0-9;:]*)m/).map((s, k) => (k % 2 ? s : s.replace(OSC_CSI, '')));
    links = Links.find(parts.filter((_, k) => k % 2 === 0).join(''), width);
    const marks = links.flatMap((l, i) => l.parts.map(([a, b]) => [a, b, i])).sort((x, y) => x[0] - y[0]);
    // one run of text → html, with the links in it (a color change may split a link)
    let mk = 0;
    const run = (s) => {
      let h = '', i = 0;
      const end = pos + s.length;
      while (mk < marks.length && marks[mk][0] < end) {
        const [a, b, l] = marks[mk], from = Math.max(a - pos, 0), to = Math.min(b - pos, s.length);
        h += `${cells(esc(s.slice(i, from)))}<span class="lnk" role="link" data-l="${l}">${cells(esc(s.slice(from, to)))}</span>`;
        i = to;
        if (b > end) break;
        mk++;
      }
      pos = end;
      return h + cells(esc(s.slice(i)));
    };
    for (let k = 0; k < parts.length; k++) {
      if (k % 2) { sgr(st, parts[k]); continue; }
      const s = parts[k];
      if (!s) continue;
      const css = styleOf(st);
      out += css ? `<span style="${css}">${run(s)}</span>` : run(s);
    }
    return out;
  }
  const stripAnsi = (s) => s.replace(/\x1b\[[0-9;:?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');

  // ----- width modes -----
  //   phone: the tmux window is resized to this screen while you look at it (TUIs redraw to fit)
  //   fit:   the window keeps its size; text shrinks until a whole line fits
  //   pan:   the window is resized to PAN_COLS columns while you look at it; no wrapping, scroll sideways
  const PAN_COLS = 120;
  const FONTS = [8, 9, 10, 11, 12, 13, 14, 15, 16, 18, 20, 22];
  let font = store.get('font', 13);
  let mode = store.get('widthMode', 'phone');
  let pane = { w: 0, h: 0 };
  const measure = el('span', { className: 'measure', textContent: 'M'.repeat(100) });
  term.after(measure);
  function charSize(px) {
    measure.style.fontSize = `${px}px`;
    measure.style.fontFamily = getComputedStyle(term).fontFamily;
    const r = measure.getBoundingClientRect();
    return { w: r.width / 100, h: r.height };
  }
  const termBox = () => {
    const cs = getComputedStyle(term);
    return {
      w: term.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight),
      h: term.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom),
    };
  };
  let fitTimer = null, lastFit = '';
  const sized = (m) => m === 'phone' || m === 'pan'; // modes that resize the tmux window
  const typing = () => document.activeElement === msg && !matchMedia('(pointer:fine)').matches;
  function layout(force = false) {
    let px = font;
    if (mode === 'fit' && pane.w) {
      const box = termBox();
      px = Math.max(2, Math.min(font, (box.w / pane.w) / (charSize(10).w / 10)));
    }
    document.documentElement.style.setProperty('--font', `${px}px`);
    const cell = charSize(px).w;
    if (cell !== cellW) { cellW = cell; glyphW.clear(); }
    term.dataset.mode = mode;
    if (!sized(mode) || !view.conn || !view.target) return;
    // phone/pan width: ask the bridge to size the window to us (debounced; rows only
    // while the keyboard is down, so opening it doesn't make the TUI redraw)
    clearTimeout(fitTimer);
    fitTimer = setTimeout(() => {
      if (!sized(mode) || !view.conn || !view.target) return;
      const box = termBox(), ch = charSize(font);
      const cols = mode === 'pan' ? PAN_COLS : Math.floor(box.w / ch.w);
      let rows = Math.floor(box.h / ch.h);
      if (typing() && view.rows) rows = view.rows;
      view.rows = rows;
      const key = `${view.conn.m.id}|${view.target}|${cols}x${rows}`;
      if (!force && key === lastFit && pane.w === cols) return;
      lastFit = key;
      view.conn.send({ type: 'resize', cols, rows }, true);
    }, force ? 0 : 250);
  }
  function setMode(m) {
    if (m === mode) return;
    if (sized(mode) && !sized(m) && view.conn && view.target) view.conn.send({ type: 'resize', cols: 0 }, true);
    mode = m;
    lastFit = '';
    store.set('widthMode', m);
    renderMenuState();
    layout(true);
  }
  function setFont(px) {
    font = Math.max(FONTS[0], Math.min(FONTS.at(-1), px));
    store.set('font', font);
    renderMenuState();
    layout();
  }
  addEventListener('resize', () => layout());
  new ResizeObserver(() => layout()).observe(term);

  // ----- scrolling: stay at the bottom unless you scrolled up; then keep your place -----
  // `pinned` = following the bottom. Kept from your own scrolling, not measured at render
  // time: the quick-reply row or the keyboard appearing shrinks the view without you scrolling.
  let pendingPane = null, unseen = false, pinned = true;
  const fromBottom = () => term.scrollHeight - term.scrollTop - term.clientHeight;
  const toBottom = () => termTo(term.scrollHeight);
  // "the latest": the whole screen at the bottom of the view, as a terminal shows it. If
  // the view is shorter than the screen (keyboard up), keep the cursor's line in view.
  function toLatest() {
    const max = term.scrollHeight - term.clientHeight;
    let y = max;
    const scr = term.querySelector('#screenTop'), cur = term.querySelector('#cursorLine');
    if (scr && cur) {
      // offsets are within term's content (it is positioned)
      const lh = lineH(), top = scr.offsetTop - parseFloat(getComputedStyle(term).paddingTop);
      // view shorter than the screen: start at the screen's first row if the cursor still
      // fits, otherwise bring the cursor's line near the bottom of the view
      if (top < max) y = cur.offsetTop + lh <= top + term.clientHeight ? top : cur.offsetTop + 2 * lh - term.clientHeight;
    }
    termTo(Math.max(0, Math.min(max, y)));
  }
  // our own scrolling is told apart from the user's by where it lands
  let ownTop = -1;
  function termTo(y) { term.scrollTop = y; ownTop = term.scrollTop; }
  // While you scroll our copy (finger down, or its glide), a re-render would interrupt the
  // scroll and drop frames: hold new output until it settles (at most 1.5s behind)
  let touching = false, userScrollAt = 0, deferSince = 0, deferTimer = null;
  const scrollingNow = () => (touching && !drag?.app) || performance.now() - userScrollAt < 150;
  function renderPane(m) {
    const sel = getSelection();
    // don't pull the text out from under a selection you're making
    if (sel && !sel.isCollapsed && term.contains(sel.anchorNode)) { pendingPane = m; return; }
    if (scrollingNow() && !view.jumpToBottom) {
      deferSince ||= performance.now();
      if (performance.now() - deferSince < 1500) {
        pendingPane = m;
        clearTimeout(deferTimer);
        deferTimer = setTimeout(() => pendingPane && renderPane(pendingPane), 160);
        return;
      }
    }
    deferSince = 0;
    clearTimeout(deferTimer);
    pendingPane = null;
    const gap = fromBottom();
    if (view.jumpToBottom) pinned = true;
    let html = ansiToHtml(m.text, m.w);
    // mark the cursor's line (the screen is the last m.h lines)
    if (m.h && m.cy != null) {
      const lines = m.text.split('\n').length;
      const want = lines - m.h + m.cy;
      // offsets of line starts in the html (styles never contain newlines)
      const starts = [0];
      for (let i = html.indexOf('\n'); i >= 0; i = html.indexOf('\n', i + 1)) starts.push(i + 1);
      const mark = (line, id) => { if (line >= 0 && line < starts.length) html = `${html.slice(0, starts[line])}<span id="${id}"></span>${html.slice(starts[line])}`; };
      mark(want, 'cursorLine'); // later line first, so the earlier offset stays valid
      mark(lines - m.h, 'screenTop');
    }
    term.innerHTML = html;
    if (m.cur !== false && m.cx != null) drawCursor(Math.min(m.cx, m.w - 1)); // false: the app hides it
    // reading history: keep the same lines in view as new output arrives below
    if (pinned) { toLatest(); unseen = false; }
    else { termTo(term.scrollHeight - term.clientHeight - gap); unseen = true; }
    view.jumpToBottom = false;
    showJump();
  }
  // Put the cursor block on column `col` of the marked line: an empty element before the
  // character there, so it sits right whatever font draws the line. tmux trims blanks at
  // the end of a row; past the text the block is moved right by the missing cells.
  const ZERO = /^[\p{Mn}\p{Me}\u200B-\u200D]/u;
  function drawCursor(col) {
    const line = term.querySelector('#cursorLine');
    if (!line) return;
    const cur = el('span', { id: 'cursor' });
    const walk = document.createTreeWalker(term, NodeFilter.SHOW_TEXT);
    walk.currentNode = line;
    let x = 0, last = line;
    const place = (gap, wide) => { cur.style.setProperty('--gap', gap); if (wide) cur.classList.add('wide'); };
    for (let n; (n = walk.nextNode());) {
      const pin = n.parentElement.closest('i'); // a pinned symbol may be scaled: stay outside it
      const from = x;
      let i = 0;
      for (const ch of n.data) {
        const w = ch === '\n' || ZERO.test(ch) ? 0 : WIDE.test(ch) ? 2 : 1;
        if (ch === '\n' || (w && x + w > col)) {
          if (pin) { place(x - from, w === 2); pin.before(cur); }
          else { place(ch === '\n' ? col - x : 0, w === 2); n.splitText(i).before(cur); }
          return;
        }
        x += w;
        i += ch.length;
      }
      last = pin || n;
    }
    place(col - x);
    last.after(cur);
  }
  function showJump() {
    jumpBtn.hidden = pinned && !unseen && appUp <= 0;
    jumpBtn.classList.toggle('new', unseen);
  }
  const copyMore = $('#copyMore');
  let copyMoreTimer = null;
  document.addEventListener('selectionchange', () => {
    const sel = getSelection();
    if (pendingPane && sel.isCollapsed) renderPane(pendingPane);
    // a selection can't grow past the screen of a full-screen app: offer the whole message
    const more = !sel.isCollapsed && term.contains(sel.anchorNode);
    clearTimeout(copyMoreTimer); // hide late: touching the button may clear the selection first
    if (more) copyMore.hidden = false;
    else copyMoreTimer = setTimeout(() => (copyMore.hidden = true), 400);
  });
  // only a scroll the user makes changes `pinned`
  term.addEventListener('scroll', () => {
    if (Math.abs(term.scrollTop - ownTop) < 2) return;
    ownTop = -1;
    userScrollAt = performance.now();
    pinned = fromBottom() < 24 || term.scrollTop >= (term.querySelector('#screenTop')?.offsetTop ?? Infinity) - 30;
    if (pinned) unseen = false;
    showJump();
  }, { passive: true });
  // the view got shorter/taller (keyboard, quick replies, rotation): stay at the bottom if we were
  new ResizeObserver(() => { if (pinned) toLatest(); }).observe(term);
  jumpBtn.onclick = () => {
    pinned = true; unseen = false;
    // our tick count is only an estimate; extra ticks at the bottom do nothing
    if (appUp > 0) { wheel(-Math.max(60, appUp * 2)); appUp = 0; }
    showJump(); toLatest();
  };

  // ----- full-screen apps (Claude Code, Codex, vim, less…) keep their own history -----
  // tmux only has their visible screen, so a swipe can't scroll our copy. Instead, when
  // the pane takes mouse input, a vertical swipe becomes mouse-wheel ticks for the app
  // (about one per line of finger travel, with a glide after a flick), like a trackpad.
  let appUp = 0; // wheel ticks scrolled up in the app, so ↓ can come back down
  const appScroll = () => pane.alt && pane.mouse;
  // the first tick goes out at once; ticks arriving within the next 30ms are batched
  let wheelQ = 0, wheelAt = null, wheelTimer = null, wheelSent = 0;
  function wheel(ticks, at) {
    wheelQ += ticks;
    if (at) wheelAt = at;
    if (wheelTimer) return;
    const wait = wheelSent + 30 - performance.now();
    if (wait <= 0) flushWheel();
    else wheelTimer = setTimeout(flushWheel, wait);
  }
  function flushWheel() {
    wheelTimer = null;
    wheelSent = performance.now();
    let n = Math.round(wheelQ);
    if (!n || !view.conn) { wheelQ = 0; return; }
    wheelQ -= n;
    const at = wheelAt || { x: Math.ceil(pane.w / 2), y: Math.ceil(pane.h / 2) };
    while (n) {
      const k = Math.max(-30, Math.min(30, n));
      view.conn.send({ type: 'wheel', up: k > 0, n: Math.abs(k), x: at.x, y: at.y }, true);
      n -= k;
    }
  }
  // which cell of the pane is under a point (for apps that scroll the region under the mouse)
  function cellAt(cx, cy) {
    const r = term.getBoundingClientRect(), cs = getComputedStyle(term), ch = charSize(parseFloat(cs.fontSize));
    return {
      x: Math.floor((cx - r.left - parseFloat(cs.paddingLeft)) / ch.w) + 1,
      y: Math.floor((cy - r.top - parseFloat(cs.paddingTop) + term.scrollTop) / ch.h) + 1,
    };
  }
  // can our own copy still scroll that way? (Fit/Pan, or a screen taller than the view)
  const nativeCan = (up) => (up ? term.scrollTop > 0 : fromBottom() > 1);
  let drag = null, glide = null;
  function lineH() { return charSize(parseFloat(getComputedStyle(term).fontSize)).h || 16; }
  function addTravel(px) { // px > 0: finger moved down = older content = wheel up
    drag.acc += px;
    // apps scroll ~3 lines per wheel tick (Claude Code ~2.7): one tick per ~2.5 lines of
    // finger travel keeps the text moving with the finger
    const lh = lineH() * 2.5;
    const ticks = Math.trunc(drag.acc / lh);
    if (!ticks) return;
    drag.acc -= ticks * lh;
    appUp = Math.max(0, appUp + ticks);
    wheel(ticks, drag.at);
    showJump();
  }
  term.addEventListener('touchstart', () => { touching = true; }, { passive: true });
  const touchDone = () => {
    touching = false;
    if (pendingPane) { clearTimeout(deferTimer); deferTimer = setTimeout(() => pendingPane && renderPane(pendingPane), 160); }
  };
  term.addEventListener('touchend', touchDone, { passive: true });
  term.addEventListener('touchcancel', touchDone, { passive: true });
  term.addEventListener('touchstart', (e) => {
    cancelAnimationFrame(glide);
    if (e.touches.length !== 1) { drag = null; return; }
    const t = e.touches[0];
    drag = { x0: t.clientX, y0: t.clientY, y: t.clientY, t: performance.now(), v: 0, acc: 0, app: null, at: cellAt(t.clientX, t.clientY) };
  }, { passive: true });
  // A non-passive touchmove makes the browser wait for this page before every native
  // scroll step; only full-screen apps need it (to turn the swipe into wheel ticks),
  // so it is attached only while one is shown.
  const onDragMove = (e) => {
    if (!drag || e.touches.length !== 1) return;
    const t = e.touches[0], now = performance.now();
    const dy = t.clientY - drag.y;
    if (drag.app === null) {
      const tx = t.clientX - drag.x0, ty = t.clientY - drag.y0;
      if (Math.hypot(tx, ty) < 6) return;
      // vertical swipe on an app that scrolls itself, where our copy can't scroll further
      drag.app = appScroll() && Math.abs(ty) > Math.abs(tx) && !nativeCan(ty > 0);
    }
    if (!drag.app) return;
    e.preventDefault();
    drag.v = 0.7 * drag.v + 0.3 * (dy / Math.max(1, now - drag.t));
    drag.y = t.clientY; drag.t = now;
    addTravel(dy);
  };
  let dragMoveOn = false;
  function setAppTouch(on) {
    if (on === dragMoveOn) return;
    dragMoveOn = on;
    if (on) term.addEventListener('touchmove', onDragMove, { passive: false });
    else term.removeEventListener('touchmove', onDragMove, { passive: false });
  }
  term.addEventListener('touchend', () => {
    if (!drag?.app || Math.abs(drag.v) < 0.25) { drag = null; return; }
    // flick: keep scrolling and slow down
    let v = drag.v, last = performance.now();
    const step = (now) => {
      const dt = now - last; last = now;
      addTravel(v * dt);
      v *= Math.pow(0.996, dt);
      if (Math.abs(v) > 0.05 && drag) glide = requestAnimationFrame(step);
      else drag = null;
    };
    glide = requestAnimationFrame(step);
  });
  // a desktop browser's wheel/trackpad, same idea
  term.addEventListener('wheel', (e) => {
    if (!appScroll() || nativeCan(e.deltaY < 0)) return;
    e.preventDefault();
    const ticks = -e.deltaY / (e.deltaMode === 1 ? 3 : lineH() * 2.5);
    appUp = Math.max(0, appUp + ticks);
    wheel(ticks, cellAt(e.clientX, e.clientY));
    showJump();
  }, { passive: false });

  // ----- pinch to zoom the text (snaps to sizes, like a terminal's font steps) -----
  let pinch = null;
  const dist = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  term.addEventListener('touchstart', (e) => { if (e.touches.length === 2) pinch = { d: dist(e.touches), f: font }; }, { passive: true });
  term.addEventListener('touchmove', (e) => {
    if (!pinch || e.touches.length !== 2) return;
    const want = pinch.f * dist(e.touches) / pinch.d;
    const snap = FONTS.reduce((a, b) => (Math.abs(b - want) < Math.abs(a - want) ? b : a));
    if (snap !== font) { font = snap; if (mode === 'fit') setMode('pan'); document.documentElement.style.setProperty('--font', `${font}px`); }
  }, { passive: true });
  term.addEventListener('touchend', (e) => { if (pinch && e.touches.length < 2) { pinch = null; setFont(font); toast(`Text ${font}px`, 900); } });

  // ----- quick replies for the prompt on screen -----
  // The row takes height from the terminal, which resizes the tmux window, and the app's
  // redraw can briefly have no prompt in it. Hiding the row right then would resize it
  // again, and so on (the whole view blinked): hide it only once the prompt stays away.
  const CHOICES_HOLD_MS = 1500;
  let choicesKey = '[]', choicesTimer = null, choicesFor = '';
  function renderChoices(list = [], hold = true) {
    const pane = `${view.conn?.m.id}|${view.target}`;
    if (!list.length && hold && !choicesEl.hidden && pane === choicesFor) {
      choicesEl.inert = true; // nothing to answer right now: taps must not reach the app
      choicesTimer ||= setTimeout(() => renderChoices([], false), CHOICES_HOLD_MS);
      return;
    }
    clearTimeout(choicesTimer);
    choicesTimer = null;
    choicesEl.inert = false;
    choicesFor = pane;
    const key = JSON.stringify(list);
    if (key === choicesKey) return; // keep the buttons, so a tap in progress isn't lost
    choicesKey = key;
    choicesEl.replaceChildren(...list.map((c) => el('button', {
      className: c.current ? 'current' : '',
      onclick: () => { view.conn?.send({ type: 'key', keys: c.keys }); haptic(); },
    }, c.keys.length === 1 && /^\d$/.test(c.keys[0]) ? el('b', { textContent: `${c.keys[0]} ` }) : null, c.label)));
    choicesEl.hidden = !list.length;
  }
  const haptic = () => navigator.vibrate?.(8);

  const view = {
    conn: null,
    target: null,
    attach() {
      // (re)connected or newly opened: subscribe and maybe start the screencast
      if (this.target) this.conn.send({ type: 'subscribe', target: this.target });
      if (browserOn) this.conn.send({ type: 'browser', on: true });
      lastFit = '';
      this.renderTargets();
      layout(true);
    },
    renderTargets() {
      const c = this.conn;
      const t = c.targets.find((x) => x.id === this.target);
      $('#sName').textContent = t ? t.name : this.target || c.label;
      $('#sMachine').textContent = this.target ? `${c.label} · ${this.target}` : c.label;
      const others = [...conns.values()].flatMap((x) => x.targets.filter((y) => y.status === 'waiting' && !(x === c && y.id === this.target)));
      $('#titleBtn').classList.toggle('alert', others.length > 0);
    },
    handle(m) {
      switch (m.type) {
        case 'pane': {
          if (this.target !== m.target) { this.target = m.target; this.renderTargets(); layout(true); }
          const resized = m.w !== pane.w;
          pane = { w: m.w || 0, h: m.h || 0, alt: !!m.alt, mouse: !!m.mouse };
          term.classList.toggle('appscroll', appScroll());
          setAppTouch(appScroll());
          if (resized && mode === 'fit') layout();
          renderChoices(m.choices);
          renderPane(m);
          break;
        }
        case 'status': if (m.target === this.target) setStatus(m.status); break;
        case 'error': toast(m.message, 4000); break;
        case 'uploaded': imageUploaded(m); break;
        case 'fulllink': gotFullLink(m); break;
        case 'copytext': gotCopyText(m); break;
        case 'browser':
          screenMsg.hidden = !!m.connected;
          if (!m.connected) screenMsg.textContent = m.error || 'Chrome disconnected';
          break;
        case 'tabs': {
          const sel = $('#tabs');
          sel.replaceChildren(...m.tabs.map((t, i) => el('option', { value: i, textContent: (t.title || t.url || 'tab').slice(0, 40) })));
          sel.value = m.current;
          const cur = m.tabs[m.current];
          if (cur && document.activeElement !== $('#url')) $('#url').value = cur.url;
          break;
        }
        case 'frame': drawFrame(m); break;
      }
    },
    detach() {
      if (!this.conn) return;
      this.conn.send({ type: 'unsubscribe' }, true);
      if (browserOn) this.conn.send({ type: 'browser', on: false }, true);
      this.conn = null;
      this.target = null;
    },
  };

  function openSession(conn, target, push = true) {
    if (view.conn && view.conn !== conn) view.detach();
    const switching = view.conn !== conn;
    view.conn = conn;
    view.target = target;
    view.jumpToBottom = true;
    pane = { w: 0, h: 0 };
    appUp = 0;
    lastFit = '';
    term.textContent = '';
    renderChoices([]);
    setStatus(conn.targets.find((t) => t.id === target)?.status || (conn.state === 'online' ? 'unknown' : 'offline'));
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    screenMsg.hidden = false;
    screenMsg.textContent = 'Connecting to Chrome…';
    $('#home').hidden = true;
    $('#session').hidden = false;
    if (push) history.pushState({ s: [conn.m.id, target] }, '');
    else history.replaceState({ s: [conn.m.id, target] }, '');
    if (conn.state === 'online') {
      if (target) conn.send({ type: 'subscribe', target });
      if (switching && browserOn) conn.send({ type: 'browser', on: true });
    }
    view.renderTargets();
    layout(true);
  }
  function showHome() {
    view.detach();
    $('#session').hidden = true;
    $('#home').hidden = false;
    $('#browser').classList.remove('full');
    renderHome();
  }
  $('#backBtn').onclick = () => (history.state?.s ? history.back() : showHome());
  window.addEventListener('popstate', (e) => {
    const s = e.state?.s;
    const c = s && conns.get(s[0]);
    if (c) openSession(c, s[1], false);
    else showHome();
  });

  // ----- tap a link: copy or open it (wrapped rows joined) -----
  const linkDlg = $('#linkDlg');
  let link = null;
  term.addEventListener('click', (e) => {
    const a = e.target.closest?.('.lnk');
    if (!a || !getSelection().isCollapsed) return; // a drag that selected text is not a tap
    link = links[a.dataset.l];
    if (!link) return;
    showLink();
    linkDlg.showModal();
    if (!link.cut) return;
    // the app shortened it to fit the screen ("…"): the bridge reads the rest of it
    const asked = link;
    if (view.conn?.send({ type: 'fulllink', id: ++linkAsk, ...Links.key(links, link) }, true)) {
      showLink('Cut off on screen. Getting the whole link…', true);
      setTimeout(() => { if (link === asked && asked.cut) showLink(CUT); }, 6000);
    } else showLink(CUT);
  });
  const CUT = 'Could not get the whole link: this is only the part on screen.';
  let linkAsk = 0;
  function showLink(note = '', wait = false) {
    $('#linkUrl').textContent = link.url + (link.cut ? '…' : '');
    $('#linkNote').textContent = note;
    $('#linkNote').hidden = !note;
    for (const b of linkDlg.querySelectorAll('[data-link]')) b.disabled = wait;
  }
  function gotFullLink(m) {
    if (m.id !== linkAsk || !link?.cut) return;
    if (m.url) link = { url: m.url };
    showLink(m.url ? '' : CUT);
  }
  linkDlg.addEventListener('click', async (e) => {
    if (e.target === linkDlg) { linkDlg.close(); return; }
    const act = e.target.closest('[data-link]')?.dataset.link;
    if (!act) return;
    if (act === 'open') window.open(link.url, '_blank', 'noopener');
    else if (!(await copyText(link.url, linkDlg))) { toast('Could not copy: long-press the link above', 3500); return; }
    else { toast('Link copied', 1200); haptic(); }
    linkDlg.close();
  });
  // ----- copy long text: the agent's messages in full, from the bridge -----
  const copyDlg = $('#copyDlg'), copyList = $('#copyList');
  let copyAsk = 0;
  const copyNote = (text) => copyList.replaceChildren(el('div', { className: 'cnote', textContent: text }));
  function openCopy() {
    getSelection().removeAllRanges();
    const id = ++copyAsk;
    copyNote('Getting the text…');
    if (!copyDlg.open) copyDlg.showModal();
    if (!view.conn?.send({ type: 'copytext', id }, true)) { copyNote('This machine is offline.'); return; }
    // a bridge from before this feature answers with an error only
    setTimeout(() => { if (id === copyAsk && copyList.querySelector('.cnote')) copyNote('No answer. The bridge on this machine may need an update: ./install.sh --update'); }, 8000);
  }
  // the fenced blocks (``` or ~~~) and longer quotes (> …) in a message, without their marks
  function textBlocks(text) {
    const out = [];
    let fence = null, quote = [];
    const endQuote = () => {
      const q = quote.join('\n').trim();
      if (q.length >= 80) out.push(q);
      quote = [];
    };
    for (const line of text.split('\n')) {
      const f = line.match(/^(\s*)(`{3,}|~{3,})(.*)$/);
      if (fence) {
        // closed by the same mark, at least as long, alone on its line
        if (f && f[2][0] === fence.mark[0] && f[2].length >= fence.mark.length && !f[3].trim()) {
          const b = fence.lines.join('\n');
          if (b.trim()) out.push(b);
          fence = null;
        } else fence.lines.push(line.startsWith(fence.indent) ? line.slice(fence.indent.length) : line.trimStart());
        continue;
      }
      const q = line.match(/^\s{0,3}> ?(.*)$/);
      if (q) { quote.push(q[1]); continue; }
      endQuote();
      if (f && !(f[2][0] === '`' && f[3].includes('`'))) fence = { indent: f[1], mark: f[2], lines: [] };
    }
    endQuote();
    return out;
  }
  function gotCopyText(m) {
    if (m.id !== copyAsk || !copyDlg.open) return;
    const items = m.messages.flatMap((x) => [
      // a prompt or code the agent wrote for you: on its own, without the talk around it
      ...(x.who === 'agent' ? textBlocks(x.text).map((b) => ['Prompt / code block', b]) : []),
      [`${x.who === 'you' ? 'You' : 'Agent, whole message'}${x.cut ? ' (start only: very long)' : ''}`, x.text],
    ]);
    if (m.screen) items.push([m.alt ? 'On screen now' : 'Everything in this window', m.screen]);
    if (!items.length) { copyNote('Nothing to copy here.'); return; }
    copyList.replaceChildren(...items.map(([who, text]) => {
      const body = el('div', { className: 'ctext', textContent: text });
      // tap to unfold; then part of it can be selected
      body.onclick = () => { if (getSelection().isCollapsed) body.classList.toggle('open'); };
      const copy = el('button', { textContent: 'Copy', onclick: async () => {
        if (!(await copyText(text, copyDlg))) { body.classList.add('open'); copy.textContent = 'Could not copy: long-press the text'; return; }
        haptic();
        toast('Copied', 1200);
        copyDlg.close();
      } });
      return el('div', { className: 'citem' }, el('div', { className: 'chead' }, el('span', { textContent: who }), copy), body);
    }));
    copyDlg.scrollTop = 0;
  }
  copyMore.onclick = () => { copyMore.hidden = true; openCopy(); };
  copyDlg.addEventListener('click', (e) => { if (e.target === copyDlg) copyDlg.close(); });
  copyDlg.addEventListener('close', () => { copyAsk++; copyList.replaceChildren(); });

  // navigator.clipboard needs https; a bridge opened over plain http uses the old way
  async function copyText(text, host) {
    try { await navigator.clipboard.writeText(text); return true; } catch {}
    const t = el('textarea', { value: text, readOnly: true });
    host.append(t); // inside the dialog: the page behind a modal can't take focus
    t.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch {}
    t.remove();
    return ok;
  }

  // ----- switcher: every agent on every machine, needs-you first -----
  const sheet = $('#switcher');
  function openSwitcher() {
    const list = $('#swList');
    list.replaceChildren();
    const groups = { waiting: [], working: [], other: [] };
    for (const c of conns.values()) for (const t of c.targets) (groups[t.status] || groups.other).push([c, t]);
    const names = { waiting: 'Needs you', working: 'Working', other: 'Idle' };
    for (const g of ['waiting', 'working', 'other']) {
      if (!groups[g].length) continue;
      list.append(el('div', { className: 'section-title', textContent: names[g] }));
      for (const [c, t] of groups[g]) {
        const row = agentRow(c, t, conns.size > 1);
        if (c === view.conn && t.id === view.target) row.classList.add('here');
        row.onclick = () => { sheet.close(); if (!(c === view.conn && t.id === view.target)) openSession(c, t.id, false); };
        list.append(row);
      }
    }
    if (view.conn) {
      list.append(el('div', { className: 'row' },
        el('button', { textContent: `＋ Window on ${view.conn.label}`, onclick: () => { sheet.close(); newWindow(view.conn); } }),
        view.conn.agentCmd ? el('button', { textContent: '＋ Agent', onclick: () => { sheet.close(); newAgent(view.conn); } }) : null));
    }
    sheet.showModal();
  }
  $('#titleBtn').onclick = openSwitcher;
  sheet.addEventListener('click', (e) => { if (e.target === sheet) sheet.close(); });

  // ----- composer: chat (type, then Send) or live (every key goes straight to the pane) -----
  const msg = $('#msg');
  let live = false;
  const SENTINEL = '​'; // live mode keeps one invisible char so Backspace still fires
  const grow = () => { msg.style.height = 'auto'; msg.style.height = `${Math.min(msg.scrollHeight, innerHeight * 0.3)}px`; };
  function setLive(on) {
    live = on;
    $('#liveBtn').setAttribute('aria-pressed', String(on));
    $('#chat').classList.toggle('live', on);
    msg.value = on ? SENTINEL : '';
    msg.placeholder = on ? 'Live: keys go straight to the pane' : 'Message the agent…';
    for (const a of ['autocorrect', 'autocapitalize', 'spellcheck']) msg.setAttribute(a, on ? 'off' : a === 'spellcheck' ? 'true' : 'on');
    grow();
    msg.focus();
  }
  $('#liveBtn').onclick = () => setLive(!live);

  // Ctrl / Alt latches on the key row: the next key (typed or tapped) gets the modifier
  const mods = { ctrl: false, alt: false };
  function setMod(k, on) {
    mods[k] = on;
    document.querySelector(`[data-mod="${k}"]`).setAttribute('aria-pressed', String(on));
  }
  document.querySelectorAll('[data-mod]').forEach((b) => (b.onclick = () => setMod(b.dataset.mod, !mods[b.dataset.mod])));
  const withMods = (key) => `${mods.ctrl ? 'C-' : ''}${mods.alt ? 'M-' : ''}${key}`;
  function sendKey(key) {
    if (!view.conn) return;
    view.conn.send({ type: 'key', key: withMods(key) });
    setMod('ctrl', false); setMod('alt', false);
    haptic();
  }
  // a typed character while a latch is on → C-x / M-x
  function modChar(ch) {
    const k = ch.toLowerCase();
    if (!/^[a-z0-9]$/.test(k)) { toast(`Ctrl/Alt works with letters and digits`); setMod('ctrl', false); setMod('alt', false); return; }
    sendKey(k);
  }

  msg.addEventListener('input', (e) => {
    if (!live) {
      if ((mods.ctrl || mods.alt) && e.inputType === 'insertText' && e.data?.length === 1) {
        msg.value = msg.value.slice(0, msg.selectionStart - 1) + msg.value.slice(msg.selectionStart);
        modChar(e.data);
      }
      grow();
      return;
    }
    if (e.isComposing) return; // IME: wait for compositionend
    liveFlush();
  });
  msg.addEventListener('compositionend', () => live && liveFlush());
  function liveFlush() {
    const v = msg.value;
    if (v === SENTINEL) return;
    if (!v.startsWith(SENTINEL)) {
      // the sentinel was deleted: that's a Backspace (anything typed over it follows)
      view.conn?.send({ type: 'key', key: 'BSpace' });
      if (v) view.conn?.send({ type: 'send', text: v.replace(/\n/g, ''), enter: v.endsWith('\n') });
    } else {
      const text = v.slice(SENTINEL.length);
      const segs = text.split('\n');
      segs.forEach((s, i) => {
        if (s) {
          if ((mods.ctrl || mods.alt) && s.length === 1) modChar(s);
          else view.conn?.send({ type: 'send', text: s, enter: false });
        }
        if (i < segs.length - 1) view.conn?.send({ type: 'key', key: 'Enter' });
      });
    }
    msg.value = SENTINEL;
  }
  const HW_KEYS = { ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right', Escape: 'Escape', Tab: 'Tab', PageUp: 'PageUp', PageDown: 'PageDown', Home: 'Home', End: 'End', Delete: 'DC', Backspace: 'BSpace', Enter: 'Enter' };
  // the tmux key for a hardware key press; null = leave it to the browser (typed text arrives as input)
  function hwKey(e) {
    if (e.metaKey || e.getModifierState('AltGraph')) return null;
    const ctrl = e.ctrlKey || mods.ctrl, alt = e.altKey || mods.alt;
    const named = HW_KEYS[e.key];
    if (named) {
      if (named === 'Tab') return e.ctrlKey || e.altKey ? null : e.shiftKey ? 'BTab' : 'Tab';
      // Ctrl + these has no plain terminal code: send the key itself
      const c = ctrl && !['Enter', 'BSpace', 'Escape'].includes(named);
      return `${c ? 'C-' : ''}${alt ? 'M-' : ''}${named}`;
    }
    // Ctrl+Shift+letter stays with the browser (paste as text, dev tools)
    if (!(e.ctrlKey || e.altKey) || (e.ctrlKey && e.shiftKey) || !/^[a-z]$/i.test(e.key)) return null;
    return `${ctrl ? 'C-' : ''}${alt ? 'M-' : ''}${e.key.toLowerCase()}`;
  }
  // Live takes keys from the whole page, not just the message box: after a click on the
  // terminal or a button, Esc and Tab must still reach the pane
  document.addEventListener('keydown', (e) => {
    if (!live || !view.conn || $('#session').hidden || e.isComposing || e.keyCode === 229) return;
    if (document.querySelector('dialog[open]')) return;
    if (e.target !== msg && e.target.closest?.('input, textarea, select')) return; // URL bar, "Type into page"
    if (e.ctrlKey && e.key.toLowerCase() === 'c' && !getSelection().isCollapsed && document.activeElement !== msg) return; // copy
    const k = hwKey(e);
    if (k) {
      e.preventDefault();
      e.stopPropagation();
      view.conn.send({ type: 'key', key: k });
      setMod('ctrl', false); setMod('alt', false);
    } else if (e.key.length !== 1 || e.ctrlKey || e.altKey || e.metaKey) return;
    // a typed character lands in the box, and goes out from there
    if (document.activeElement !== msg) msg.focus({ preventScroll: true });
  }, true);
  msg.addEventListener('keydown', (e) => {
    if (live) return;
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && matchMedia('(pointer:fine)').matches) {
      e.preventDefault();
      $('#chat').requestSubmit();
    }
  });
  $('#chat').onsubmit = (e) => {
    e.preventDefault();
    if (!view.conn) return;
    if (live) { view.conn.send({ type: 'key', key: 'Enter' }); return; }
    const text = msg.value;
    if (!text.trim()) { view.conn.send({ type: 'key', key: 'Enter' }); return; }
    if (view.conn.send({ type: 'send', text, enter: true })) {
      msg.value = ''; grow();
      view.jumpToBottom = true;
      pinned = true; toLatest();
    }
  };
  // ----- images: the picker or a paste → shrunk on the phone → chunks → a file on the machine,
  // whose path lands in the message box for the agent to open -----
  const IMG_MAX_SIDE = 2000, IMG_KEEP_BYTES = 900 * 1024, CHUNK = 192 * 1024;
  async function prepareImage(file) {
    const ext = (file.type.split('/')[1] || '').toLowerCase();
    // small png/jpg/gif/webp go as they are (keeps screenshots crisp, gifs animated)
    if (['png', 'jpeg', 'gif', 'webp'].includes(ext) && file.size <= IMG_KEEP_BYTES) return { blob: file, ext };
    const bmp = await createImageBitmap(file);
    const k = Math.min(1, IMG_MAX_SIDE / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    bmp.close?.();
    const blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.85));
    if (!blob) throw new Error('could not read the image');
    return { blob, ext: 'jpeg' };
  }
  const pendingUploads = new Map(); // id → caret position to insert the path at
  async function sendImage(file) {
    const conn = view.conn;
    if (!conn || !file) return;
    if (live) setLive(false);
    try {
      toast('Sending image…', 1500);
      const { blob, ext } = await prepareImage(file);
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const b64 = (u) => { let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s); };
      const id = E2E.b64u.enc(crypto.getRandomValues(new Uint8Array(9)));
      const n = Math.max(1, Math.ceil(bytes.length / CHUNK));
      pendingUploads.set(id, msg.selectionStart ?? msg.value.length);
      for (let i = 0; i < n; i++) {
        if (!conn.send({ type: 'upload', id, i, n, ext, data: b64(bytes.subarray(i * CHUNK, (i + 1) * CHUNK)) })) { pendingUploads.delete(id); return; }
      }
    } catch (e) {
      toast(`Image: ${e.message || e}`, 4000);
    }
  }
  function imageUploaded(m) {
    if (!pendingUploads.has(m.id)) return;
    let at = Math.min(pendingUploads.get(m.id), msg.value.length);
    pendingUploads.delete(m.id);
    const before = msg.value.slice(0, at), after = msg.value.slice(at);
    const ins = `${before && !/\s$/.test(before) ? ' ' : ''}${m.path} `;
    msg.value = before + ins + after;
    at += ins.length;
    msg.setSelectionRange(at, at);
    grow();
    toast('Image saved: add a message and Send', 2500);
  }
  // the image button offers the clipboard (a screenshot you just copied) or the photo picker
  const imgMenu = $('#imgMenu');
  $('#imgBtn').onclick = (e) => {
    e.stopPropagation();
    const open = imgMenu.hidden;
    document.querySelectorAll('.menu').forEach((x) => (x.hidden = true));
    if (!open) return;
    imgMenu.hidden = false;
    const r = $('#imgBtn').getBoundingClientRect();
    imgMenu.style.left = `${Math.max(6, r.left)}px`;
    imgMenu.style.top = `${r.top - imgMenu.offsetHeight - 6}px`;
  };
  async function pasteImage() {
    if (!navigator.clipboard?.read) { toast('This browser can\'t read images from the clipboard: long-press the message box → Paste', 4500); return; }
    try {
      for (const item of await navigator.clipboard.read()) {
        const type = item.types.find((t) => t.startsWith('image/'));
        if (type) { const blob = await item.getType(type); sendImage(new File([blob], `paste.${type.split('/')[1]}`, { type })); return; }
      }
      toast('No image on the clipboard: copy one first', 3000);
    } catch (err) {
      toast(err.name === 'NotAllowedError' ? 'Clipboard access was not allowed' : `Clipboard: ${err.message || err}`, 3500);
    }
  }
  imgMenu.onclick = (e) => {
    const act = e.target.closest('button')?.dataset.img;
    imgMenu.hidden = true;
    if (act === 'paste') pasteImage();
    if (act === 'pick') $('#imgInput').click();
  };
  $('#imgInput').onchange = (e) => { const f = e.target.files?.[0]; e.target.value = ''; sendImage(f); };
  msg.addEventListener('paste', (e) => {
    const f = [...(e.clipboardData?.files || [])].find((x) => x.type.startsWith('image/'));
    if (!f) return;
    e.preventDefault();
    sendImage(f);
  });

  // keep the keyboard up when tapping keys (buttons would steal focus otherwise)
  document.querySelectorAll('.keys button, #choices').forEach((b) => b.addEventListener('mousedown', (e) => e.preventDefault()));
  document.querySelectorAll('[data-k]').forEach((b) => (b.onclick = () => sendKey(b.dataset.k)));

  // ----- session menu -----
  function renderMenuState() {
    document.querySelectorAll('[data-mode]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.mode === mode)));
    document.querySelectorAll('[data-theme]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.theme === theme)));
    $('#fontSize').textContent = `${font}px`;
  }
  $('#sessMenu').onclick = (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.mode) { e.stopPropagation(); setMode(b.dataset.mode); return; }
    if (b.dataset.theme) { e.stopPropagation(); setTheme(b.dataset.theme); return; }
    const act = b.dataset.act;
    if (act === 'font+' || act === 'font-') {
      e.stopPropagation();
      const i = FONTS.indexOf(font) < 0 ? FONTS.findIndex((f) => f > font) : FONTS.indexOf(font);
      setFont(FONTS[Math.max(0, Math.min(FONTS.length - 1, i + (act === 'font+' ? 1 : -1)))]);
      return;
    }
    const c = view.conn;
    if (!c) return;
    if (act === 'copytext') openCopy();
    if (act === 'newwindow') newWindow(c);
    if (act === 'renamewindow' && view.target) {
      const cur = c.targets.find((t) => t.id === view.target)?.name || '';
      const name = prompt(`Rename ${view.target} on ${c.label}\n(empty = name it after its Claude session again)`, cur);
      if (name !== null) c.send({ type: 'renamewindow', target: view.target, name });
    }
    if (act === 'killwindow' && view.target && confirm(`Close tmux window ${view.target} on ${c.label}? Whatever runs in it is killed.`)) {
      c.send({ type: 'killwindow', target: view.target });
      history.state?.s ? history.back() : showHome();
    }
  };

  // ----- theme: system / dark / light (the terminal itself stays dark: agents color for a dark screen) -----
  let theme = store.get('theme', 'system');
  function setTheme(t) {
    theme = t;
    store.set('theme', t);
    if (t === 'system') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = t;
    const light = t === 'light' || (t === 'system' && matchMedia('(prefers-color-scheme: light)').matches);
    document.querySelector('meta[name="theme-color"]').content = light ? '#f6f7f9' : '#0f1115';
    renderMenuState();
  }
  setTheme(theme);
  matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => setTheme(theme));

  // ----- keep the layout above the on-screen keyboard (iOS doesn't resize the page for it) -----
  if (window.visualViewport) {
    const vv = window.visualViewport;
    const fitVV = () => {
      document.documentElement.style.setProperty('--vvh', `${vv.height}px`);
      document.documentElement.style.setProperty('--vvt', `${vv.offsetTop}px`);
      if (pinned) toLatest();
    };
    vv.addEventListener('resize', fitVV);
    vv.addEventListener('scroll', fitVV);
    fitVV();
  }
  layout();

  // ---------- browser pane ----------
  const bSection = $('#browser'), bToggle = $('#toggleBrowser');
  function setBrowser(on) {
    browserOn = on;
    store.set('browserOn', on);
    bSection.hidden = !on;
    bToggle.setAttribute('aria-pressed', String(on));
    if (!on) bSection.classList.remove('full');
    view.conn?.send({ type: 'browser', on });
  }
  bToggle.onclick = () => setBrowser(!browserOn);
  bSection.hidden = !browserOn;
  bToggle.setAttribute('aria-pressed', String(browserOn));
  $('#fullBtn').onclick = () => bSection.classList.toggle('full');

  const img = new Image();
  let pending = null, decoding = false;
  function drawFrame(m) {
    pending = m;
    if (decoding) return; // only ever draw the newest frame
    decoding = true;
    const f = pending; pending = null;
    img.onload = () => {
      if (canvas.width !== img.naturalWidth) canvas.width = img.naturalWidth;
      if (canvas.height !== img.naturalHeight) canvas.height = img.naturalHeight;
      ctx.drawImage(img, 0, 0);
      decoding = false;
      if (pending) drawFrame(pending);
    };
    img.onerror = () => { decoding = false; };
    if (f.bytes) {
      const url = URL.createObjectURL(new Blob([f.bytes], { type: 'image/jpeg' }));
      const done = img.onload;
      img.onload = () => { URL.revokeObjectURL(url); done(); };
      img.src = url;
    } else {
      img.src = `data:image/jpeg;base64,${f.data}`;
    }
    screenMsg.hidden = true;
  }

  // tap = click, drag = scroll
  let start = null, last = null, moved = false;
  const rel = (e) => {
    const r = canvas.getBoundingClientRect();
    return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height };
  };
  canvas.addEventListener('pointerdown', (e) => {
    canvas.setPointerCapture(e.pointerId);
    start = last = { cx: e.clientX, cy: e.clientY, ...rel(e) };
    moved = false;
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!start) return;
    if (Math.hypot(e.clientX - start.cx, e.clientY - start.cy) > 8) moved = true;
    if (!moved) return;
    const r = canvas.getBoundingClientRect();
    const scale = (canvas.width / r.width) || 1;
    const dx = (last.cx - e.clientX) * scale, dy = (last.cy - e.clientY) * scale;
    if (Math.abs(dx) + Math.abs(dy) < 6) return;
    view.conn?.send({ type: 'scroll', x: start.x, y: start.y, dx: dx * 1.5, dy: dy * 1.5 });
    last = { ...last, cx: e.clientX, cy: e.clientY };
  });
  canvas.addEventListener('pointerup', (e) => {
    if (start && !moved) view.conn?.send({ type: 'tap', ...rel(e) });
    start = null;
  });
  canvas.addEventListener('pointercancel', () => (start = null));
  canvas.addEventListener('wheel', (e) => { e.preventDefault(); view.conn?.send({ type: 'scroll', ...rel(e), dx: e.deltaX, dy: e.deltaY }); }, { passive: false });

  document.querySelectorAll('[data-b]').forEach((b) => (b.onclick = () => view.conn?.send({ type: b.dataset.b })));
  $('#tabs').onchange = (e) => view.conn?.send({ type: 'tab', index: Number(e.target.value) });
  $('#urlForm').onsubmit = (e) => { e.preventDefault(); view.conn?.send({ type: 'nav', url: $('#url').value }); $('#url').blur(); };
  $('#btypeForm').onsubmit = (e) => {
    e.preventDefault();
    const t = $('#btype').value;
    if (t && view.conn?.send({ type: 'btext', text: t })) $('#btype').value = '';
  };
  document.querySelectorAll('[data-bk]').forEach((b) => (b.onclick = () => view.conn?.send({ type: 'bkey', key: b.dataset.bk })));

  // pause the screencast while the app is in the background; reconnect quickly on return
  document.addEventListener('visibilitychange', () => {
    if (browserOn && view.conn) view.conn.send({ type: 'browser', on: !document.hidden });
    if (!document.hidden) for (const c of conns.values()) if (c.state === 'offline' || c.ws?.readyState > 1) c.reconnectNow();
    if (!document.hidden) syncSoon();
  });

  // ---------- service worker (installable PWA, notification clicks) ----------
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
    navigator.serviceWorker.addEventListener('message', (e) => {
      const d = e.data || {};
      const c = d.open && conns.get(d.open.m);
      if (c) openSession(c, d.open.t);
    });
  }

  // ---------- start ----------
  syncConns();
  syncSoon();
  renderHome();
  // opened from a notification: /?open=<machine>|<target>
  const o = new URLSearchParams(location.search).get('open');
  if (o) {
    const [mid, tid] = o.split('|');
    history.replaceState(null, '', location.pathname);
    const c = conns.get(mid);
    if (c) openSession(c, tid);
  }
})();
