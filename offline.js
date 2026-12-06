'use strict';
// Kartenkacheln für die Offline-Nutzung herunterladen (entlang der Route oder aktueller Ausschnitt).
// Gespeichert im Cache "gpxnav-offline-v1"; der Service Worker liefert sie aus, auch ohne Netz.

const OFFLINE_CACHE = 'gpxnav-offline-v1';
const OFF_MIN_ZOOM = 8;
const OFF_MAX_TILES = 6000;      // Schutz vor Riesen-Downloads (Fair Use swisstopo)
const OFF_PARALLEL = 4;
const TILE_KB = { farbe: 28, grau: 22, luftbild: 45, wanderwege: 4 };

const off = {
  menu: $('offlineMenu'), zoom: $('offZoom'), buffer: $('offBuffer'), bufferVal: $('offBufferVal'),
  bufferRow: $('offBufferRow'), info: $('offInfo'), progress: $('offProgress'), bar: $('offBar'),
  status: $('offStatus'), start: $('offStart'), cancel: $('offCancel'), stored: $('offStored'),
  clear: $('offClear'),
};
let offJob = null;

// ---------- Kachel-Mathematik (Web-Mercator) ----------
const lon2tile = (lon, z) => Math.floor((lon + 180) / 360 * 2 ** z);
const lat2tile = (lat, z) => {
  const r = lat * Math.PI / 180;
  return Math.floor((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * 2 ** z);
};
function addBox(set, z, south, west, north, east) {
  const b = L.latLngBounds([south, west], [north, east]);
  if (!b.intersects(CH_BOUNDS)) return;
  const x0 = lon2tile(Math.max(west, CH_BOUNDS.getWest()), z), x1 = lon2tile(Math.min(east, CH_BOUNDS.getEast()), z);
  const y0 = lat2tile(Math.min(north, CH_BOUNDS.getNorth()), z), y1 = lat2tile(Math.max(south, CH_BOUNDS.getSouth()), z);
  for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) set.add(`${z}/${x}/${y}`);
}

/** Liste der Kacheln {z,x,y} für Bereich und Zoomstufen */
function collectTiles(area, maxZ, bufferM) {
  const set = new Set();
  if (area === 'route') {
    if (!route) return [];
    const dLat = bufferM / 111320;
    for (let z = OFF_MIN_ZOOM; z <= maxZ; z++) {
      // Abstand der Stützpunkte: höchstens eine halbe Kachelbreite
      const tileM = 40075016 * Math.cos(46.8 * Math.PI / 180) / 2 ** z;
      const step = Math.max(20, Math.min(tileM / 2, bufferM));
      for (let d = 0; d <= route.total + step; d += step) {
        const p = pointAt(route, Math.min(d, route.total));
        const dLon = bufferM / (111320 * Math.cos(p.lat * Math.PI / 180));
        addBox(set, z, p.lat - dLat, p.lon - dLon, p.lat + dLat, p.lon + dLon);
      }
    }
  } else {
    const b = map.getBounds();
    for (let z = OFF_MIN_ZOOM; z <= maxZ; z++)
      addBox(set, z, b.getSouth(), b.getWest(), b.getNorth(), b.getEast());
  }
  return [...set].map(k => { const [z, x, y] = k.split('/').map(Number); return { z, x, y }; });
}

/** Aktive Ebenen: aktuelle Grundkarte + Wanderwege (falls eingeschaltet) */
function offlineLayers() {
  const ls = [{ key: currentBase, layer: baseLayers[currentBase] }];
  if (map.hasLayer(hikingLayer)) ls.push({ key: 'wanderwege', layer: hikingLayer });
  return ls;
}

function buildJobList() {
  const area = document.querySelector('input[name=offArea]:checked').value;
  const maxZ = +off.zoom.value, buffer = +off.buffer.value;
  const urls = [];
  let kb = 0;
  for (const { key, layer } of offlineLayers()) {
    const z = Math.min(maxZ, layer.options.maxNativeZoom);
    for (const t of collectTiles(area, z, buffer)) {
      urls.push(L.Util.template(layer._url, t));
      kb += TILE_KB[key] || 25;
    }
  }
  return { area, urls, mb: kb / 1024 };
}

function updateEstimate() {
  const area = document.querySelector('input[name=offArea]:checked').value;
  off.bufferRow.classList.toggle('hidden', area !== 'route');
  off.bufferVal.textContent = off.buffer.value;
  if (offJob) return;
  if (area === 'route' && !route) {
    off.info.textContent = 'Keine Route geladen – zuerst eine GPX-Datei öffnen oder „Aktueller Ausschnitt“ wählen.';
    off.start.disabled = true; return;
  }
  const { urls, mb } = buildJobList();
  const names = offlineLayers().map(l => ({ farbe: 'Landeskarte farbig', grau: 'Landeskarte grau',
    luftbild: 'Luftbild', wanderwege: 'Wanderwege' }[l.key])).join(' + ');
  const tooMany = urls.length > OFF_MAX_TILES;
  off.info.innerHTML = `${names}<br><b>${urls.length.toLocaleString('de-CH')} Kacheln, ca. ${mb.toFixed(mb < 10 ? 1 : 0)} MB</b>` +
    (tooMany ? `<br><span style="color:#c62828">Zu gross (max. ${OFF_MAX_TILES.toLocaleString('de-CH')} Kacheln) – ` +
      `bitte Detailstufe, Breite oder Ausschnitt verkleinern.</span>` : '');
  off.start.disabled = tooMany || !urls.length;
}

// ---------- Download ----------
async function startDownload() {
  const { urls } = buildJobList();
  if (!urls.length || urls.length > OFF_MAX_TILES) return;
  if (!('caches' in window)) return toast('Offline-Speicher wird von diesem Browser nicht unterstützt.');
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

  const cache = await caches.open(OFFLINE_CACHE);
  offJob = { cancelled: false };
  let done = 0, failed = 0, skipped = 0, next = 0;
  off.start.classList.add('hidden'); off.cancel.classList.remove('hidden');
  off.progress.classList.remove('hidden'); off.clear.disabled = true;

  const show = () => {
    off.bar.style.width = (done / urls.length * 100).toFixed(1) + '%';
    off.status.textContent = `${done.toLocaleString('de-CH')} / ${urls.length.toLocaleString('de-CH')} Kacheln` +
      (skipped ? ` · ${skipped} schon vorhanden` : '') + (failed ? ` · ${failed} fehlgeschlagen` : '');
  };
  const worker = async () => {
    while (!offJob.cancelled && next < urls.length) {
      const url = urls[next++];
      try {
        if (await cache.match(url, { ignoreVary: true })) skipped++;
        else {
          // cache:'no-store' → der Service Worker legt die Kachel nicht zusätzlich im Kurzzeit-Cache ab
          const res = await fetch(url, { mode: 'cors', cache: 'no-store' });
          if (res.ok) await cache.put(url, res);
          else if (res.status !== 404) failed++;   // 404 = ausserhalb der Kartenabdeckung
        }
      } catch { failed++; }
      done++;
      if (done % 10 === 0 || done === urls.length) show();
    }
  };
  show();
  await Promise.all(Array.from({ length: OFF_PARALLEL }, worker));

  const cancelled = offJob.cancelled;
  offJob = null;
  off.start.classList.remove('hidden'); off.cancel.classList.add('hidden'); off.clear.disabled = false;
  show();
  off.status.textContent += cancelled ? ' – abgebrochen' : ' – fertig ✅';
  toast(cancelled ? 'Download abgebrochen' : (failed ? `Fertig, ${failed} Kacheln fehlgeschlagen` : 'Karte offline gespeichert ✅'), 4000);
  updateStored(); updateEstimate();
}

async function updateStored() {
  if (!('caches' in window)) { off.stored.textContent = 'Offline-Speicher nicht verfügbar'; return; }
  const n = (await (await caches.open(OFFLINE_CACHE)).keys()).length;
  let usage = '';
  if (navigator.storage && navigator.storage.estimate) {
    const e = await navigator.storage.estimate();
    usage = ` · App-Speicher gesamt ca. ${(e.usage / 1048576).toFixed(0)} MB`;
  }
  off.stored.textContent = `Gespeichert: ${n.toLocaleString('de-CH')} Kacheln${usage}`;
}

// ---------- Bedienung ----------
$('offlineBtn').onclick = e => {
  e.stopPropagation();
  off.menu.classList.toggle('hidden');
  if (!off.menu.classList.contains('hidden')) {
    sUi.menu.classList.add('hidden');
    document.querySelector(`input[name=offArea][value=${route ? 'route' : 'view'}]`).checked = true;
    updateEstimate(); updateStored();
  }
};
$('offClose').onclick = () => off.menu.classList.add('hidden');
document.querySelectorAll('input[name=offArea]').forEach(r => r.onchange = updateEstimate);
off.zoom.onchange = updateEstimate;
off.buffer.oninput = updateEstimate;
map.on('moveend', () => { if (!off.menu.classList.contains('hidden')) updateEstimate(); });
off.start.onclick = startDownload;
off.cancel.onclick = () => { if (offJob) offJob.cancelled = true; };
off.clear.onclick = async () => {
  if (!confirm('Alle offline gespeicherten Kartenkacheln löschen?')) return;
  await caches.delete(OFFLINE_CACHE);
  off.status.textContent = '';
  updateStored();
  toast('Offline-Karten gelöscht');
};
