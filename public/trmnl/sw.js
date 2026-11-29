// TRMNL phone service worker (plan §5.2). vite.pwa.config.ts fills __VERSION__ and __PRECACHE__ at build time.
// - precache the shell, icons, fonts and hashed JS/CSS;
// - navigations: network first, cached shell when offline;
// - cache first only for the versioned precached files;
// - everything else (gateway, realtime, uploads, transfer state, chat events, other origins): network only, never cached;
// - no private media or transcripts in the Cache API;
// - a new worker activates at once (11-29: his home-screen app stayed on old code while a backlog kept it "busy").
//   Activation never reloads a page by itself: uploads and gateway calls are not intercepted, so an open page keeps
//   working; the page (sw/register.ts) reloads into the new code only when nothing is uploading and no draft is unsent.
/* global self, caches */
const VERSION = "566992bbe1f4";
const PRECACHE = [
 "./assets/cascadia-mono-wght-normal-95CNhH_0.woff2",
 "./assets/doto-latin-wght-normal-DtlIPefW.woff2",
 "./assets/inter-latin-opsz-normal-BwkfbSeq.woff2",
 "./assets/pwa-CXAyveFE.js",
 "./assets/pwa-CdR-mgQk.css",
 "./assets/replay-B7T0t3i2.js",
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
  // Precache this build, then take over at once (also replaces the Legacy phone app, cache 'trmnl-shell-v*').
  event.waitUntil((async () => {
    await caches.open(CACHE).then((c) => c.addAll([...PRECACHED]));
    await self.skipWaiting();
  })());
});

// Resolves once this worker controls the pages (after activate + claim). A worker woken later (a fresh global, already
// active) knows it from self.serviceWorker where the browser has it, and otherwise waits at most 3 s before trying.
let markControlling = () => {};
const activatedHere = new Promise((r) => { markControlling = r; });
const controlling = () => (self.serviceWorker && self.serviceWorker.state === 'activated')
  ? Promise.resolve()
  : Promise.race([activatedHere, new Promise((r) => setTimeout(r, 3000))]);

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const k of await caches.keys()) if ((k.startsWith('trmnl-pwa-shell-') && k !== CACHE) || k.startsWith('trmnl-shell-')) await caches.delete(k);
    await self.clients.claim();
    markControlling();
  })());
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    // Only a page from an older build sends this: it taps "Reload now" and waits for a controllerchange that already
    // happened (this worker took over at install). It asked for the update, so load it into that one window.
    self.skipWaiting();
    const c = event.source;
    if (c && typeof c.navigate === 'function') {
      event.waitUntil(controlling().then(() => c.navigate(c.url)).catch(() => c.postMessage({ type: 'RELOAD' })));
    }
  }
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
