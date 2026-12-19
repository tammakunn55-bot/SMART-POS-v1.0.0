const CACHE_NAME = 'smart-pos-v100-shell';
const CORE_ASSETS = [
  './', './index.html', './manifest.webmanifest', './icon.svg', './icon-192.png', './icon-512.png',
  './src/app.js', './src/core/config.js', './src/data/idb.js', './src/data/supabase.js',
  './src/data/repository.js', './src/services/daily-register.js', './src/services/sync-engine.js'
];
const REMOTE_ASSETS = ['https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4', 'https://unpkg.com/html5-qrcode@2.3.8/html5-qrcode.min.js'];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await cache.addAll(CORE_ASSETS);
    for (const asset of REMOTE_ASSETS) {
      try { await cache.add(asset); } catch (error) { console.warn('Optional SDK precache failed', error); }
    }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(key => key.startsWith('smart-pos-') && key !== CACHE_NAME).map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  const isProductImage = url.pathname.includes('/storage/v1/object/public/product-images/');
  if (url.origin !== self.location.origin && !REMOTE_ASSETS.includes(request.url) && !isProductImage) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(request, { ignoreSearch:true });
    if (cached) {
      if (url.origin === self.location.origin || isProductImage) event.waitUntil(fetch(request).then(response => { if (response.ok || response.type === 'opaque') cache.put(request, response.clone()); }).catch(() => {}));
      return cached;
    }
    try {
      const response = await fetch(request);
      if (response.ok || response.type === 'opaque') cache.put(request, response.clone());
      return response;
    } catch (error) {
      if (request.mode === 'navigate') return cache.match('./index.html');
      throw error;
    }
  })());
});
