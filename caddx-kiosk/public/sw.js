// Minimal service worker: makes CaddX installable as an app and shows the
// screen even if the network blips. Always tries the network first so updates
// appear immediately. API calls are never cached.
const CACHE = "caddx-v3"; // bump when the screen code changes a lot, so old copies are dropped
const SHELL = ["./", "index.html", "styles.css", "config.js", "js/app.js", "js/speech.js", "js/presence.js", "js/avatar.js", "js/selftest.js", "js/liveavatar.js", "assets/avatar.jpg", "assets/icon-192.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()),
  );
});
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin || url.pathname.includes("/api/")) return;
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        // Don't cache big media (videos arrive in partial 206 pieces) or the face-detection runtime.
        if (res.status === 200 && !/\.(wasm|mp4|webm)$/.test(url.pathname)) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: true })),
  );
});
