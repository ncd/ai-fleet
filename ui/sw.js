// Network-first service worker: always fresh while developing, offline shell when the network is gone.
const CACHE = 'ai-fleet-proto-v3';
const SHELL = ['./', './index.html', './js/boot.js', './css/tokens.css', './css/app.css', './js/main.js', './js/store.js', './js/sim.js', './js/mock.js', './js/ui.js', './js/requests.js', './js/work.js',
  './js/views/dashboard.js', './js/views/sessions.js', './js/views/approvals.js', './js/views/nodes.js', './js/views/projects.js',
  './js/views/accounts.js', './js/views/cli.js', './manifest.webmanifest', './icon.svg'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(e.request, copy));
        return res;
      })
      .catch(() => caches.match(e.request).then((r) => r ?? caches.match('./index.html'))),
  );
});
