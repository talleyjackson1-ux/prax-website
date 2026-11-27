// TRMNL phone service worker (plan §5.2). vite.pwa.config.ts fills __VERSION__ and __PRECACHE__ at build time.
// - precache the shell, icons, fonts and hashed JS/CSS;
// - navigations: network first, cached shell when offline;
// - cache first only for the versioned precached files;
// - everything else (gateway, realtime, uploads, transfer state, chat events, other origins): network only, never cached;
// - no private media or transcripts in the Cache API;
// - a new worker waits; the page asks before activating it and never during an upload or unsent draft.
/* global self, caches */
const VERSION = "098d3736fef3";
const PRECACHE = [
 "./assets/cascadia-mono-wght-normal-95CNhH_0.woff2",
 "./assets/doto-latin-wght-normal-DtlIPefW.woff2",
 "./assets/inter-latin-opsz-normal-BwkfbSeq.woff2",
 "./assets/pwa-BAHh2GUZ.js",
 "./assets/pwa-Cn1fvRnS.css",
 "./assets/replay-Bqr135eA.js",
 "./assets/trmnl-cube-B-m4h-VA.svg",
 "./icon-180.png",
 "./icon-192.png",
 "./icon-512-maskable.png",
 "./icon-512.png",
 "./icon-maskable-512.png",
 "./index.html",
 "./manifest.webmanifest"
];
const CACHE = `trmnl-pwa-shell-${VERSION}`;
const SHELL = new URL('./index.html', self.registration.scope).href;
const PRECACHED = new Set(PRECACHE.map((p) => new URL(p, self.registration.scope).href));

self.addEventListener('install', (event) => {
  // Takeover from the Legacy phone app (its cache is 'trmnl-shell-v*'): its page never asks a waiting worker to
  // activate, so a home-screen icon would stay on Legacy. Replace it at once; later updates wait and ask as above.
  event.waitUntil((async () => {
    await caches.open(CACHE).then((c) => c.addAll([...PRECACHED]));
    if ((await caches.keys()).some((k) => k.startsWith('trmnl-shell-'))) await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const k of await caches.keys()) if ((k.startsWith('trmnl-pwa-shell-') && k !== CACHE) || k.startsWith('trmnl-shell-')) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
  if (event.data && event.data.type === 'VERSION') event.source && event.source.postMessage({ type: 'VERSION', version: VERSION });
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;                              // uploads and gateway calls: network only
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;               // gateway / realtime / R2: network only
  if (req.mode === 'navigate') {
    event.respondWith((async () => {
      try { return await fetch(req); }
      catch { return (await caches.match(SHELL, { cacheName: CACHE })) || Response.error(); }
    })());
    return;
  }
  const href = url.origin + url.pathname;
  if (PRECACHED.has(href)) {
    event.respondWith(caches.match(href, { cacheName: CACHE }).then((hit) => hit || fetch(req)));
  }
  // anything else: not intercepted, so the browser goes to the network and nothing is cached
});
