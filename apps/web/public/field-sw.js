/*
 * Service worker for the phlebotomist app (APT-003). It keeps the app itself on
 * the phone so it opens without a connection. Patient data is never cached here:
 * the run sheet lives in IndexedDB, and API calls always go to the network.
 */
const CACHE = 'lims-field-v1';
const SHELL = ['/field/', '/manifest.webmanifest', '/field-icon.svg'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('lims-field-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;

  // The page: the newest copy when online, the stored one when not.
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put('/field/', copy));
          return res;
        })
        .catch(() => caches.match('/field/')),
    );
    return;
  }

  // Build files have content hashes in their names: once stored they never change.
  if (url.pathname.startsWith('/_next/static/') || SHELL.includes(url.pathname)) {
    event.respondWith(
      caches.match(req).then((hit) => hit || fetch(req).then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(req, copy));
        return res;
      })),
    );
  }
});
