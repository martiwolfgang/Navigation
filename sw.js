// Service Worker: App offline verfügbar machen und angesehene Kartenkacheln zwischenspeichern
const APP_CACHE = 'gpxnav-app-v5';
const TILE_CACHE = 'gpxnav-tiles-v1';       // automatisch: zuletzt angesehene Kacheln (begrenzt)
const OFFLINE_CACHE = 'gpxnav-offline-v1';  // bewusst heruntergeladene Kacheln (nie automatisch gelöscht)
const MAX_TILES = 4000;
const APP_FILES = ['./', 'index.html', 'style.css', 'app.js', 'gpx.js', 'offline.js', 'manifest.webmanifest', 'icon.svg',
  'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css', 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(APP_CACHE).then(c => c.addAll(APP_FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(
    keys.filter(k => k !== APP_CACHE && k !== TILE_CACHE && k !== OFFLINE_CACHE).map(k => caches.delete(k))
  )).then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;

  // Kartenkacheln: zuerst Cache, sonst Netz (und speichern)
  if (url.hostname === 'wmts.geo.admin.ch') {
    e.respondWith((async () => {
      const offline = await (await caches.open(OFFLINE_CACHE)).match(e.request.url, { ignoreVary: true });
      if (offline) return offline;
      const cache = await caches.open(TILE_CACHE);
      const hit = await cache.match(e.request.url, { ignoreVary: true });
      if (hit) return hit;
      const res = await fetch(e.request);
      // Download aus dem Offline-Panel (cache:'no-store') nicht doppelt ablegen
      if (res.ok && e.request.cache !== 'no-store') { cache.put(e.request.url, res.clone()); trim(cache); }
      return res;
    })());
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
