// Offline shell so Practice works without a connection. Network-first for everything,
// cache as fallback; API and WebSocket traffic is never cached.
const CACHE = 'wsb-v8';
const SHELL = ['/', '/css/app.css', '/js/app.js', '/js/board.js', '/js/net.js', '/js/sound.js', '/js/i18n.js', '/js/fx.js', '/js/journey.js', '/js/google.js', '/shared/engine.js', '/shared/levels.js', '/bt-emoji/bt-emoji.css',
  ...['bg', 'hero', 'quick', 'friends', 'join', 'daily', 'practice', 'bot', 'endless', 'tour', 'journey', 'trophy', 'spill', 'hint', 'star'].map((n) => `/img/${n}.webp`), '/img/icon-192.png', '/manifest.webmanifest'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin || u.pathname.startsWith('/api/') || u.pathname === '/ws') return;
  e.respondWith(fetch(e.request).then((r) => { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); return r; })
    .catch(() => caches.match(e.request).then((r) => r || caches.match('/'))));
});
