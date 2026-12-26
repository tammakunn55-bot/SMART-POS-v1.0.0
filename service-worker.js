// SMART-POS service worker 1.0.0
// - ไฟล์ของแอป (same-origin): ลองเครือข่ายก่อน แล้วค่อยใช้แคช => ออนไลน์จะได้โค้ดชุดใหม่ครบทุกไฟล์เสมอ (กันโมดูลต่างเวอร์ชันปนกัน)
//   ออฟไลน์ใช้ชุดที่แคชไว้
// - สคริปต์จาก CDN ที่แอปใช้ (supabase-js, html5-qrcode): แคชไว้ใช้ตอนออฟไลน์
// - การเรียก Supabase (API/Storage) ไม่ผ่านตัวนี้เลย
const CACHE = 'smart-pos-v100-modular-round8-master-conflicts-fix1';
const SHELL = [
  './', './index.html', './manifest.webmanifest', './icon.svg', './icon-192.png', './icon-512.png',
  './src/styles/sale.css', './src/app.js', './src/features/auth-screen.js', './src/ui/a11y.js', './src/features/cart.js', './src/features/purchasing.js', './src/features/backup.js', './src/core/config.js', './src/core/device.js',
  './src/features/sale-catalog.js', './src/features/sales.js', './src/features/products.js', './src/features/product-health.js', './src/features/product-table.js', './src/features/reports.js',
  './src/features/returns.js', './src/features/customer-payments.js', './src/features/supplier-payments.js', './src/features/cash-management.js',
  './src/data/idb.js', './src/data/repository.js', './src/data/state-rollback.js', './src/data/supabase.js',
  './src/services/sync-engine.js',
  './src/services/sync-policy.js', './src/services/image-import.js', './src/services/error-log.js', './src/services/sound-effects.js'
];
const CDN_HOSTS = ['unpkg.com', 'cdn.jsdelivr.net'];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // ไฟล์ไหนโหลดไม่ได้ (เช่นไอคอนที่ยังไม่มี) ไม่ทำให้ติดตั้งล้มทั้งชุด
    await Promise.allSettled(SHELL.map(url => cache.add(new Request(url, { cache: 'reload' }))));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if (key.startsWith('smart-pos-') && key !== CACHE) await caches.delete(key);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  const sameOrigin = url.origin === self.location.origin;
  if (!sameOrigin && !CDN_HOSTS.includes(url.hostname)) return;   // Supabase และอื่น ๆ ไม่แตะ

  if (sameOrigin) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      try {
        const fresh = await fetch(request);
        if (fresh.ok) cache.put(request, fresh.clone());
        return fresh;
      } catch (error) {
        const cached = await cache.match(request, { ignoreSearch: true });
        if (cached) return cached;
        if (request.mode === 'navigate') { const shell = await cache.match('./index.html'); if (shell) return shell; }
        throw error;
      }
    })());
    return;
  }

  // CDN: แคชก่อน ไม่มีค่อยโหลดแล้วเก็บไว้ (ใช้ no-cors ได้ผลลัพธ์แบบ opaque ซึ่งใช้กับ <script> ได้)
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const cached = await cache.match(request);
    if (cached) return cached;
    const fresh = await fetch(request);
    if (fresh.ok || fresh.type === 'opaque') cache.put(request, fresh.clone());
    return fresh;
  })());
});
