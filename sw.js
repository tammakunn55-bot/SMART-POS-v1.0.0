/* SMART-POS service worker — GitHub Pages project-site safe paths. */
'use strict';

const CACHE_PREFIX = 'smart-pos-app-shell-';
const CACHE_VERSION = '1.0.7-syncengine-1';
const CACHE_NAME = CACHE_PREFIX + CACHE_VERSION;
const APP_SHELL = ['./', './index.html', './manifest.webmanifest', './icon.svg'];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await cache.addAll(APP_SHELL);
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.map((key) => {
      if (key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME) {
        return caches.delete(key);
      }
    }));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  // Do not cache Supabase, authentication, APIs, or third-party CDN responses.
  if (url.origin !== self.location.origin) return;
  if (url.pathname.includes('/rest/v1/') || url.pathname.includes('/auth/v1/') ||
      url.pathname.includes('/storage/v1/') || url.pathname.includes('/functions/v1/')) return;

  const isNavigation = request.mode === 'navigate';
  if (isNavigation) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      try {
        const response = await fetch(request);
        if (response && response.ok) {
          await cache.put('./index.html', response.clone());
        }
        return response;
      } catch (_) {
        return (await cache.match('./index.html')) || (await cache.match('./')) ||
          new Response('ไม่สามารถเปิด SMART-POS แบบออฟไลน์ได้ กรุณาเชื่อมต่ออินเทอร์เน็ตอย่างน้อยหนึ่งครั้ง', {
            status: 503,
            headers: { 'Content-Type': 'text/plain; charset=utf-8' }
          });
      }
    })());
    return;
  }

  // Network-first for same-origin files so GitHub updates are picked up;
  // cached copy is used only when the network is unavailable.
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    try {
      const response = await fetch(request);
      if (response && response.ok && url.pathname.startsWith(new URL('./', self.registration.scope).pathname)) {
        await cache.put(request, response.clone());
      }
      return response;
    } catch (_) {
      const cached = await cache.match(request);
      if (cached) return cached;
      throw _;
    }
  })());
});
