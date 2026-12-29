// Gate Watch offline worker: keeps the app's own files so it opens instantly
// and without a connection. Train data (/api) is never cached here.
const CACHE = 'gatewatch-v26';
const SHELL = ['/', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png', '/icons/badge-96.png'];
const LIBS = ['https://unpkg.com/leaflet@1.9.4/dist/leaflet.css', 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js'];

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    await c.addAll(SHELL);
    await Promise.all(LIBS.map((u) => c.add(u).catch(() => {})));
    self.skipWaiting();
  })());
});
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  if (LIBS.includes(e.request.url)) {            // map library: saved copy first
    e.respondWith(caches.match(e.request).then((hit) => hit || fetch(e.request)));
    return;
  }
  if (url.origin !== location.origin || url.pathname.startsWith('/api/')) return; // live data and map tiles: network only
  e.respondWith((async () => {                   // app files: newest first, saved copy when offline
    try {
      const res = await fetch(e.request);
      if (res.ok) (await caches.open(CACHE)).put(e.request, res.clone());
      return res;
    } catch {
      return (await caches.match(e.request, { ignoreSearch: true })) || (await caches.match('/')) || Response.error();
    }
  })());
});
// An alert sent by the server while the app is closed.
self.addEventListener('push', (e) => {
  let m = {};
  try { m = e.data ? e.data.json() : {}; } catch {}
  e.waitUntil(self.registration.showNotification(m.title || 'Gate Watch', {
    body: m.body || '', tag: m.tag || 'gatewatch', renotify: true,
    icon: '/icons/icon-192.png', badge: '/icons/badge-96.png',   // badge: white shape only, as Android requires
    vibrate: m.state === 'open' ? [200, 100, 200] : [300],
  }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (all[0]) return all[0].focus();
    return self.clients.openWindow('/?utm_source=alert&utm_medium=push');
  })());
});
