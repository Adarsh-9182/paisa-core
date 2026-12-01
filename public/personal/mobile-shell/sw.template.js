const scope = self.registration.scope;
const prefix = "askpaisa-mobile-" + new URL(scope).pathname + "-";
const version = prefix + "__REVISION__";
const assets = __ASSET_NAMES__.map((name) => new URL(name, scope).href);

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(version).then(cache => cache.addAll(assets)));
});
self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith(prefix) && key !== version) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});
self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET" || !request.url.startsWith(scope)) return;
  const navigatedPage = new URL(request.url).pathname === new URL("books.html", scope).pathname ? "books.html" : "index.html";
  const url = request.mode === "navigate" ? new URL(navigatedPage, scope).href : request.url;
  if (new URL(url).pathname.startsWith(new URL("ml/", scope).pathname)) {
    event.respondWith((async () => {
      const cache = await caches.open(version);
      const cached = await cache.match(request);
      if (cached) return cached;
      const response = await fetch(request);
      if (response.ok) await cache.put(request, response.clone());
      return response;
    })());
    return;
  }
  if (!assets.includes(url)) return;
  event.respondWith(caches.open(version).then(async (cache) => (await cache.match(url)) ?? fetch(request)));
});
