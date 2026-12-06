// GPX einlesen und Routengeometrie berechnen
'use strict';

const R_EARTH = 6371000;
const toRad = d => d * Math.PI / 180;

function haversine(a, b) {
  const dLat = toRad(b.lat - a.lat), dLon = toRad(b.lon - a.lon);
  const s = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R_EARTH * Math.asin(Math.sqrt(s));
}

/** Liest GPX-Text und gibt { name, points:[{lat,lon,ele}], waypoints:[{lat,lon,name}] } zurück. */
function parseGPX(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error('Datei ist kein gültiges GPX/XML.');

  // localName verwenden, damit Namespaces (gpx 1.0 / 1.1 / Präfixe) egal sind
  const all = tag => Array.from(doc.getElementsByTagNameNS('*', tag));
  const child = (el, tag) => Array.from(el.children).find(c => c.localName === tag);
  const readPt = el => {
    const lat = parseFloat(el.getAttribute('lat')), lon = parseFloat(el.getAttribute('lon'));
    const eleEl = child(el, 'ele');
    const ele = eleEl ? parseFloat(eleEl.textContent) : NaN;
    return { lat, lon, ele: Number.isFinite(ele) ? ele : null };
  };

  let pts = all('trkpt').map(readPt);
  if (!pts.length) pts = all('rtept').map(readPt);
  pts = pts.filter(p => Number.isFinite(p.lat) && Number.isFinite(p.lon));

  const waypoints = all('wpt').map(el => {
    const p = readPt(el);
    const n = child(el, 'name');
    return { ...p, name: n ? n.textContent.trim() : '' };
  }).filter(p => Number.isFinite(p.lat));

  if (pts.length < 2) throw new Error('Keine Track- oder Routenpunkte gefunden.');

  const nameEl = all('trk')[0] && child(all('trk')[0], 'name')
    || all('rte')[0] && child(all('rte')[0], 'name')
    || all('metadata')[0] && child(all('metadata')[0], 'name');
  return { name: nameEl ? nameEl.textContent.trim() : '', points: pts, waypoints };
}

/**
 * Bereitet eine Route für die Navigation vor: kumulierte Distanz, Auf-/Abstieg,
 * lokale metrische Koordinaten für schnelle Projektion.
 */
function buildRoute(points) {
  // Doppelte Punkte entfernen
  const p = [points[0]];
  for (let i = 1; i < points.length; i++) {
    if (haversine(p[p.length - 1], points[i]) > 0.5) p.push(points[i]);
  }
  const n = p.length;
  const lat0 = p.reduce((s, q) => s + q.lat, 0) / n;
  const kx = toRad(1) * R_EARTH * Math.cos(toRad(lat0));
  const ky = toRad(1) * R_EARTH;

  const x = new Float64Array(n), y = new Float64Array(n);
  const dist = new Float64Array(n), asc = new Float64Array(n), desc = new Float64Array(n);
  for (let i = 0; i < n; i++) { x[i] = p[i].lon * kx; y[i] = p[i].lat * ky; }

  // Höhen glätten (gleitender Mittelwert), damit GPS-Rauschen nicht als Aufstieg zählt
  const hasEle = p.some(q => q.ele != null);
  const ele = new Float64Array(n);
  if (hasEle) {
    let last = p.find(q => q.ele != null).ele;
    for (let i = 0; i < n; i++) { if (p[i].ele != null) last = p[i].ele; ele[i] = last; }
  }
  for (let i = 1; i < n; i++) dist[i] = dist[i - 1] + haversine(p[i - 1], p[i]);

  // Glättung über ±40 m Strecke (dichte GPS-Tracks werden geglättet, spärliche Routen nicht)
  const smooth = new Float64Array(n);
  for (let i = 0, lo = 0, hi = 0, sum = 0; i < n; i++) {
    while (hi < n && dist[hi] <= dist[i] + 40) sum += ele[hi++];
    while (dist[lo] < dist[i] - 40) sum -= ele[lo++];
    smooth[i] = sum / (hi - lo);
  }

  for (let i = 1; i < n; i++) {
    const dh = smooth[i] - smooth[i - 1];
    asc[i] = asc[i - 1] + (dh > 0 ? dh : 0);
    desc[i] = desc[i - 1] + (dh < 0 ? -dh : 0);
  }

  return { pts: p, n, x, y, kx, ky, dist, asc, desc, ele: smooth, hasEle,
           total: dist[n - 1], totalAsc: asc[n - 1], totalDesc: desc[n - 1] };
}

/**
 * Projiziert eine Position auf das Segment i..i+1.
 * Rückgabe { d: Abstand in m, t: 0..1 }
 */
function projectOnSegment(route, i, px, py) {
  const ax = route.x[i], ay = route.y[i], bx = route.x[i + 1], by = route.y[i + 1];
  const vx = bx - ax, vy = by - ay;
  const len2 = vx * vx + vy * vy;
  let t = len2 > 0 ? ((px - ax) * vx + (py - ay) * vy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  const cx = ax + t * vx, cy = ay + t * vy;
  return { d: Math.hypot(px - cx, py - cy), t };
}

/**
 * Findet die Position auf der Route. Bevorzugt Segmente in der Nähe des bisherigen
 * Fortschritts (wichtig bei Rundtouren / Hin- und Rückweg auf gleichem Weg).
 */
function locateOnRoute(route, lat, lon, lastIdx) {
  const px = lon * route.kx, py = lat * route.ky;
  const best = (from, to) => {
    let r = { d: Infinity, i: 0, t: 0 };
    for (let i = Math.max(0, from); i < Math.min(route.n - 1, to); i++) {
      const s = projectOnSegment(route, i, px, py);
      if (s.d < r.d) r = { d: s.d, i, t: s.t };
    }
    return r;
  };
  const global = best(0, route.n - 1);
  if (lastIdx == null) {
    // Noch kein Fortschritt: frühesten passenden Abschnitt nehmen (Rundtour: Start statt Ziel)
    for (let i = 0; i < route.n - 1; i++) {
      const s = projectOnSegment(route, i, px, py);
      if (s.d <= global.d + 20) return finish({ d: s.d, i, t: s.t });
    }
    return finish(global);
  }

  // Fenster: etwas zurück, ein gutes Stück vorwärts (ca. nach Distanz)
  let to = lastIdx;
  const ahead = route.dist[lastIdx] + 1500;
  while (to < route.n - 1 && route.dist[to] < ahead) to++;
  let from = lastIdx;
  const behind = route.dist[lastIdx] - 200;
  while (from > 0 && route.dist[from] > behind) from--;
  const local = best(from, to + 1);

  // Nur springen, wenn die globale Lösung deutlich besser ist
  return finish(local.d <= global.d + 40 ? local : global);

  function finish(r) {
    const segLen = route.dist[r.i + 1] - route.dist[r.i];
    const along = route.dist[r.i] + r.t * segLen;
    const lerp = arr => arr[r.i] + r.t * (arr[r.i + 1] - arr[r.i]);
    // Auf welcher Seite (in Laufrichtung) liegt die Route? Kreuzprodukt Segment × Position
    const vx = route.x[r.i + 1] - route.x[r.i], vy = route.y[r.i + 1] - route.y[r.i];
    const cross = vx * (py - route.y[r.i]) - vy * (px - route.x[r.i]);
    return { idx: r.i, t: r.t, offset: r.d, along, routeSide: cross > 0 ? 'rechts' : 'links',
             asc: lerp(route.asc), desc: lerp(route.desc), ele: lerp(route.ele) };
  }
}

/** Punkt (lokale Meter) bei Streckendistanz d */
function pointAt(route, d) {
  d = Math.max(0, Math.min(route.total, d));
  let lo = 0, hi = route.n - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (route.dist[m] <= d) lo = m; else hi = m; }
  const seg = route.dist[hi] - route.dist[lo] || 1, t = (d - route.dist[lo]) / seg;
  return { x: route.x[lo] + t * (route.x[hi] - route.x[lo]), y: route.y[lo] + t * (route.y[hi] - route.y[lo]),
           lat: route.pts[lo].lat + t * (route.pts[hi].lat - route.pts[lo].lat),
           lon: route.pts[lo].lon + t * (route.pts[hi].lon - route.pts[lo].lon) };
}

const bearing = (a, b) => Math.atan2(b.x - a.x, b.y - a.y) * 180 / Math.PI; // 0 = Nord, im Uhrzeigersinn

/**
 * Erkennt Abzweigungen / Richtungswechsel aus der Routengeometrie.
 * Vergleicht die Richtung 20 m vor und 20 m nach jedem Punkt.
 * Rückgabe: [{ along, angle (+ = rechts), label, speech, lat, lon, place }]
 */
function detectTurns(route, waypoints, arm = 20, minAngle = 35) {
  const cand = [];
  for (let i = 1; i < route.n - 1; i++) {
    const d = route.dist[i];
    if (d < arm || d > route.total - arm) continue;
    const a = pointAt(route, d - arm), c = pointAt(route, d + arm);
    const p = { x: route.x[i], y: route.y[i] };
    let delta = bearing(p, c) - bearing(a, p);
    delta = ((delta + 540) % 360) - 180;
    if (Math.abs(delta) >= minAngle) cand.push({ along: d, angle: delta, i });
  }
  // Nahe beieinander liegende Kandidaten zusammenfassen (stärkster gewinnt)
  const turns = [];
  for (const c of cand) {
    const last = turns[turns.length - 1];
    if (last && c.along - last.along < 30 && Math.sign(c.angle) === Math.sign(last.angle)) {
      if (Math.abs(c.angle) > Math.abs(last.angle)) turns[turns.length - 1] = c;
    } else turns.push(c);
  }
  return turns.map(t => {
    const a = Math.abs(t.angle), side = t.angle > 0 ? 'rechts' : 'links';
    let label, speech;
    if (a >= 155) { label = 'Umkehren'; speech = 'umkehren'; }
    else if (a >= 115) { label = `Scharf ${side} abbiegen`; speech = `scharf ${side} abbiegen`; }
    else if (a >= 60) { label = `${side[0].toUpperCase() + side.slice(1)} abbiegen`; speech = `${side} abbiegen`; }
    else { label = `Leicht ${side} halten`; speech = `leicht ${side} halten`; }
    const p = route.pts[t.i];
    // Wegpunkt in der Nähe? Dann als Ortsbeschreibung verwenden
    let place = '';
    for (const w of waypoints || []) {
      if (w.name && haversine(w, p) < 40) { place = w.name; break; }
    }
    return { along: t.along, angle: t.angle, label, speech, lat: p.lat, lon: p.lon, place };
  });
}

/** Wanderzeit nach Schweizer/DIN-Formel: 4 km/h horizontal, 300 Hm/h auf, 500 Hm/h ab. */
function hikingTime(distM, ascM, descM) {
  const h = distM / 4000;
  const v = ascM / 300 + descM / 500;
  return Math.max(h, v) + Math.min(h, v) / 2; // Stunden
}

function fmtDist(m) {
  if (m == null || !isFinite(m)) return '–';
  return m >= 1000 ? (m / 1000).toFixed(m >= 10000 ? 1 : 2) + ' km' : Math.round(m) + ' m';
}
function fmtTime(h) {
  if (h == null || !isFinite(h)) return '–';
  const min = Math.round(h * 60);
  return Math.floor(min / 60) + ':' + String(min % 60).padStart(2, '0') + ' h';
}
