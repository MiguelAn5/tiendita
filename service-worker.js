const CACHE_NAME = 'tiendita-shell-v22';

const APP_SHELL_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './assets/icons/icon.svg',
  './assets/css/app.css',
  './assets/js/utils.js',
  './assets/js/db.js',
  './assets/js/sync.js',
  './assets/js/vendor/zxing.min.js',
  './assets/js/scanner.js',
  './assets/js/productos.js',
  './assets/js/pos.js',
  './assets/js/fiados.js',
  './assets/js/reportes.js',
  './assets/js/auth.js',
  './assets/js/app.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL_ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);

  if (url.pathname.includes('/api/')) {
    return;
  }

  if (request.method !== 'GET') {
    return;
  }

  // Estrategia Network-First con respaldo instantáneo en caché Offline:
  // En línea sirve siempre los archivos más recientes (ideal tras despliegues en Render)
  // y sin internet responde desde Cache Storage sin fallar.
  event.respondWith(
    fetch(request)
      .then((networkResponse) => {
        if (networkResponse && networkResponse.status === 200 && url.origin === self.location.origin) {
          const clone = networkResponse.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, clone));
        }
        return networkResponse;
      })
      .catch(() =>
        caches.match(request).then((cachedResponse) => cachedResponse || caches.match('./index.html'))
      )
  );
});
