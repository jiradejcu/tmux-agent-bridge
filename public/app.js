// tmux-agent-bridge phone UI (no build step, no dependencies)
(() => {
  const $ = (s) => document.querySelector(s);
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
    del(k) { try { localStorage.removeItem(k); } catch {} },
  };

  // ---- token: #token=... in the URL once, then remembered ----
  const hash = new URLSearchParams(location.hash.slice(1));
  if (hash.get('token')) {
    store.set('token', hash.get('token'));
    history.replaceState(null, '', location.pathname);
  }
  let token = store.get('token', '');

  const term = $('#term'), statusEl = $('#status'), targetSel = $('#target');
  const canvas = $('#screen'), ctx = canvas.getContext('2d'), screenMsg = $('#screenMsg');
  let ws, retry = 0, opened = false, failsBeforeOpen = 0;
  let currentTarget = null;
  let browserOn = store.get('browserOn', false);

  // ---- prefs ----
  let font = store.get('font', 12);
  const applyFont = () => document.documentElement.style.setProperty('--font', `${font}px`);
  applyFont();
  if (!store.get('wrap', true)) term.classList.remove('wrap');

  function toast(text, ms = 2500) {
    const t = $('#toast');
    t.textContent = text;
    t.hidden = false;
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => (t.hidden = true), ms);
  }
  const send = (m) => ws && ws.readyState === 1 ? (ws.send(JSON.stringify(m)), true) : (toast('Not connected'), false);

  function setStatus(s) {
    statusEl.className = `pill ${s}`;
    statusEl.textContent = { working: 'working', waiting: 'needs you', idle: 'idle', gone: 'window gone', offline: 'offline', unknown: '…' }[s] || s;
    document.title = s === 'waiting' ? '● Agent needs you' : 'Agent';
  }

  // ---- WebSocket ----
  function connect() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}/ws?token=${encodeURIComponent(token)}`);
    opened = false;
    ws.onopen = () => {
      opened = true; retry = 0; failsBeforeOpen = 0;
      if (browserOn) send({ type: 'browser', on: true });
    };
    ws.onmessage = (e) => handle(JSON.parse(e.data));
    ws.onclose = () => {
      setStatus('offline');
      if (!opened && ++failsBeforeOpen >= 2) {
        // probably a wrong/missing token
        const t = prompt('Bridge token:', token || '');
        if (t !== null) { token = t.trim(); store.set('token', token); }
        failsBeforeOpen = 0;
      }
      setTimeout(connect, Math.min(10000, 500 * 2 ** retry++));
    };
  }

  function renderTargets(targets) {
    targetSel.innerHTML = '';
    for (const t of targets) {
      const o = document.createElement('option');
      o.value = t.id;
      o.textContent = `${t.id} ${t.name}${t.cmd && t.cmd !== t.name ? ` (${t.cmd})` : ''}`;
      targetSel.append(o);
    }
    if (currentTarget) targetSel.value = currentTarget;
  }

  function handle(m) {
    switch (m.type) {
      case 'hello':
        document.title = `Agent · ${m.name}`;
        renderTargets(m.targets);
        break;
      case 'targets': renderTargets(m.targets); break;
      case 'pane': {
        currentTarget = m.target;
        targetSel.value = m.target;
        const atBottom = term.scrollHeight - term.scrollTop - term.clientHeight < 40;
        term.textContent = m.text;
        if (atBottom) term.scrollTop = term.scrollHeight;
        break;
      }
      case 'status': if (m.target === currentTarget) setStatus(m.status); break;
      case 'error': toast(m.message, 4000); break;
      case 'browser':
        screenMsg.hidden = !!m.connected;
        if (!m.connected) screenMsg.textContent = m.error || 'Chrome disconnected';
        break;
      case 'tabs': {
        const sel = $('#tabs');
        sel.innerHTML = '';
        m.tabs.forEach((t, i) => {
          const o = document.createElement('option');
          o.value = i;
          o.textContent = (t.title || t.url || 'tab').slice(0, 40);
          sel.append(o);
        });
        sel.value = m.current;
        const cur = m.tabs[m.current];
        if (cur && document.activeElement !== $('#url')) $('#url').value = cur.url;
        break;
      }
      case 'frame': drawFrame(m); break;
    }
  }

  // ---- terminal / chat ----
  targetSel.onchange = () => send({ type: 'subscribe', target: targetSel.value });
  const msg = $('#msg');
  const grow = () => { msg.style.height = 'auto'; msg.style.height = `${msg.scrollHeight}px`; };
  msg.addEventListener('input', grow);
  $('#chat').onsubmit = (e) => {
    e.preventDefault();
    const text = msg.value;
    if (!text.trim()) { send({ type: 'key', key: 'Enter' }); return; }
    if (send({ type: 'send', text, enter: true })) {
      msg.value = ''; grow();
      term.scrollTop = term.scrollHeight;
    }
  };
  // Enter sends on desktop keyboards; Shift+Enter = newline. On phones use the button.
  msg.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && matchMedia('(pointer:fine)').matches) {
      e.preventDefault();
      $('#chat').requestSubmit();
    }
  });
  document.querySelectorAll('[data-k]').forEach((b) => (b.onclick = () => send({ type: 'key', key: b.dataset.k })));

  // ---- menu ----
  $('#menuBtn').onclick = (e) => { e.stopPropagation(); $('#menu').hidden = !$('#menu').hidden; };
  document.addEventListener('click', () => ($('#menu').hidden = true));
  $('#menu').onclick = (e) => {
    const act = e.target.dataset.act;
    if (act === 'newwindow') { const n = prompt('Window name', 'agent2'); if (n) send({ type: 'newwindow', name: n }); }
    if (act === 'wrap') store.set('wrap', term.classList.toggle('wrap'));
    if (act === 'font+') { font = Math.min(20, font + 1); store.set('font', font); applyFont(); }
    if (act === 'font-') { font = Math.max(8, font - 1); store.set('font', font); applyFont(); }
    if (act === 'logout') { store.del('token'); token = ''; ws.close(); }
  };

  // ---- browser ----
  const bSection = $('#browser'), bToggle = $('#toggleBrowser');
  function setBrowser(on) {
    browserOn = on;
    store.set('browserOn', on);
    bSection.hidden = !on;
    bToggle.setAttribute('aria-pressed', String(on));
    if (!on) bSection.classList.remove('full');
    send({ type: 'browser', on });
  }
  bToggle.onclick = () => setBrowser(!browserOn);
  bSection.hidden = !browserOn;
  bToggle.setAttribute('aria-pressed', String(browserOn));
  $('#fullBtn').onclick = () => bSection.classList.toggle('full');

  const img = new Image();
  let pending = null, decoding = false;
  function drawFrame(m) {
    pending = m;
    if (decoding) return; // keep only the newest frame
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
    img.src = `data:image/jpeg;base64,${f.data}`;
    screenMsg.hidden = true;
  }

  // tap = click, drag = scroll (natural direction)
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
    send({ type: 'scroll', x: start.x, y: start.y, dx: dx * 1.5, dy: dy * 1.5 });
    last = { ...last, cx: e.clientX, cy: e.clientY };
  });
  canvas.addEventListener('pointerup', (e) => {
    if (start && !moved) send({ type: 'tap', ...rel(e) });
    start = null;
  });
  canvas.addEventListener('pointercancel', () => (start = null));
  canvas.addEventListener('wheel', (e) => { e.preventDefault(); send({ type: 'scroll', ...rel(e), dx: e.deltaX, dy: e.deltaY }); }, { passive: false });

  document.querySelectorAll('[data-b]').forEach((b) => (b.onclick = () => send({ type: b.dataset.b })));
  $('#tabs').onchange = (e) => send({ type: 'tab', index: Number(e.target.value) });
  $('#urlForm').onsubmit = (e) => { e.preventDefault(); send({ type: 'nav', url: $('#url').value }); $('#url').blur(); };
  $('#btypeForm').onsubmit = (e) => {
    e.preventDefault();
    const t = $('#btype').value;
    if (t && send({ type: 'btext', text: t })) $('#btype').value = '';
  };
  document.querySelectorAll('[data-bk]').forEach((b) => (b.onclick = () => send({ type: 'bkey', key: b.dataset.bk })));

  // pause screencast when the app is in the background (saves battery/data)
  document.addEventListener('visibilitychange', () => {
    if (browserOn) send({ type: 'browser', on: !document.hidden });
  });

  setStatus('offline');
  connect();
})();
