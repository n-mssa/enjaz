// Service worker for installing إنجاز as a phone app.
// It does NOT cache pages or API data: everything always comes live from the server.
// The only thing it keeps is a small "no connection" page to show when the phone is offline.
const OFFLINE = 'offline-v1';

self.addEventListener('install', e => {
  e.waitUntil(caches.open(OFFLINE).then(c => c.add('offline.html')).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== OFFLINE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  // Only page loads get the offline fallback; API calls, files and everything else go straight to the network.
  if (e.request.mode !== 'navigate') return;
  e.respondWith(fetch(e.request).catch(() => caches.match('offline.html')));
});
