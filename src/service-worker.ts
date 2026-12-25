const PREFIX = 'yardmaster-shell-';

/**
 * The service worker of the dashboard, for the hub and for the relay build. It keeps only the page itself, its manifest
 * and its icon, so the page opens without a network. Answers under /api never touch its cache: signed-in data stays in
 * the storage that signing out clears. Only good answers are kept, so an error page never replaces a page that works.
 */
export function serviceWorkerSource(version: string): string {
  return `const CACHE = ${JSON.stringify(PREFIX + version)};
const SHELL = ['/', '/manifest.webmanifest', '/icon.svg'];
// 'ym-cloud-' is the name the first relays used.
const ours = (name) => name.startsWith('${PREFIX}') || name.startsWith('ym-cloud-');
self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then((names) => Promise.all(names.filter((name) => ours(name) && name !== CACHE).map((name) => caches.delete(name)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;
  const page = url.pathname === '/' || url.pathname === '/index.html';
  if (page ? request.mode !== 'navigate' : !SHELL.includes(url.pathname)) return;
  const key = page ? '/' : url.pathname;
  const good = (response) => response.ok && (!page || (response.headers.get('content-type') || '').includes('text/html'));
  event.respondWith(fetch(request).then((response) => {
    if (good(response)) {
      const copy = response.clone();
      event.waitUntil(caches.open(CACHE).then((cache) => cache.put(key, copy)));
    }
    return response;
  }).catch(() => caches.open(CACHE).then((cache) => cache.match(key))));
});
`;
}
