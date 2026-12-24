// Cache της σελίδας ώστε να ανοίγει και χωρίς σύνδεση. Τα δεδομένα μένουν στο localStorage της συσκευής.
const VERSION = "1.3.1";
const C = "wt-v56", FILES = ["./", "index.html", "engine.js?v=1.3", "manifest.json", "icon.svg?v=3", "icon-180.png?v=3", "icon-512.png?v=3"];
self.addEventListener("install", e => { e.waitUntil(caches.open(C).then(c => c.addAll(FILES))); self.skipWaiting(); });
self.addEventListener("activate", e => e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== C).map(k => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener("fetch", e => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET" || u.origin !== location.origin) return; // το ημερολόγιο (άλλος server) δεν περνά από cache
  e.respondWith(fetch(e.request).then(r => { const cp = r.clone(); caches.open(C).then(c => c.put(e.request, cp)); return r; })
    .catch(() => caches.match(e.request)));
});
