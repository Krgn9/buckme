// Cache της σελίδας ώστε να ανοίγει και χωρίς σύνδεση. Τα δεδομένα μένουν στο localStorage της συσκευής.
const VERSION = "2.9.1";
const C = "wt-v92", FILES = ["./", "index.html", "engine.js?v=29", "manifest.json", "icon.svg?v=3", "icon-180.png?v=3", "icon-512.png?v=3", "pig.webp", ...["wood", "bronze", "silver", "gold", "platinum", "diamond"].map(r => `ranks/${r}.webp?v=3`)];
self.addEventListener("install", e => { e.waitUntil(caches.open(C).then(c => c.addAll(FILES))); self.skipWaiting(); });
self.addEventListener("activate", e => e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== C).map(k => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener("fetch", e => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET" || u.origin !== location.origin) return; // το ημερολόγιο (άλλος server) δεν περνά από cache
  e.respondWith(fetch(e.request).then(r => { const cp = r.clone(); caches.open(C).then(c => c.put(e.request, cp)); return r; })
    .catch(() => caches.match(e.request)));
});
// ---- ειδοποιήσεις: το cloud στέλνει μόνο ένα «ξύπνα», το κείμενο υπάρχει ήδη εδώ (IndexedDB, το γράφει η εφαρμογή) ----
const saved = key => new Promise(ok => { const r = indexedDB.open("buckme", 1); r.onupgradeneeded = () => r.result.createObjectStore("k"); r.onerror = () => ok(null);
  r.onsuccess = () => { try { const g = r.result.transaction("k").objectStore("k").get(key); g.onsuccess = () => ok(g.result); g.onerror = () => ok(null) } catch (e) { ok(null) } } });
self.addEventListener("push", e => e.waitUntil((async () => {
  const l = (await saved("plan")) || [], n = (await saved("n")) || 0, now = Date.now(), due = l.filter(x => x.at <= now + 300000 && x.at > now - 86400000), at = Math.max(0, ...due.map(x => x.at)), t = [...new Set(due.filter(x => x.at === at).map(x => x.t))]; // ό,τι ορίστηκε για την πιο πρόσφατη ώρα
  if (self.navigator.setAppBadge) await self.navigator.setAppBadge(n + Math.max(1, t.length)).catch(() => {}); // αριθμός στο εικονίδιο
  await self.registration.showNotification(t.length === 1 ? t[0] : "BuckMe", { body: t.length > 1 ? t.join("\n") : t.length ? "Πάτα για να το δεις" : "Έχεις μια ειδοποίηση", icon: "icon-192.png?v=3", badge: "icon-192.png?v=3", tag: "buckme", renotify: true });
})()));
self.addEventListener("notificationclick", e => { e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(cs => { const c = cs.find(x => x.url.startsWith(self.registration.scope)); if (c) { c.postMessage("bell"); return c.focus() } return self.clients.openWindow("./#bell") })) });
