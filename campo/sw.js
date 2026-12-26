// rx_app/web/templates/campo/sw.js (rendered by Flask so the version and URLs come from the server)
// 1. Keeps the field app working without signal: the page and its assets come from the cache; the lots
//    and the counts live in IndexedDB (campo_db.js).
// 2. Background sync: when Chrome sees signal again it wakes this worker, which sends the pending counts
//    to the PC even if the app is closed (campo_sync.js, shared with the page).
"use strict";
const VERSION = "5f07df08ad05";
const CACHE = "campo-" + VERSION;
const APP_URL = "/campo/";
const ASSETS = ["/rx/static/rx.css", "/rx/static/vendor/leaflet.css", "/rx/static/vendor/leaflet.js", "/rx/static/campo/campo_db.js", "/rx/static/campo/campo_backend.js", "/rx/static/campo/campo_sync.js", "/rx/static/campo/campo_calc.js", "/rx/static/campo/campo_export.js", "/rx/static/campo/campo_map.js", "/rx/static/campo/campo_surco.js", "/rx/static/campo/campo_apertura.js", "/rx/static/campo/campo_app.js", "/rx/static/campo/campo.css", "/rx/static/logo_stine_blanco.png", "/rx/static/logo_semilla_plantada.png", "/rx/static/campo/icono_192.png", "/rx/static/campo/icono_512.png", "/rx/static/fonts/Zuume-Bold.woff2", "/rx/static/fonts/Zuume-Regular.woff2", "/rx/static/fonts/Raleway-Regular.woff2", "/rx/static/fonts/Raleway-SemiBold.woff2", "/rx/static/fonts/Raleway-Bold.woff2", "/rx/static/fonts/Abolition-W00-Regular.woff2"];
const BACKEND_CFG = {"anonKey": "sb_publishable_I8HZTXeDp6CsHunMeThAig_gbRfJdHW", "campana": "26-27", "kind": "nube", "url": "https://uvqmghntoklecpacjygx.supabase.co"};
const SYNC_TAG = "recuentos";
const NETWORK_WAIT_MS = 4000;   // weak signal in the field: do not hang, fall back to the cache

try {
  importScripts("/rx/static/campo/campo_db.js", "/rx/static/campo/campo_backend.js", "/rx/static/campo/campo_sync.js");
} catch (err) {
  // Without them only background sync is lost: the offline app and the page's own sync still work.
}

// Each file is fetched past the browser cache and the CDN (?v= makes a URL of its own for this version):
// a plain addAll could keep a copy from before the publish for good (30/11: new page, old code).
async function fresh(url) {
  const res = await fetch(url + (url.includes("?") ? "&" : "?") + "v=" + VERSION, { cache: "reload" });
  if (!res.ok) throw new Error(url + ": " + res.status);
  return res;
}

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE)
    .then((c) => Promise.all([APP_URL, ...ASSETS].map((url) => fresh(url).then((res) => c.put(url, res)))))
    .then(() => self.skipWaiting()));
});

// The page asks which version handed it its code (app.html reloads once when they differ).
self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "version" && event.ports[0]) event.ports[0].postMessage(VERSION);
});

self.addEventListener("activate", (event) => {
  event.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith("campo-") && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), ms))]);
}

// Network first (fresh data and new versions when the PC answers), cache when it does not.
async function networkFirst(request, cacheKey) {
  const cache = await caches.open(CACHE);
  try {
    // no-cache: ask the server every time, never a page the browser kept from before a publish
    const response = await withTimeout(fetch(cacheKey || request, { cache: "no-cache" }), NETWORK_WAIT_MS);
    // A page that redirects (the server's login) is passed on as a redirect: a navigation cannot take a followed one.
    if (response.redirected) return Response.redirect(response.url, 302);
    // The server answered, but not with the app (it is down, or half way through a publish): the tablet has its own.
    if (!response.ok) return await cache.match(cacheKey || request, { ignoreSearch: true }) || response;
    await cache.put(cacheKey || request, response.clone());
    return response;
  } catch (err) {
    const cached = await cache.match(cacheKey || request, { ignoreSearch: true });
    if (cached) return cached;
    throw err;
  }
}

// Only this version's cache: caches.match would also search an older version's while it still exists.
async function cacheFirst(request) {
  const cached = await (await caches.open(CACHE)).match(request, { ignoreSearch: true });
  return cached || fetch(request);
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;   // map tiles: online only
  // The API is never answered from the cache: the page keeps the lots in IndexedDB itself and needs a
  // failed request to know the PC is out of reach.
  if (req.mode === "navigate" && url.pathname === APP_URL) {
    event.respondWith(networkFirst(req, APP_URL));
  } else if (ASSETS.includes(url.pathname)) {
    event.respondWith(cacheFirst(req));
  }
});

function tellPages(result) {
  return self.clients.matchAll({ includeUncontrolled: true })
    .then((pages) => pages.forEach((p) => p.postMessage({ type: "sync", result })));
}

self.addEventListener("sync", (event) => {
  if (event.tag !== SYNC_TAG || !self.CampoSync || !self.CampoBackend) return;
  const backend = self.CampoBackend.create(BACKEND_CFG);
  if (backend.manual) return;   // archivo mode: counts leave as a file the user shares
  event.waitUntil(self.CampoSync.run(backend).then((result) => tellPages(result).then(() => {
    // Rejecting makes Chrome try again later (with back-off) while the PC is out of reach.
    if (result.stop === "unreachable" && result.left) throw new Error("Todavía sin conexión");
  })));
});