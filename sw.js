// Service Worker: App offline verfügbar machen und angesehene Kartenkacheln zwischenspeichern
const APP_CACHE = 'gpxnav-app-v4';
const TILE_CACHE = 'gpxnav-tiles-v1';
const MAX_TILES = 4000;
const APP_FILES = ['./', 'index.html', 'style.css', 'app.js', 'gpx.js', 'manifest.webmanifest', 'icon.svg',
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css', 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(APP_CACHE).then(c => c.addAll(APP_FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(
    keys.filter(k => k !== APP_CACHE && k !== TILE_CACHE).map(k => caches.delete(k))
  )).then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;

  // Kartenkacheln: zuerst Cache, sonst Netz (und speichern)
  if (url.hostname === 'wmts.geo.admin.ch') {
    e.respondWith(caches.open(TILE_CACHE).then(async cache => {
      const hit = await cache.match(e.request);
      if (hit) return hit;
      const res = await fetch(e.request);
      if (res.ok) { cache.put(e.request, res.clone()); trim(cache); }
      return res;
    }));
    return;
  }

  // App-Dateien: Netz zuerst (für Updates), bei Offline aus dem Cache
  e.respondWith(fetch(e.request).then(res => {
    if (res.ok && (url.origin === location.origin || url.hostname === 'unpkg.com')) {
      const copy = res.clone();
      caches.open(APP_CACHE).then(c => c.put(e.request, copy));
    }
    return res;
  }).catch(() => caches.match(e.request, { ignoreSearch: true })));
});

let trimming = false;
async function trim(cache) {
  if (trimming) return;
  trimming = true;
  try {
    const keys = await cache.keys();
    for (let i = 0; i < keys.length - MAX_TILES; i++) await cache.delete(keys[i]);
  } finally { trimming = false; }
}
