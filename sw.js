// iFinWell offline helper. Keeps a copy of the app's own files so it opens
// without a connection. It never stores bank, sync or sign-in traffic: those
// always go to the network, and money data stays in the app's own storage.
const CACHE = "ifinwell-shell-v1";
const SHELL = ["./", "index.html", "manifest.webmanifest", "icon-180.png", "icon-180-dark.png", "icon-512.png", "icon-512-dark.png"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(c => Promise.all(SHELL.map(u => c.add(u).catch(() => {})))).then(() => self.skipWaiting()));
});
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", e => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== location.origin) return;           // other sites: untouched
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/cdn-cgi/")) return; // bank server and sign-in: never cached
  if (req.mode === "navigate") {
    // only this app's own page: a deeper folder (like /dev/) has its own helper
    const scopePath = new URL(self.registration.scope).pathname;
    if (url.pathname !== scopePath && url.pathname !== scopePath + "index.html") return;
    // newest page when online; the saved copy only when the network is down
    e.respondWith(fetch(req).then(res => {
      if (res.ok && res.type === "basic" && !res.redirected) { const copy = res.clone(); caches.open(CACHE).then(c => c.put("index.html", copy)); }
      return res;
    }).catch(() => caches.match("index.html").then(r => r || Response.error())));
    return;
  }
  // app files (scripts, icons): saved copy first, refreshed in the background
  e.respondWith(caches.match(req).then(hit => {
    const net = fetch(req).then(res => {
      if (res.ok && res.type === "basic") { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
      return res;
    }).catch(() => hit || Response.error());
    return hit || net;
  }));
});
