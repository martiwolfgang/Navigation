'use strict';

// ---------- Karte (swisstopo / map.geo.admin.ch WMTS in Web-Mercator) ----------
const CH_BOUNDS = L.latLngBounds([45.39, 5.13], [48.24, 11.49]);
const wmts = (layer, ext, maxNative) => L.tileLayer(
  `https://wmts.geo.admin.ch/1.0.0/${layer}/default/current/3857/{z}/{x}/{y}.${ext}`,
  { maxZoom: 20, maxNativeZoom: maxNative, bounds: CH_BOUNDS, crossOrigin: true,
    attribution: '© <a href="https://www.swisstopo.admin.ch" target="_blank">swisstopo</a>' });

const baseLayers = {
  farbe: wmts('ch.swisstopo.pixelkarte-farbe', 'jpeg', 18),
  grau: wmts('ch.swisstopo.pixelkarte-grau', 'jpeg', 18),
  luftbild: wmts('ch.swisstopo.swissimage', 'jpeg', 19),
};
const hikingLayer = wmts('ch.swisstopo.swisstlm3d-wanderwege', 'png', 18);

const map = L.map('map', { zoomControl: false, maxBounds: CH_BOUNDS.pad(0.5), minZoom: 7 })
  .setView([46.8, 8.23], 8);
map.attributionControl.setPrefix(false);

let currentBase = localStorage.getItem('layer') || 'farbe';
if (!baseLayers[currentBase]) currentBase = 'farbe';
baseLayers[currentBase].addTo(map);
const hikingOn = localStorage.getItem('hiking') !== '0';
document.getElementById('hikingToggle').checked = hikingOn;
if (hikingOn) hikingLayer.addTo(map);

// ---------- DOM ----------
const $ = id => document.getElementById(id);
const ui = {
  file: $('fileInput'), name: $('trackName'), nav: $('navBtn'), locate: $('locateBtn'),
  fit: $('fitBtn'), reverse: $('reverseBtn'), layerBtn: $('layerBtn'), layerMenu: $('layerMenu'),
  remain: $('sRemain'), ascent: $('sAscent'), descent: $('sDescent'), time: $('sTime'), ele: $('sEle'),
  off: $('offTrack'), offDist: $('offDist'), profile: $('profile'), toast: $('toast'), panel: $('panel'),
};

// Karte unten nicht unter dem Panel verstecken (Attribution bleibt sichtbar)
function fitMapToPanel() {
  $('map').style.bottom = (ui.panel.offsetHeight - 18) + 'px';
  map.invalidateSize();
}
window.addEventListener('resize', fitMapToPanel);

function toast(msg, ms = 2500) {
  ui.toast.textContent = msg;
  ui.toast.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => ui.toast.classList.add('hidden'), ms);
}

// ---------- Zustand ----------
let gpx = null;          // geparstes GPX
let route = null;        // buildRoute()-Ergebnis
let reversed = false;
let lines = null;        // { done, todo } Polylines
let wptLayer = L.layerGroup().addTo(map);
let startEndLayer = L.layerGroup().addTo(map);
let navActive = false, watchId = null, follow = true, wakeLock = null;
let lastFix = null, lastLoc = null, lastIdx = null, arrived = false;
let meMarker = null, accCircle = null, profileMarker = null;
let turnLayer = L.layerGroup().addTo(map);
let nextTurn = 0, announced = new Set();
let outCount = 0, outSince = 0, alarmActive = false, lastAlarm = 0;

// ---------- Einstellungen ----------
const settings = Object.assign({ corridor: 15, announce: 25, voice: true, beep: true, vibrate: true },
  JSON.parse(localStorage.getItem('settings') || '{}'));
const saveSettings = () => localStorage.setItem('settings', JSON.stringify(settings));

const sUi = { menu: $('settingsMenu'), corridor: $('corridorIn'), corridorVal: $('corridorVal'),
  announce: $('announceIn'), announceVal: $('announceVal'), voice: $('voiceIn'), beep: $('beepIn'),
  vibrate: $('vibrateIn') };
function renderSettings() {
  sUi.corridor.value = settings.corridor; sUi.corridorVal.textContent = settings.corridor;
  sUi.announce.value = settings.announce; sUi.announceVal.textContent = settings.announce;
  sUi.voice.checked = settings.voice; sUi.beep.checked = settings.beep; sUi.vibrate.checked = settings.vibrate;
  $('voiceBtn').textContent = settings.voice ? '🔊' : '🔇';
  updateCorridorWidth();
}
sUi.corridor.oninput = e => { settings.corridor = +e.target.value; saveSettings(); renderSettings(); };
sUi.announce.oninput = e => { settings.announce = +e.target.value; saveSettings(); renderSettings(); };
sUi.voice.onchange = e => { settings.voice = e.target.checked; saveSettings(); renderSettings(); };
sUi.beep.onchange = e => { settings.beep = e.target.checked; saveSettings(); };
sUi.vibrate.onchange = e => { settings.vibrate = e.target.checked; saveSettings(); };
$('settingsBtn').onclick = e => {
  e.stopPropagation(); sUi.menu.classList.toggle('hidden'); $('offlineMenu').classList.add('hidden');
};
$('closeSettingsBtn').onclick = () => sUi.menu.classList.add('hidden');
$('voiceBtn').onclick = () => {
  settings.voice = !settings.voice; saveSettings(); renderSettings(); unlockAudio();
  toast(settings.voice ? 'Sprachausgabe ein' : 'Sprachausgabe aus');
  if (settings.voice) speak('Sprachausgabe eingeschaltet');
};
$('testVoiceBtn').onclick = () => {
  unlockAudio();
  const was = settings.voice; settings.voice = true;
  speak(`In ${settings.announce} Metern rechts abbiegen`);
  settings.voice = was;
  const v = germanVoice();
  toast((v ? 'Stimme: ' + v.name : 'Keine deutsche Stimme gefunden – Standardstimme wird verwendet') +
    (was ? '' : ' · Hinweis: Sprachausgabe ist ausgeschaltet (🔇)'), 4000);
};

// ---------- Sprachausgabe & Töne ----------
let audioCtx = null;
function unlockAudio() {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    audioCtx.resume();
  } catch { /* egal */ }
}

// Sprachausgabe. Hinweise zu Handy-Browsern:
// - Die erste Ansage muss direkt aus einem Tipp heraus kommen (Start-Knopf / 🔊) – das schaltet sie frei.
// - cancel() direkt vor speak() verschluckt auf Android-Chrome die neue Ansage → kurz warten.
// - Die Utterance muss referenziert bleiben, sonst bricht Chrome sie ab.
const synth = window.speechSynthesis || null;
let currentUtterance = null, voices = [];
if (synth) {
  const loadVoices = () => { voices = synth.getVoices(); };
  loadVoices();
  if (synth.addEventListener) synth.addEventListener('voiceschanged', loadVoices);
}
function germanVoice() {
  if (!voices.length && synth) voices = synth.getVoices();
  return voices.find(v => v.lang === 'de-CH') || voices.find(v => v.lang === 'de-DE') ||
         voices.find(v => (v.lang || '').toLowerCase().replace('_', '-').startsWith('de'));
}
function speak(text) {
  if (!settings.voice) return;
  if (!synth) { toast('Dieser Browser unterstützt keine Sprachausgabe.'); return; }
  const go = () => {
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'de-DE';
    const v = germanVoice(); if (v) u.voice = v;
    u.onerror = e => {
      if (e.error !== 'interrupted' && e.error !== 'canceled')
        toast('Sprachausgabe-Fehler: ' + e.error + (e.error === 'not-allowed' ? ' – bitte 🔊 antippen' : ''), 5000);
    };
    u.onend = () => { if (currentUtterance === u) currentUtterance = null; };
    currentUtterance = u;
    synth.resume(); // falls der Browser die Ausgabe pausiert hat
    synth.speak(u);
  };
  if (synth.speaking || synth.pending) { synth.cancel(); setTimeout(go, 250); }
  else go();
}
// Nach dem Zurückkehren in die App hängt die Sprachausgabe manchmal → Warteschlange leeren
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && synth && !synth.speaking) { synth.cancel(); synth.resume(); }
});
function beep(times = 3) {
  if (!settings.beep || !audioCtx) return;
  let t = audioCtx.currentTime;
  for (let i = 0; i < times; i++) {
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.type = 'square'; o.frequency.value = i % 2 ? 660 : 880; g.gain.value = 0.12;
    o.connect(g).connect(audioCtx.destination);
    o.start(t); o.stop(t + 0.22); t += 0.32;
  }
}
const vibrate = p => { if (settings.vibrate && navigator.vibrate) navigator.vibrate(p); };

// ---------- GPX laden ----------
ui.file.addEventListener('change', async e => {
  const f = e.target.files[0];
  if (!f) return;
  loadGPXText(await f.text(), f.name, true);
  ui.file.value = '';
});

// Datei per "Öffnen mit" (installierte PWA, Chromium)
if ('launchQueue' in window) {
  window.launchQueue.setConsumer(async params => {
    if (!params.files || !params.files.length) return;
    const f = await params.files[0].getFile();
    loadGPXText(await f.text(), f.name, true);
  });
}

function loadGPXText(text, fileName, save) {
  try {
    gpx = parseGPX(text);
  } catch (err) {
    toast('Fehler: ' + err.message, 4000);
    return;
  }
  gpx.name = gpx.name || (fileName || '').replace(/\.gpx$/i, '') || 'Route';
  if (save) {
    reversed = false;
    try {
      localStorage.setItem('gpx', text);
      localStorage.setItem('gpxName', fileName || '');
      localStorage.setItem('reversed', '0');
    } catch { toast('Route zu gross zum Speichern – bleibt nur bis zum Neuladen.'); }
  }
  setupRoute(true);
}

function setupRoute(fit) {
  const pts = reversed ? [...gpx.points].reverse() : gpx.points;
  route = buildRoute(pts);
  route.turns = detectTurns(route, gpx.waypoints);
  lastIdx = null; arrived = false; nextTurn = 0; announced = new Set();

  if (lines) { lines.done.remove(); lines.todo.remove(); lines.halo.remove(); lines.corridor.remove(); }
  const ll = route.pts.map(p => [p.lat, p.lon]);
  lines = {
    corridor: L.polyline(ll, { color: '#1a73e8', opacity: .18, lineCap: 'round', lineJoin: 'round',
      interactive: false }),
    halo: L.polyline(ll, { color: '#fff', weight: 9, opacity: .8 }).addTo(map),
    todo: L.polyline(ll, { color: '#d52b1e', weight: 5, opacity: .95 }).addTo(map),
    done: L.polyline([], { color: '#888', weight: 5, opacity: .9 }).addTo(map),
  };

  startEndLayer.clearLayers();
  const flag = (p, color, label) => L.circleMarker([p.lat, p.lon],
    { radius: 8, color: '#fff', weight: 3, fillColor: color, fillOpacity: 1 })
    .bindTooltip(label).addTo(startEndLayer);
  flag(route.pts[0], '#2e7d32', 'Start');
  flag(route.pts[route.n - 1], '#000', 'Ziel');

  turnLayer.clearLayers();
  for (const t of route.turns) {
    L.marker([t.lat, t.lon], { icon: L.divIcon({ className: '', html: '<div class="turnDot"></div>',
      iconSize: [14, 14], iconAnchor: [7, 7] }) })
      .bindTooltip(t.label + (t.place ? ' – ' + t.place : '')).addTo(turnLayer);
  }
  if (navActive) lines.corridor.addTo(map).bringToBack();
  updateCorridorWidth();

  wptLayer.clearLayers();
  for (const w of gpx.waypoints) {
    L.circleMarker([w.lat, w.lon], { radius: 6, color: '#fff', weight: 2, fillColor: '#1565c0', fillOpacity: 1 })
      .bindTooltip(w.name || 'Wegpunkt').addTo(wptLayer);
  }

  ui.name.textContent = `${gpx.name}${reversed ? ' (umgekehrt)' : ''} · ${fmtDist(route.total)}` +
    ` · ${route.turns.length} Abzweigungen` +
    (route.hasEle ? ` · ↑${Math.round(route.totalAsc)} m ↓${Math.round(route.totalDesc)} m` : '');
  ui.nav.disabled = false;
  $('clearBtn').classList.remove('hidden');
  if (fit) map.fitBounds(lines.todo.getBounds(), { padding: [30, 30] });
  updateStats(null);
  drawProfile();
}

function clearRoute() {
  if (navActive) stopNav();
  if (lines) { Object.values(lines).forEach(l => l.remove()); lines = null; }
  [startEndLayer, wptLayer, turnLayer].forEach(g => g.clearLayers());
  if (profileMarker) { profileMarker.remove(); profileMarker = null; }
  gpx = null; route = null; reversed = false; lastIdx = null;
  ['gpx', 'gpxName', 'reversed'].forEach(k => localStorage.removeItem(k));
  ui.name.textContent = 'Keine Route geladen';
  ui.nav.disabled = true;
  $('clearBtn').classList.add('hidden');
  [ui.remain, ui.ascent, ui.descent, ui.time, ui.ele].forEach(e => e.textContent = '–');
  drawProfile();
  toast('Route gelöscht');
}
$('clearBtn').onclick = () => {
  if (gpx && confirm(`Route „${gpx.name}“ löschen?`)) clearRoute();
};

// ---------- Knöpfe ----------
ui.fit.onclick = () => {
  if (!route) return toast('Zuerst eine GPX-Datei öffnen.');
  follow = false; setFollowUi();
  map.fitBounds(lines.todo.getBounds(), { padding: [30, 30] });
};
ui.reverse.onclick = () => {
  if (!gpx) return toast('Zuerst eine GPX-Datei öffnen.');
  reversed = !reversed;
  localStorage.setItem('reversed', reversed ? '1' : '0');
  setupRoute(false);
  if (lastFix) onPosition(lastFix);
  toast(reversed ? 'Route umgekehrt' : 'Ursprüngliche Richtung');
};
ui.locate.onclick = () => {
  follow = true; setFollowUi();
  if (lastLoc) map.setView(lastLoc, Math.max(map.getZoom(), 15));
  else if (!navActive) startWatch();
};
ui.layerBtn.onclick = e => { e.stopPropagation(); ui.layerMenu.classList.toggle('hidden'); markLayer(); };
document.addEventListener('click', e => {
  if (!ui.layerMenu.contains(e.target) && e.target !== ui.layerBtn) ui.layerMenu.classList.add('hidden');
});
ui.layerMenu.querySelectorAll('button[data-layer]').forEach(b => b.onclick = () => {
  map.removeLayer(baseLayers[currentBase]);
  currentBase = b.dataset.layer;
  baseLayers[currentBase].addTo(map).bringToBack();
  localStorage.setItem('layer', currentBase);
  markLayer();
});
$('hikingToggle').onchange = e => {
  if (e.target.checked) hikingLayer.addTo(map); else map.removeLayer(hikingLayer);
  localStorage.setItem('hiking', e.target.checked ? '1' : '0');
};
function markLayer() {
  ui.layerMenu.querySelectorAll('button[data-layer]')
    .forEach(b => b.classList.toggle('sel', b.dataset.layer === currentBase));
}

map.on('dragstart', () => { if (follow) { follow = false; setFollowUi(); } });
function setFollowUi() { ui.locate.classList.toggle('on', follow && !!lastLoc); }

// ---------- Navigation ----------
ui.nav.onclick = () => navActive ? stopNav() : startNav();

async function startNav() {
  if (!route) return;
  navActive = true; follow = true; arrived = false; lastIdx = null; nextTurn = 0;
  announced = new Set(); alarmActive = false; outCount = 0; outSince = 0;
  ui.nav.textContent = '■ Navigation beenden';
  ui.nav.classList.add('active');
  unlockAudio();
  speak('Navigation gestartet');
  lines.corridor.addTo(map).bringToBack();
  updateCorridorWidth();
  $('turnBanner').classList.remove('hidden');
  startWatch();
  await requestWakeLock();
  if (lastLoc) map.setView(lastLoc, Math.max(map.getZoom(), 16));
}

function stopNav() {
  navActive = false;
  ui.nav.textContent = '▶ Navigation starten';
  ui.nav.classList.remove('active');
  ui.off.classList.add('hidden');
  $('gpsWarn').classList.add('hidden');
  $('turnBanner').classList.add('hidden');
  if (lines) lines.corridor.remove();
  if ('speechSynthesis' in window) speechSynthesis.cancel();
  alarmActive = false;
  fitMapToPanel();
  if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
}

// Korridor auf der Karte in echter Breite (Meter → Pixel) zeichnen
function updateCorridorWidth() {
  if (!lines) return;
  const c = map.getCenter();
  const mpp = 40075016.686 * Math.cos(c.lat * Math.PI / 180) / Math.pow(2, map.getZoom() + 8);
  lines.corridor.setStyle({ weight: Math.max(2, 2 * settings.corridor / mpp) });
}
map.on('zoomend', updateCorridorWidth);

// ---------- Abbiegehinweise ----------
function arrowPath(angle) {
  if (angle == null) return 'M-25 20 L-25 -30 M-25 -30 L15 -20 L-25 -8'; // Zielflagge
  if (Math.abs(angle) >= 155) { // Umkehren
    const s = angle > 0 ? 1 : -1;
    return `M${-12 * s} 40 L${-12 * s} -5 A${15} ${15} 0 0 ${s > 0 ? 1 : 0} ${18 * s} -5 L${18 * s} 25 ` +
           `M${6 * s} 13 L${18 * s} 27 L${30 * s} 13`;
  }
  const r = angle * Math.PI / 180, L1 = 34;
  const ex = L1 * Math.sin(r), ey = -L1 * Math.cos(r);
  const h = 16, a1 = r + Math.PI * 0.8, a2 = r - Math.PI * 0.8;
  return `M0 42 L0 0 L${ex} ${ey} M${ex + h * Math.sin(a1)} ${ey - h * Math.cos(a1)} L${ex} ${ey} ` +
         `L${ex + h * Math.sin(a2)} ${ey - h * Math.cos(a2)}`;
}

function updateTurns(along, onRoute) {
  const turns = route.turns, pass = 8;
  while (nextTurn < turns.length && turns[nextTurn].along < along - pass) nextTurn++;
  while (nextTurn > 0 && turns[nextTurn - 1].along >= along - pass) nextTurn--;
  const t = turns[nextTurn];
  const banner = $('turnBanner');

  if (!t) {
    const d = route.total - along;
    $('turnPath').setAttribute('d', arrowPath(null));
    $('turnDist').textContent = fmtDist(d);
    $('turnLabel').textContent = 'Ziel';
    $('turnSub').textContent = 'Keine weiteren Abzweigungen';
    banner.classList.toggle('near', d <= settings.announce);
    if (d <= settings.announce && onRoute && !announced.has('ziel')) {
      announced.add('ziel');
      speak(`In ${roundSpeech(d)} Metern erreichst du das Ziel`);
    }
    return;
  }

  const d = Math.max(0, t.along - along);
  const after = turns[nextTurn + 1] ? turns[nextTurn + 1].along - t.along : route.total - t.along;
  $('turnPath').setAttribute('d', arrowPath(t.angle));
  $('turnDist').textContent = d < 5 ? 'Jetzt' : 'in ' + fmtDist(Math.round(d / 5) * 5 || d);
  $('turnLabel').textContent = t.label;
  $('turnSub').textContent = (t.place ? 'bei ' + t.place + ' · ' : '') + 'danach ' + fmtDist(after);
  const near = d <= settings.announce;
  banner.classList.toggle('near', near);

  if (near && onRoute && !announced.has(nextTurn)) {
    announced.add(nextTurn);
    vibrate([150, 80, 150]);
    speak(`In ${roundSpeech(d)} Metern ${t.speech}${t.place ? ', bei ' + t.place : ''}`);
  }
}
const roundSpeech = d => Math.max(5, Math.round(d / 5) * 5);

// ---------- Korridor-Überwachung ----------
function checkCorridor(loc, pos) {
  const now = Date.now(), acc = pos.coords.accuracy;
  const out = loc.offset > settings.corridor;
  const back = loc.offset <= settings.corridor * 0.8; // Hysterese gegen Flackern

  if (out) { outCount++; if (!outSince) outSince = now; }
  else if (!alarmActive) { outCount = 0; outSince = 0; }
  if (back) {
    if (alarmActive) { speak('Du bist zurück auf der Route'); vibrate(200); toast('✅ Zurück auf der Route'); }
    alarmActive = false; outCount = 0; outSince = 0;
  }
  // Erst alarmieren, wenn mind. 2 Messungen und 3 s ausserhalb (GPS-Ausreisser ignorieren)
  if (out && !alarmActive && outCount >= 2 && now - outSince >= 3000) { alarmActive = true; lastAlarm = 0; }

  if (alarmActive) {
    ui.offDist.textContent = `${Math.round(loc.offset)} m – Route liegt ${loc.routeSide}`;
    ui.off.classList.remove('hidden');
    if (now - lastAlarm > 30000) { // alle 30 s wiederholen
      lastAlarm = now;
      vibrate([400, 150, 400, 150, 400]);
      beep(3);
      setTimeout(() => speak(`Achtung, Route verlassen. ${Math.round(loc.offset)} Meter. Die Route liegt ${loc.routeSide}.`), 900);
    }
  } else ui.off.classList.add('hidden');

  const gw = $('gpsWarn');
  if (acc > settings.corridor) {
    gw.textContent = `GPS ungenau (±${Math.round(acc)} m) – Korridor ${settings.corridor} m evtl. zu eng`;
    gw.classList.remove('hidden');
  } else gw.classList.add('hidden');
}

function startWatch() {
  if (!('geolocation' in navigator)) return toast('Dieses Gerät unterstützt kein GPS im Browser.');
  if (watchId != null) return;
  watchId = navigator.geolocation.watchPosition(onPosition, err => {
    const msg = { 1: 'Standortzugriff verweigert – bitte in den Einstellungen erlauben.',
                  2: 'Standort nicht verfügbar.', 3: 'GPS-Zeitüberschreitung.' }[err.code] || err.message;
    toast(msg, 4000);
    if (err.code === 1) { navigator.geolocation.clearWatch(watchId); watchId = null; stopNav(); }
  }, { enableHighAccuracy: true, maximumAge: 2000, timeout: 20000 });
}

async function requestWakeLock() {
  try {
    if ('wakeLock' in navigator) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    }
  } catch { /* nicht unterstützt oder abgelehnt */ }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && navActive && !wakeLock) requestWakeLock();
});

function onPosition(pos) {
  lastFix = pos;
  const { latitude: lat, longitude: lon, accuracy, heading, speed } = pos.coords;
  lastLoc = L.latLng(lat, lon);

  if (!meMarker) {
    meMarker = L.marker(lastLoc, { interactive: false, zIndexOffset: 1000, icon: L.divIcon({
      className: '', iconSize: [22, 22], iconAnchor: [11, 11],
      html: '<div class="me"><div class="arrow hidden"></div><div class="dot"></div></div>' }) }).addTo(map);
    accCircle = L.circle(lastLoc, { radius: accuracy, color: '#1a73e8', weight: 1, fillOpacity: .12,
      interactive: false }).addTo(map);
    map.setView(lastLoc, Math.max(map.getZoom(), 15));
  } else {
    meMarker.setLatLng(lastLoc);
    accCircle.setLatLng(lastLoc).setRadius(accuracy);
  }
  const arrow = meMarker.getElement() && meMarker.getElement().querySelector('.arrow');
  if (arrow) {
    const moving = heading != null && !isNaN(heading) && speed != null && speed > 0.6;
    arrow.classList.toggle('hidden', !moving);
    if (moving) arrow.style.transform = `rotate(${heading}deg)`;
  }
  setFollowUi();
  if (follow) map.panTo(lastLoc, { animate: true });

  if (route) updateStats(pos);
}

function updateStats(pos) {
  if (!route) return;
  let loc = null;
  if (pos) {
    loc = locateOnRoute(route, pos.coords.latitude, pos.coords.longitude, lastIdx);
    lastIdx = loc.idx;
  }
  const along = loc ? loc.along : 0;
  const remain = route.total - along;
  const asc = route.totalAsc - (loc ? loc.asc : 0);
  const desc = route.totalDesc - (loc ? loc.desc : 0);

  ui.remain.textContent = fmtDist(remain);
  ui.ascent.textContent = route.hasEle ? Math.round(asc) + ' m' : '–';
  ui.descent.textContent = route.hasEle ? Math.round(desc) + ' m' : '–';
  ui.time.textContent = fmtTime(hikingTime(remain, route.hasEle ? asc : 0, route.hasEle ? desc : 0));
  const gpsAlt = pos && pos.coords.altitude;
  ui.ele.textContent = gpsAlt != null ? Math.round(gpsAlt) + ' m'
    : (loc && route.hasEle ? Math.round(loc.ele) + ' m' : '–');

  if (!loc) { lines.done.setLatLngs([]); drawProfile(); return; }

  // Erledigten Teil grau einfärben (nur wenn nah an der Route)
  if (loc.offset < 100) {
    const done = route.pts.slice(0, loc.idx + 1).map(p => [p.lat, p.lon]);
    const a = route.pts[loc.idx], b = route.pts[loc.idx + 1];
    done.push([a.lat + loc.t * (b.lat - a.lat), a.lon + loc.t * (b.lon - a.lon)]);
    lines.done.setLatLngs(done);
  }
  drawProfile(along);

  if (!navActive) return;

  checkCorridor(loc, pos);
  updateTurns(along, loc.offset <= settings.corridor * 2);
  fitMapToPanel();

  if (!arrived && remain < 15 && loc.offset < settings.corridor * 2) {
    arrived = true;
    vibrate([500, 200, 500]);
    toast('🏁 Ziel erreicht!', 5000);
    speak('Ziel erreicht');
  }
}

// ---------- Höhenprofil ----------
function drawProfile(along) {
  const c = ui.profile, dpr = window.devicePixelRatio || 1;
  const w = c.clientWidth, h = c.clientHeight;
  c.width = w * dpr; c.height = h * dpr;
  const g = c.getContext('2d');
  g.scale(dpr, dpr);
  g.clearRect(0, 0, w, h);
  if (!route || !route.hasEle) {
    g.fillStyle = '#999'; g.font = '13px sans-serif'; g.textAlign = 'center';
    g.fillText(route ? 'Keine Höhendaten in der GPX-Datei' : 'GPX-Datei öffnen, um eine Route anzuzeigen', w / 2, h / 2 + 4);
    return;
  }
  let min = Infinity, max = -Infinity;
  for (const e of route.ele) { if (e < min) min = e; if (e > max) max = e; }
  const pad = Math.max(20, (max - min) * 0.1);
  min -= pad; max += pad;
  const X = d => d / route.total * (w - 40) + 34;
  const Y = e => h - 4 - (e - min) / (max - min) * (h - 10);

  g.beginPath();
  g.moveTo(X(0), h);
  for (let i = 0; i < route.n; i++) g.lineTo(X(route.dist[i]), Y(route.ele[i]));
  g.lineTo(X(route.total), h);
  g.closePath();
  g.fillStyle = 'rgba(213,43,30,.15)'; g.fill();
  g.beginPath();
  for (let i = 0; i < route.n; i++) g.lineTo(X(route.dist[i]), Y(route.ele[i]));
  g.strokeStyle = '#d52b1e'; g.lineWidth = 2; g.stroke();

  g.fillStyle = '#777'; g.font = '10px sans-serif'; g.textAlign = 'right';
  g.fillText(Math.round(max - pad) + '', 30, Y(max - pad) + 4);
  g.fillText(Math.round(min + pad) + '', 30, Y(min + pad));

  if (along != null) {
    let i = 0;
    while (i < route.n - 2 && route.dist[i + 1] < along) i++;
    const seg = route.dist[i + 1] - route.dist[i] || 1;
    const e = route.ele[i] + (along - route.dist[i]) / seg * (route.ele[i + 1] - route.ele[i]);
    g.beginPath(); g.arc(X(along), Y(e), 5, 0, 2 * Math.PI);
    g.fillStyle = '#1a73e8'; g.fill(); g.strokeStyle = '#fff'; g.lineWidth = 2; g.stroke();
  }
}

// Antippen des Profils zeigt den Punkt auf der Karte
ui.profile.addEventListener('click', e => {
  if (!route) return;
  const r = ui.profile.getBoundingClientRect();
  const d = Math.max(0, Math.min(1, (e.clientX - r.left - 34) / (r.width - 40))) * route.total;
  let i = 0;
  while (i < route.n - 2 && route.dist[i + 1] < d) i++;
  const p = route.pts[i];
  follow = false; setFollowUi();
  if (profileMarker) profileMarker.remove();
  profileMarker = L.circleMarker([p.lat, p.lon], { radius: 7, color: '#fff', weight: 3, fillColor: '#ff9800', fillOpacity: 1 })
    .bindTooltip(`${fmtDist(d)}${route.hasEle ? ' · ' + Math.round(route.ele[i]) + ' m ü. M.' : ''}`, { permanent: true })
    .addTo(map);
  map.panTo([p.lat, p.lon]);
});

// ---------- Start ----------
renderSettings();
fitMapToPanel();
const saved = localStorage.getItem('gpx');
if (saved) {
  reversed = localStorage.getItem('reversed') === '1';
  loadGPXText(saved, localStorage.getItem('gpxName'), false);
} else {
  drawProfile();
}

if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
