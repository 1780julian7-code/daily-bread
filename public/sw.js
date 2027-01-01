// Daily Bread service worker: works offline, always prefers the newest version.
const CACHE = "daily-bread-v5";
const SHELL = ["/", "/index.html", "/manifest.webmanifest", "/icons/icon-192.png", "/icons/icon-512.png", "/icons/apple-touch-icon.png"];
self.addEventListener("install", e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", e => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== "GET" || url.pathname.startsWith("/api/")) return;           // never cache AI calls
  // Other pages (like shared readings at /share.html) always come straight from the internet.
  if (url.origin === location.origin && url.pathname.endsWith(".html") && url.pathname !== "/index.html") return;
  if (url.origin === location.origin && (url.pathname === "/" || url.pathname === "/index.html" || (req.mode === "navigate" && !/\.[a-z0-9]+$/i.test(url.pathname)))) {
    // always the newest version when online (saved copy only if offline or the internet is very slow)
    const fresh = fetch(req, { cache: "no-store" }).then(r => { if (r && r.ok) { const cp = r.clone(); caches.open(CACHE).then(c => c.put("/index.html", cp)); } return r; });
    const slow = new Promise(res => setTimeout(res, 4000)).then(() => caches.match("/index.html"));
    e.respondWith(Promise.race([fresh.then(r => (r && r.ok) ? r : caches.match("/index.html").then(h => h || r)), slow.then(h => h || fresh)]).catch(() => caches.match("/index.html")));
    return;
  }
  if (url.origin === location.origin || /fonts\.(googleapis|gstatic)\.com/.test(url.host)) {
    e.respondWith(caches.match(req).then(hit => hit || fetch(req).then(r => { const cp = r.clone(); caches.open(CACHE).then(c => c.put(req, cp)); return r; })));
  }
});
