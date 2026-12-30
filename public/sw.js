// Minimal service worker: makes the app installable, keeps the shell available
// when a machine is briefly unreachable, and opens the right agent from a notification.
const CACHE = 'agents-v18';
const SHELL = ['./', 'index.html', 'app.js', 'e2e.js', 'links.js', 'style.css', 'manifest.webmanifest', 'icon.svg', 'icon-192.png', 'icon-512.png', 'icon-maskable-v3-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});
// network first (so updates show up immediately), cache as fallback
self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin || url.pathname === '/list') return; // the synced list: never from cache
  e.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req, { ignoreSearch: true }).then((r) => r || caches.match('index.html')))
  );
});

// Web Push from a machine (payload is end-to-end encrypted to this phone by the bridge)
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data?.json() || {}; } catch {}
  e.waitUntil((async () => {
    await self.registration.showNotification(d.title || 'An agent needs you', {
      body: d.body || '',
      tag: d.t ? `${d.m}|${d.t}` : 'test',
      renotify: true,
      icon: 'icon-192.png',
      badge: 'icon-192.png',
      data: { m: d.m, t: d.t },
    });
    const n = (await self.registration.getNotifications()).length;
    await self.navigator.setAppBadge?.(n).catch(() => {});
  })());
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const d = e.notification.data || {};
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (!d.t) {
      if (wins.length) await wins[0].focus();
      else await self.clients.openWindow('./');
    } else if (wins.length) {
      const w = wins[0];
      await w.focus();
      w.postMessage({ open: d });
    } else {
      await self.clients.openWindow(`./?open=${encodeURIComponent(`${d.m}|${d.t}`)}`);
    }
  })());
});
