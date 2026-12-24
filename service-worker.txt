const CACHE_NAME = 'smart-pos-v108';
const ASSETS = [
  './',
  './index.html',
  './src/app.js',
  './src/features/system-analyzer.js',
  './src/services/image-first-importer.js',
  './src/data/repository.js',
  './src/data/idb.js',
  './src/data/supabase.js',
  './manifest.webmanifest',
  './icon.svg',
  './icon-192.png'
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(ASSETS);
    })
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.map((key) => {
          if (key !== CACHE_NAME) {
            return caches.delete(key);
          }
        })
      );
    })
  );
});

self.addEventListener('fetch', (e) => {
  e.respondWith(
    caches.match(e.request).then((res) => {
      return res || fetch(e.request);
    })
  );
});
