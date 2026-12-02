/*
 * Workstation service worker (SYN-041). Keeps the app's pages and build files on
 * the computer so it opens when the branch server is down. Data never goes
 * through here: API calls always go to the network, and the app keeps its own
 * small cache in IndexedDB. The field app and the patient portal are left alone.
 */
const CACHE = 'lims-app-v1';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('lims-app-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/sync/v1') || url.pathname.startsWith('/field/') || url.pathname.startsWith('/portal/')) return;

  if (req.mode === 'navigate' || url.pathname.endsWith('.txt')) {
    // Pages: fresh when online, the stored copy when not.
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(req, copy));
          }
          return res;
        })
        .catch(() => caches.match(req, { ignoreSearch: req.mode === 'navigate' }).then((hit) => hit || caches.match('/'))),
    );
    return;
  }
  if (url.pathname.startsWith('/_next/static/')) {
    event.respondWith(caches.match(req).then((hit) => hit || fetch(req).then((res) => {
      const copy = res.clone();
      caches.open(CACHE).then((c) => c.put(req, copy));
      return res;
    })));
  }
});
