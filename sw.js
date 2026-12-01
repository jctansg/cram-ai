/*
 * Service worker — Cram AI PWA
 * Cache-first for allow-listed CDN assets, network-first for same-origin
 * files (cache used as the offline fallback). User-configured AI API calls
 * are never intercepted or cached.
 * Cache name: cram-ai-v1. CDN hosts allowed: fonts.googleapis.com,
 * fonts.gstatic.com, cdnjs.cloudflare.com, cdn.jsdelivr.net.
 */
// Service worker for Cram AI (cram-ai).
// Goal: after the first online visit, the app shell and fonts are in the
// Cache API, so the page keeps working offline. Note: AI features still need
// a reachable endpoint — only same-origin files and allow-listed CDN hosts
// are cached; user-configured API calls are never intercepted.

const CACHE = 'cram-ai-v1';

// Origins we treat as immutable CDN assets (versioned URLs, safe to cache
// aggressively). Covers Google Fonts plus the pdf.js CDN hosts this app
// loads lazily for in-browser PDF text extraction.
const CDN_HOSTS = [
  'fonts.googleapis.com',
  'fonts.gstatic.com',
  'cdnjs.cloudflare.com',
  'cdn.jsdelivr.net'
];

// On install, take over immediately; on activate, drop caches from older
// versions of this worker so storage doesn't grow forever.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const { request } = event;
  // Only cache GET requests — POST/PUT etc. can't be replayed safely.
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  if (CDN_HOSTS.includes(url.hostname)) {
    // CDN files: cache-first. These are versioned, immutable URLs, so a
    // cached copy is always correct — and it's what makes offline work.
    event.respondWith(
      caches.match(request).then(hit => {
        if (hit) return hit;
        return fetch(request).then(res => {
          // Only store successful responses (avoid caching error pages).
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then(cache => cache.put(request, copy));
          }
          return res;
        });
      })
    );
    return;
  }

  if (url.origin === location.origin) {
    // Same-origin files (the HTML pages, CSS, JS, manifest, icons): network-first so
    // users get fresh code, with the cache as an offline fallback.
    event.respondWith(
      fetch(request).then(res => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then(cache => cache.put(request, copy));
        }
        return res;
      }).catch(() => caches.match(request).then(hit => hit || Response.error()))
    );
  }
});
