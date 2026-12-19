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
  const saveMachines = () => store.set('machines', machines.map((m) => Object.fromEntries(FIELDS.filter((f) => m[f]).map((f) => [f, m[f]]))));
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

  // Opening a pairing link (…/#pair=… or …/#token=…) adds that machine.
  {
    const h = new URLSearchParams(location.hash.slice(1));
    if (h.get('pair') || h.get('token')) {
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
          sharePush(this); // every (re)connect: new machines and refreshed subscriptions get it too
          break;
        case 'push-ok':
          break;
        case 'push-test': {
          const bad = msg.results.filter((r) => r.error);
          toast(!msg.results.length ? `${this.label}: no phone subscribed yet`
            : bad.length ? `${this.label}: push failed (${bad.map((r) => `${r.host} ${r.status}`).join(', ')})`
            : `${this.label}: test sent to ${msg.results.length} device(s)`, 5000);
          break;
        }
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
    for (const [id, c] of conns) if (!machines.find((m) => m.id === id)) { c.close(); conns.delete(id); }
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
  const pill = (status) => el('span', { className: `pill ${status}`, textContent: STATUS_LABEL[status] || status });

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
      if (waiting.length) {
        list.append(el('div', { className: 'section-title', textContent: 'Needs you' }));
        const card = el('div', { className: 'card urgent' });
        for (const [c, t] of waiting) card.append(agentRow(c, t, true));
        list.append(card);
        list.append(el('div', { className: 'section-title', textContent: 'Machines' }));
      }
      for (const m of machines) {
        const c = conns.get(m.id);
        if (!c) continue;
        const head = el('div', { className: 'mhead' },
          el('span', { className: `dot ${c.state === 'online' ? 'online' : /offline/.test(c.state) ? 'offline' : 'connecting'}` }),
          el('span', { className: 'mname', textContent: c.label }),
          el('span', { className: 'host', textContent:
            c.state === 'offline' ? `offline${c.error ? ` · ${c.error}` : ''} · tap ↻`
            : c.state === 'machine-offline' ? 'machine offline (bridge not connected to relay)'
            : c.state === 'waiting-machine' ? 'connecting…'
            : c.where }),
          el('button', { textContent: '↻', title: 'Reconnect', onclick: () => c.reconnectNow() }),
          el('button', { textContent: '＋', title: 'New window', onclick: () => newWindow(c) }),
          el('button', { textContent: '✎', title: 'Edit', onclick: () => editMachine(m) }));
        const card = el('div', { className: 'card' }, head);
        const ts = [...c.targets].sort((a, b) => (RANK[a.status] ?? 9) - (RANK[b.status] ?? 9));
        if (!ts.length) card.append(el('div', { className: 'empty', textContent: c.state === 'online' ? 'No tmux windows' : 'Not connected' }));
        for (const t of ts) card.append(agentRow(c, t, false));
        list.append(card);
      }
      list.scrollTop = y;
    });
  }

  function newWindow(conn, startAgent) {
    const name = prompt(`New tmux window on ${conn.label}`, 'agent');
    if (!name) return;
    if (startAgent === undefined) startAgent = !!conn.agentCmd && confirm('Start the agent command in it?');
    if (conn.send({ type: 'newwindow', name, startAgent })) {
      // the server subscribes us to the new window; open it
      openSession(conn, null);
    }
  }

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
      const c = conns.get(editing.id);
      if (c) unsharePush(c); // stop this machine pushing to this phone
      machines = machines.filter((x) => x !== editing);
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
    if (act === 'testpush') {
      const online = [...conns.values()].filter((c) => c.state === 'online');
      if (!store.get('push', false)) toast('Enable notifications first');
      else if (!online.length) toast('No machine online');
      else for (const c of online) c.send({ type: 'push-test' });
    }
  };

  // ---------- session view ----------
  const term = $('#term'), statusEl = $('#status'), targetSel = $('#target');
  const canvas = $('#screen'), ctx = canvas.getContext('2d'), screenMsg = $('#screenMsg');
  let font = store.get('font', 12);
  const applyFont = () => document.documentElement.style.setProperty('--font', `${font}px`);
  applyFont();
  if (!store.get('wrap', true)) term.classList.remove('wrap');
  let browserOn = store.get('browserOn', false);

  function setStatus(s) {
    statusEl.className = `pill ${s}`;
    statusEl.textContent = STATUS_LABEL[s] || s;
  }

  const view = {
    conn: null,
    target: null,
    attach() {
      // (re)connected or newly opened: subscribe and maybe start the screencast
      if (this.target) this.conn.send({ type: 'subscribe', target: this.target });
      if (browserOn) this.conn.send({ type: 'browser', on: true });
      this.renderTargets();
    },
    renderTargets() {
      const c = this.conn;
      $('#sMachine').textContent = this.target ? `${c.label} · ${this.target}` : c.label;
      targetSel.replaceChildren(...c.targets.map((t) =>
        el('option', { value: t.id, textContent: `${t.status === 'waiting' ? '● ' : ''}${t.name}` })));
      if (this.target) targetSel.value = this.target;
    },
    handle(m) {
      switch (m.type) {
        case 'pane': {
          if (this.target !== m.target) { this.target = m.target; this.renderTargets(); }
          const atBottom = term.scrollHeight - term.scrollTop - term.clientHeight < 40;
          term.textContent = m.text;
          if (atBottom || this.jumpToBottom) term.scrollTop = term.scrollHeight;
          this.jumpToBottom = false;
          break;
        }
        case 'status': if (m.target === this.target) setStatus(m.status); break;
        case 'error': toast(m.message, 4000); break;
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
      this.conn.send({ type: 'unsubscribe' });
      if (browserOn) this.conn.send({ type: 'browser', on: false });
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
    term.textContent = '';
    setStatus(conn.targets.find((t) => t.id === target)?.status || (conn.state === 'online' ? 'unknown' : 'offline'));
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    screenMsg.hidden = false;
    screenMsg.textContent = 'Connecting to Chrome…';
    $('#home').hidden = true;
    $('#session').hidden = false;
    if (push) history.pushState({ s: [conn.m.id, target] }, '');
    if (conn.state === 'online') {
      if (target) conn.send({ type: 'subscribe', target });
      if (switching && browserOn) conn.send({ type: 'browser', on: true });
    }
    view.renderTargets();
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

  targetSel.onchange = () => {
    view.target = targetSel.value;
    view.jumpToBottom = true;
    view.conn.send({ type: 'subscribe', target: targetSel.value });
    history.replaceState({ s: [view.conn.m.id, view.target] }, '');
  };

  const msg = $('#msg');
  const grow = () => { msg.style.height = 'auto'; msg.style.height = `${msg.scrollHeight}px`; };
  msg.addEventListener('input', grow);
  $('#chat').onsubmit = (e) => {
    e.preventDefault();
    if (!view.conn) return;
    const text = msg.value;
    if (!text.trim()) { view.conn.send({ type: 'key', key: 'Enter' }); return; }
    if (view.conn.send({ type: 'send', text, enter: true })) {
      msg.value = ''; grow();
      term.scrollTop = term.scrollHeight;
    }
  };
  msg.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && matchMedia('(pointer:fine)').matches) {
      e.preventDefault();
      $('#chat').requestSubmit();
    }
  });
  document.querySelectorAll('[data-k]').forEach((b) => (b.onclick = () => view.conn?.send({ type: 'key', key: b.dataset.k })));

  $('#sessMenu').onclick = (e) => {
    const act = e.target.dataset.act;
    const c = view.conn;
    if (!c) return;
    if (act === 'newwindow') newWindow(c, false);
    if (act === 'newagent') {
      if (!c.agentCmd) toast('Set AGENT_CMD on that machine first');
      else newWindow(c, true);
    }
    if (act === 'killwindow' && view.target && confirm(`Close tmux window ${view.target} on ${c.label}? Whatever runs in it is killed.`)) {
      c.send({ type: 'killwindow', target: view.target });
      history.state?.s ? history.back() : showHome();
    }
    if (act === 'wrap') store.set('wrap', term.classList.toggle('wrap'));
    if (act === 'font+') { font = Math.min(20, font + 1); store.set('font', font); applyFont(); }
    if (act === 'font-') { font = Math.max(8, font - 1); store.set('font', font); applyFont(); }
  };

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
