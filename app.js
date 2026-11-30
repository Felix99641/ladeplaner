'use strict';
/* Ladeplaner – Routen mit Ladestopps für E-Autos.
   Daten: Nominatim (Orte), OSRM (Routen), Overpass/OpenStreetMap (Ladesäulen), Esri (Kartenbild). */
{
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { return false; } },
  del(k) { try { localStorage.removeItem(k); } catch (e) {} }
};

/* ---------- Einstellungen ---------- */
const DEF = { cap: 58, maxkw: 120, cons: 18, soc: 80, minArr: 10, target: 80, minDest: 15, minKw: 50 };
const LABELS = {
  soc: 'Akku bei Abfahrt %', cons: 'Verbrauch kWh/100 km', cap: 'Akku netto kWh', maxkw: 'Max. DC-Ladeleistung kW',
  minArr: 'Ankunft am Lader min. %', target: 'Laden bis %', minDest: 'Ankunft am Ziel min. %', minKw: 'Lader ab kW'
};
let S = { ...DEF, ...store.get('lp_settings', {}) };
let favs = store.get('lp_favs', {});
let recent = store.get('lp_recent', []);

/* ---------- Zustand ---------- */
let A = null, B = null;           // Start/Ziel {lat,lon,name}
let ROUTES = [], RI = 0;          // Routen und gewählte Route
let vias = [];                    // feste Ladestopps
let ov = {};                      // gewählte Alternativen: Stopp-Index -> Station-ID
let picked = new Set();           // vom Nutzer ausdrücklich gewählte Stopps (Station-IDs)
let view = 'plan', stopIdx = 0, exTab = 'top', selSt = null, prevView = 'plan';
let sheetState = 'mid', watchId = null, drivePos = null, justDragged = false;
const R = () => ROUTES[RI];

/* ---------- Karte ---------- */
const map = L.map('map', { zoomControl: false, attributionControl: false }).setView([51.2, 10.4], 6);
L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19 }).addTo(map);
L.control.attribution({ position: 'topright', prefix: false }).addAttribution('Karte © Esri · Ladesäulen © OpenStreetMap').addTo(map);
const LY = {};
['route', 'st', 'hubs', 'stops', 'favs', 'me'].forEach(k => LY[k] = L.layerGroup().addTo(map));

/* ---------- Hilfen ---------- */
const rad = x => x * Math.PI / 180;
const dkm = (a, b, c, d) => { const x = rad(d - b) * Math.cos(rad((a + c) / 2)), y = rad(c - a); return Math.sqrt(x * x + y * y) * 6371; };
const fmtMin = m => { m = Math.max(0, Math.round(m)); const h = Math.floor(m / 60); return h ? `${h}:${String(m % 60).padStart(2, '0')} h` : `${m} min`; };
const fmtDelta = m => { m = Math.round(m); return m === 0 ? '±0' : (m > 0 ? '+' : '−') + Math.abs(m) + ' min'; };
const clock = mins => { const d = new Date(Date.now() + mins * 60000); return d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' }); };
const pct = km => km * S.cons / 100 / S.cap * 100;
let toastT;
function toast(t) { const el = $('toast'); el.textContent = t; el.classList.remove('hide'); clearTimeout(toastT); toastT = setTimeout(() => el.classList.add('hide'), 4200); }
let loadTimer;
function loading(title, sub) {
  const el = $('loading');
  clearInterval(loadTimer);
  if (!title) { el.classList.add('hide'); return; }
  $('loadT').textContent = title; el.classList.remove('hide');
  const t0 = Date.now();
  const upd = () => { $('loadS').textContent = (sub ? sub + ' · ' : '') + Math.round((Date.now() - t0) / 1000) + ' s'; };
  upd(); loadTimer = setInterval(upd, 1000);
}
async function getJSON(url, opt, ms = 90000) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), ms);
  try { const r = await fetch(url, { ...opt, signal: ctl.signal }); if (!r.ok) throw new Error('HTTP ' + r.status); return await r.json(); }
  finally { clearTimeout(t); }
}

/* ---------- Orte suchen ---------- */
const NOMI = 'https://nominatim.openstreetmap.org/search?format=json&accept-language=de&countrycodes=de,at,ch,fr,it,nl,be,lu,dk,pl,cz&';
async function geocode(input) {
  const v = input.value.trim();
  if (input.dataset.lat) return { lat: +input.dataset.lat, lon: +input.dataset.lon, name: v };
  const m = v.match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);
  if (m) return { lat: +m[1], lon: +m[2], name: v };
  const j = await getJSON(NOMI + 'limit=1&q=' + encodeURIComponent(v), {}, 20000);
  if (!j.length) throw new Error(`„${v}“ wurde nicht gefunden.`);
  return { lat: +j[0].lat, lon: +j[0].lon, name: v };
}
let suggT, suggFor = null;
function suggest(input) {
  clearTimeout(suggT);
  const v = input.value.trim();
  if (v.length < 3) { $('sugg').hidden = true; return; }
  suggT = setTimeout(async () => {
    try {
      const j = await getJSON(NOMI + 'limit=5&q=' + encodeURIComponent(v), {}, 10000);
      if (document.activeElement !== input) return;
      suggFor = input;
      $('sugg').innerHTML = j.map((r, i) => {
        const parts = r.display_name.split(', ');
        return `<li><button data-s="${i}" data-lat="${esc(r.lat)}" data-lon="${esc(r.lon)}" data-n="${esc(parts[0])}">${esc(parts[0])}<small>${esc(parts.slice(1, 4).join(', '))}</small></button></li>`;
      }).join('');
      $('sugg').hidden = !j.length;
    } catch (e) {}
  }, 450);
}
for (const id of ['from', 'to']) {
  const el = $(id);
  el.addEventListener('input', () => { delete el.dataset.lat; delete el.dataset.lon; suggest(el); });
  el.addEventListener('keydown', e => {
    if (e.key !== 'Enter') return;
    $('sugg').hidden = true;
    if (id === 'from' && !$('to').value.trim()) $('to').focus(); else { el.blur(); run(); }
  });
  el.addEventListener('blur', () => setTimeout(() => { if (!$('sugg').contains(document.activeElement)) $('sugg').hidden = true; }, 200));
}
$('sugg').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b || !suggFor) return;
  suggFor.value = b.dataset.n; suggFor.dataset.lat = b.dataset.lat; suggFor.dataset.lon = b.dataset.lon;
  $('sugg').hidden = true;
  if (suggFor.id === 'from' && !$('to').value.trim()) $('to').focus();
  else if ($('from').value.trim() && $('to').value.trim()) { suggFor.blur(); run(); }
});
$('swapBtn').onclick = () => {
  const f = $('from'), t = $('to'); const fv = f.value, fl = f.dataset.lat, fo = f.dataset.lon;
  f.value = t.value; t.value = fv;
  [['lat', fl, t.dataset.lat], ['lon', fo, t.dataset.lon]].forEach(([k, a, b]) => { if (b) f.dataset[k] = b; else delete f.dataset[k]; if (a) t.dataset[k] = a; else delete t.dataset[k]; });
};
$('locBtn').onclick = () => {
  if (!navigator.geolocation) return toast('Standort ist auf diesem Gerät nicht verfügbar.');
  loading('Suche deinen Standort …');
  navigator.geolocation.getCurrentPosition(p => {
    loading();
    const f = $('from'); f.value = 'Mein Standort'; f.dataset.lat = p.coords.latitude; f.dataset.lon = p.coords.longitude;
    map.setView([p.coords.latitude, p.coords.longitude], 12);
    if (!$('to').value.trim()) $('to').focus();
  }, () => { loading(); toast('Standort nicht freigegeben. Erlaube den Zugriff in den Einstellungen von Safari.'); }, { enableHighAccuracy: true, timeout: 15000 });
};

/* ---------- Routen ---------- */
async function route(pts) {
  const url = 'https://router.project-osrm.org/route/v1/driving/' + pts.map(p => p.lon.toFixed(5) + ',' + p.lat.toFixed(5)).join(';') +
    '?overview=full&geometries=geojson&steps=true' + (pts.length === 2 ? '&alternatives=3' : '');
  const j = await getJSON(url, {}, 30000);
  if (j.code !== 'Ok' || !j.routes?.length) throw new Error('Für diese Strecke wurde keine Route gefunden.');
  return j.routes.slice(0, 3).map(rt => {
    const coords = rt.geometry.coordinates.map(c => [c[1], c[0]]);
    const k = Math.cos(rad(coords[Math.floor(coords.length / 2)][0]));
    const cum = [0];
    for (let i = 1; i < coords.length; i++) cum.push(cum[i - 1] + dkm(coords[i - 1][0], coords[i - 1][1], coords[i][0], coords[i][1]));
    // vereinfachte Linie (Punkt etwa alle 250 m) für schnelle Abstandsberechnung
    const px = [], py = [], pc = []; let last = -1;
    coords.forEach((c, i) => { if (cum[i] - last >= .25 || i === coords.length - 1) { px.push(c[1] * k); py.push(c[0]); pc.push(cum[i]); last = cum[i]; } });
    let la0 = 90, la1 = -90, lo0 = 180, lo1 = -180;
    coords.forEach(c => { la0 = Math.min(la0, c[0]); la1 = Math.max(la1, c[0]); lo0 = Math.min(lo0, c[1]); lo1 = Math.max(lo1, c[1]); });
    const via = [...new Set(rt.legs.map(l => l.summary).join(', ').split(', ').filter(Boolean))].slice(0, 3).join(' · ');
    return { coords, px, py, pc, box: [la0, lo0, la1, lo1], k, cum, km: rt.distance / 1000, min: rt.duration / 60, via, st: [] };
  });
}
function proj(s, rt) {
  const px = s.lon * rt.k, py = s.lat, X = rt.px, Y = rt.py; let best = 1e9, along = 0;
  for (let i = 1; i < X.length; i++) {
    const ax = X[i - 1], ay = Y[i - 1], dx = X[i] - ax, dy = Y[i] - ay, L2 = dx * dx + dy * dy;
    let t = L2 ? ((px - ax) * dx + (py - ay) * dy) / L2 : 0; t = t < 0 ? 0 : t > 1 ? 1 : t;
    const ex = px - ax - t * dx, ey = py - ay - t * dy, d = ex * ex + ey * ey;
    if (d < best) { best = d; along = rt.pc[i - 1] + t * (rt.pc[i] - rt.pc[i - 1]); }
  }
  s.off = Math.sqrt(best) * 111.2; s.along = along; s.detour = s.off * 2 * 1.3 / 45 * 60;
  return s;
}

/* ---------- Ladesäulen ---------- */
function parseSt(e) {
  const t = e.tags || {}; const lat = e.lat ?? e.center?.lat, lon = e.lon ?? e.center?.lon;
  if (lat == null || /^(private|no)$/.test(t.access || '')) return null;
  const keys = Object.keys(t); let kw = 0;
  for (const k of keys) {
    if (!/(output|maxpower)$/.test(k)) continue;
    for (const m of String(t[k]).matchAll(/(\d+(?:[.,]\d+)?)\s*(kw|w|kva)?/gi)) {
      let v = parseFloat(m[1].replace(',', '.')); const u = (m[2] || '').toLowerCase();
      if (u === 'w' || (!u && v > 1000)) v /= 1000;
      if (v > kw && v <= 1000) kw = v;
    }
  }
  const ccs = keys.some(k => /^socket:(type2_combo|tesla_supercharger_ccs|ccs)/.test(k));
  const ac = keys.some(k => /^socket:type2(:|$)/.test(k));
  const known = kw > 0;
  if (!known) kw = ccs ? 50 : (ac ? 11 : 0);
  return {
    id: e.type[0] + e.id, lat: +lat.toFixed(6), lon: +lon.toFixed(6), kw, known, ccs: ccs || kw >= 50, cap: parseInt(t.capacity) || 0,
    name: t.name || t.brand || t.operator || 'Ladestation', op: t.operator || t.brand || '',
    tesla: /tesla/i.test((t.operator || '') + (t.brand || '') + (t.name || ''))
  };
}
function merge(list) {
  const out = [], grid = new Map();
  const key = (a, b) => Math.round(a * 200) + ':' + Math.round(b * 200);
  for (const s of list) {
    let hit = null;
    const ga = Math.round(s.lat * 200), go = Math.round(s.lon * 200);
    for (let i = -1; i <= 1 && !hit; i++) for (let j = -1; j <= 1 && !hit; j++) {
      for (const o of grid.get((ga + i) + ':' + (go + j)) || []) if (dkm(o.lat, o.lon, s.lat, s.lon) < 0.08) { hit = o; break; }
    }
    if (hit) { if (s.kw > hit.kw) { hit.kw = s.kw; hit.known = s.known; } hit.cap = Math.max(hit.cap, s.cap); hit.ccs = hit.ccs || s.ccs; if (hit.name === 'Ladestation') hit.name = s.name; }
    else { const c = { ...s }; out.push(c); const k = key(s.lat, s.lon); if (!grid.has(k)) grid.set(k, []); grid.get(k).push(c); }
  }
  return out;
}
/* Ladesäulen in Deutschland: Ladesäulenregister der Bundesnetzagentur (data/stations.json, wöchentlich aktualisiert).
   Außerhalb Deutschlands zusätzlich OpenStreetMap über Overpass, falls erreichbar. */
let DB = null;
async function loadDB() {
  if (DB) return DB;
  const j = await getJSON('data/stations.json', { cache: 'default' }, 45000);
  DB = j.s.map((r, i) => {
    const op = j.ops[r[4]] || 'Ladestation';
    return { id: 'b' + i, lat: r[0], lon: r[1], kw: r[2], known: true, ccs: true, cap: r[3], op, name: op + (r[5] ? ' ' + r[5] : ''),
      addr: [r[6], r[5]].filter(Boolean).join(', '), h: r[7], tesla: /tesla/i.test(op) };
  });
  DB.built = j.built;
  return DB;
}
const inDE = (lat, lon) => lat > 47.27 && lat < 55.06 && lon > 5.87 && lon < 15.04;
const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter'];
async function foreignStations() {
  const pts = [];
  ROUTES.forEach(rt => { let last = -99; rt.coords.forEach((c, i) => { if (rt.cum[i] - last >= 5 && !inDE(c[0], c[1])) { pts.push(c[0].toFixed(3) + ',' + c[1].toFixed(3)); last = rt.cum[i]; } }); });
  if (pts.length < 3) return [];
  const q = `[out:json][timeout:25];nwr["amenity"="charging_station"]["socket:type2_combo"](around:3000,${pts.join(',')});out center tags;`;
  for (const ep of OVERPASS) {
    try { const j = await getJSON(ep, { method: 'POST', body: 'data=' + encodeURIComponent(q), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }, 30000);
      return merge(j.elements.map(parseSt).filter(Boolean)).filter(s => !inDE(s.lat, s.lon)); } catch (e) {}
  }
  toast('Für den Teil im Ausland konnten keine Ladesäulen geladen werden.');
  return [];
}
async function loadStations() {
  loading('Lade Ladesäulen …', 'Bundesnetzagentur');
  const db = await loadDB();
  const abroad = ROUTES.some(rt => rt.coords.filter((c, i) => i % 50 === 0).some(c => !inDE(c[0], c[1])));
  let extra = [];
  if (abroad) { loading('Suche Ladesäulen im Ausland …', 'OpenStreetMap'); extra = await foreignStations(); }
  loading('Plane Ladestopps …');
  await new Promise(r => setTimeout(r, 30));
  const all = db.concat(extra);
  for (const rt of ROUTES) {
    const m = .3, [a0, o0, a1, o1] = rt.box;
    rt.st = [];
    for (const s of all) {
      if (s.lat < a0 - m || s.lat > a1 + m || s.lon < o0 - m * 1.6 || s.lon > o1 + m * 1.6) continue;
      const c = proj({ ...s }, rt);
      if (c.off <= 20) rt.st.push(c);
    }
  }
  return ROUTES[0].st.length;
}

/* ---------- Ladeplanung ---------- */
const carKW = soc => S.maxkw * (soc < 35 ? .95 : soc < 50 ? .8 : soc < 60 ? .65 : soc < 70 ? .5 : soc < 80 ? .38 : soc < 90 ? .27 : .16);
function chargeMin(from, to, kw) {
  let m = 0;
  for (let s = Math.floor(from); s < Math.ceil(to); s++) m += (S.cap / 100) / Math.min(kw * .95, carKW(s)) * 60;
  return to > from ? m + 3 : 0;
}
function plan(rt, o = {}) {
  const stops = []; let pos = 0, soc = S.soc, warn = '';
  const fixed = id => picked.has(id) || vias.some(v => v.id === id);
  const usable = rt.st.filter(s => s.ccs && (fixed(s.id) ? s.off <= 25 : s.off <= 3 && s.kw >= S.minKw));
  // fest eingeplante Säulen sind Pflichtstopps, in Reihenfolge der Strecke
  const viaSt = vias.map(v => usable.find(s => s.id === v.id)).filter(Boolean).sort((a, b) => a.along - b.along);
  for (let i = 0; i < 15; i++) {
    const nv = viaSt.find(s => s.along > pos + .5);
    const reach = (soc - S.minArr) / pct(1);
    if (!nv && pos + (soc - S.minDest) / pct(1) >= rt.km) break;
    let cand = usable.filter(s => s.along > pos + 3 && s.along + s.off <= pos + reach);
    if (nv) cand = cand.filter(s => s.along <= nv.along);   // vor einem Pflichtstopp nur Säulen davor
    if (!cand.length) { warn = 'Kein passender Schnelllader in Reichweite. Versuche mehr Akku bei Abfahrt oder einen niedrigeren Wert bei „Lader ab kW“.'; break; }
    const score = s => (s.along - pos) / reach * 55 + Math.min(s.kw, S.maxkw * 1.25) / (S.maxkw * 1.25) * 30 + Math.min(s.cap || 2, 12) / 12 * 15 - s.detour * .8 + (favs[s.id] ? 15 : 0);
    cand.forEach(s => s.sc = score(s)); cand.sort((a, b) => b.sc - a.sc);
    let pick = cand[0];
    if (nv && cand.includes(nv)) pick = nv;
    if (o[i]) { const x = cand.find(c => c.id === o[i]); if (x) pick = x; }
    const arrive = soc - pct(pick.along - pos + pick.off);
    // so weit laden, dass der nächste Pflichtstopp bzw. das Ziel erreicht wird
    const nxt = viaSt.find(s => s.along > pick.along + .5);
    const need = nxt ? pct(nxt.along - pick.along + pick.off + nxt.off) + S.minArr + 3 : pct(rt.km - pick.along + pick.off) + S.minDest + 3;
    // bis 100 % laden, wenn dadurch ein zusätzlicher Stopp vor einem selbst gewählten Stopp oder dem Ziel entfällt
    const lim = fixed(pick.id) || nxt ? 100 : S.target + 15;
    const to = Math.min(100, need <= lim ? Math.max(arrive, need) : Math.max(arrive, S.target));
    stops.push({ st: pick, arrive, to, min: chargeMin(arrive, to, pick.kw), alts: cand.filter(c => c !== pick).slice(0, 6) });
    pos = pick.along; soc = to - pct(pick.off);
  }
  const chargeT = stops.reduce((a, x) => a + x.min, 0), detT = stops.reduce((a, x) => a + x.st.detour, 0);
  return { stops, warn, destSoc: soc - pct(rt.km - pos), chargeT, detT, total: rt.min + chargeT + detT };
}
// Wählt pro Stopp den Lader mit der kürzesten Gesamtzeit (jeder Stopp zählt 7 min extra, kleine
// Standorte unter 4 Ladepunkten weitere 4 min, weil sie öfter belegt sind). Vom Nutzer gewählte Stopps bleiben.
function planBest(rt, user = {}) {
  const o = { ...user };
  // Bewertung: Gesamtzeit + 7 min je Stopp (Abfahrt, Anstecken, Bezahlen) + 4 min für kleine Standorte
  const eff = p => p.warn ? 1e9 : p.total + p.stops.reduce((a, x) => a + 7 + (x.st.cap && x.st.cap < 4 ? 4 : 0), 0);
  for (let i = 0; i < 12; i++) {
    const P = plan(rt, o);
    if (i >= P.stops.length) return P;
    if (o[i]) continue;
    const x = P.stops[i];
    if (vias.some(v => v.id === x.st.id)) { o[i] = x.st.id; continue; }
    let best = x.st.id, bv = eff(P);
    for (const c of x.alts) { const v = eff(plan(rt, { ...o, [i]: c.id })); if (v < bv - .5) { bv = v; best = c.id; } }
    o[i] = best;
  }
  return plan(rt, o);
}
const curPlan = () => planBest(R(), ov);
function hubs(rt) {
  return rt.st.filter(s => s.ccs && s.kw >= 100 && s.cap >= 6)
    .map(s => ({ s, v: Math.min(s.cap, 20) * Math.min(s.kw, 300) - s.detour * 40 }))
    .sort((a, b) => b.v - a.v).slice(0, 10).map(x => x.s);
}

/* ---------- Ablauf ---------- */
async function run() {
  $('sugg').hidden = true;
  if (!$('from').value.trim() || !$('to').value.trim()) return toast('Bitte Start und Ziel eingeben.');
  vias = []; ov = {}; picked.clear();
  try {
    loading('Suche Orte …');
    const [a, b] = await Promise.all([geocode($('from')), geocode($('to'))]);
    await build(a, b);
    recent = [{ from: a.name, to: b.name, a, b }, ...recent.filter(r => !(r.from === a.name && r.to === b.name))].slice(0, 5);
    store.set('lp_recent', recent);
  } catch (e) { toast(e.name === 'AbortError' ? 'Zeitüberschreitung. Bitte noch einmal versuchen.' : (e.message || 'Unbekannter Fehler')); }
  loading();
}
async function build(a, b) {
  A = a; B = b;
  loading('Berechne Routen …');
  let pts = [a];
  if (vias.length) pts = pts.concat([...vias].sort((x, y) => x.along - y.along));
  pts.push(b);
  ROUTES = await route(pts); RI = 0; ov = {}; picked.clear();
  drawRoutes(); fit();
  const n = await loadStations();
  if (!vias.length && ROUTES.length > 1) {
    // schnellste Route inklusive Laden vorauswählen
    let best = 0, bt = 1e9;
    ROUTES.forEach((rt, i) => { const p = planBest(rt); if (!p.warn && p.total < bt) { bt = p.total; best = i; } });
    RI = best;
  }
  loading();
  sheetState = 'mid';
  go('plan'); drawRoutes(); fit();
  if (!n) toast('Entlang dieser Strecke wurden keine Ladesäulen gefunden.');
}
// Welchen bestehenden Stopp ersetzt eine neu gewählte Säule? Den, der ihr auf der Strecke am nächsten liegt.
function replacedStop(s, P) {
  let k = -1, best = 1e9;
  P.stops.forEach((x, i) => { const d = Math.abs(x.st.along - s.along); if (x.st.id !== s.id && d < best) { best = d; k = i; } });
  return k;
}
async function toggleVia(id) {
  const i = vias.findIndex(v => v.id === id);
  let added = null;
  if (i >= 0) vias.splice(i, 1);
  else {
    const s = R()?.st.find(x => x.id === id); if (!s) return;
    const P = curPlan(), k = replacedStop(s, P);
    // ersetzt die Säule einen fest gewählten Stopp, fällt dieser weg
    if (k >= 0) { const old = P.stops[k].st.id, j = vias.findIndex(v => v.id === old); if (j >= 0) vias.splice(j, 1); }
    added = { id, lat: s.lat, lon: s.lon, name: s.name, along: s.along };
    vias.push(added);
  }
  try {
    await build(A, B);
    if (!added) return toast('Fester Stopp entfernt. Die Ladestopps werden wieder automatisch gewählt.');
    const P = curPlan(), k = P.stops.findIndex(x => x.st.id === added.id);
    if (k < 0) return toast(`${added.name} passt nicht in die Planung, z. B. weil sie außer Reichweite liegt.`);
    const names = l => l.map(x => x.st.name).join(', ');
    const before = P.stops.slice(0, k).filter(x => !vias.some(v => v.id === x.st.id)), after = P.stops.slice(k + 1);
    let msg = P.stops.length === 1 ? `${added.name} ist jetzt dein Ladestopp. Laden bis ${Math.round(P.stops[k].to)} %.` : `${added.name} ist jetzt Stopp ${k + 1}.`;
    if (before.length) msg += ` Davor: ${names(before)}, damit du hinkommst.`;
    if (after.length) msg += ` Danach noch: ${names(after)}.`;
    toast(msg);
  } catch (e) { loading(); toast(e.message || 'Fehler'); }
}
function toggleFav(id) {
  if (favs[id]) delete favs[id];
  else { const s = R()?.st.find(x => x.id === id) || (selSt?.id === id ? selSt : null); if (s) favs[id] = { name: s.name, lat: s.lat, lon: s.lon, kw: s.kw, cap: s.cap, addr: s.addr, h: s.h }; }
  store.set('lp_favs', favs);
  render();
}

/* ---------- Karte zeichnen ---------- */
function drawRoutes() {
  LY.route.clearLayers();
  if (!R()) return;
  ROUTES.forEach((rt, i) => {
    if (i === RI) return;
    L.polyline(rt.coords, { color: '#8B92A3', weight: 6, opacity: .6 }).on('click', () => pickRoute(i)).addTo(LY.route);
  });
  L.polyline(R().coords, { color: '#FFFFFF', weight: 10, opacity: .9 }).addTo(LY.route);
  L.polyline(R().coords, { color: '#2D5BFF', weight: 6 }).addTo(LY.route);
  const end = (ll, t) => L.circleMarker(ll, { radius: 8, color: '#fff', weight: 3, fillColor: '#12161C', fillOpacity: 1 }).bindTooltip(esc(t)).addTo(LY.route);
  end(R().coords[0], A.name); end(R().coords[R().coords.length - 1], B.name);
}
const kwColor = s => s.kw >= 150 ? '#0A8F5A' : s.kw >= 50 && s.known ? '#65A30D' : '#9CA3AF';
/* Marker passen sich dem Zoom an: Übersicht kleine Punkte, mittel größere Punkte,
   nah beschriftete Pillen mit kW – immer mit großzügiger Tippfläche. */
const cv = L.canvas({ padding: .3, tolerance: 14 });
let lastP = null, drawnLvl = 0;
const zoomLevel = () => { const z = map.getZoom(); return z >= 11 ? 3 : z >= 9 ? 2 : 1; };
const pillIcon = (cls, text, bg) => L.divIcon({ className: '', html: `<div class="mkw"><div class="mk ${cls}" style="background:${bg}">${text}</div></div>`, iconSize: [64, 44], iconAnchor: [32, 22] });
const symIcon = (cls, sym, lvl) => L.divIcon({ className: '', html: `<div class="mkw"><div class="${cls}${lvl > 1 ? ' big' : ''}">${sym}</div></div>`, iconSize: lvl > 1 ? [44, 44] : [30, 30], iconAnchor: lvl > 1 ? [22, 22] : [15, 15] });
function drawStations(P) {
  ['st', 'hubs', 'stops', 'favs'].forEach(k => LY[k].clearLayers());
  const rt = R();
  lastP = P || (rt ? curPlan() : { stops: [] }); P = lastP;
  const lvl = drawnLvl = zoomLevel();
  const vb = lvl === 3 ? map.getBounds().pad(.5) : null;
  const visible = s => !vb || vb.contains([s.lat, s.lon]);
  const stopIds = new Set(P.stops.map(x => x.st.id));
  const hubIds = new Set(rt ? hubs(rt).map(h => h.id) : []);
  const open = s => e => { L.DomEvent.stop(e); openStation(s); };
  if (rt) for (const s of rt.st) {
    if (stopIds.has(s.id) || favs[s.id]) continue;
    const hub = hubIds.has(s.id);
    if ((!hub && s.off > 3) || !visible(s)) continue;
    if (lvl === 3) L.marker([s.lat, s.lon], { icon: pillIcon(hub ? 'hub' : '', (hub ? '★ ' : '') + Math.round(s.kw) + '<small>kW</small>', hub ? '#12161C' : kwColor(s)), keyboard: false }).on('click', open(s)).addTo(hub ? LY.hubs : LY.st);
    else if (hub) L.marker([s.lat, s.lon], { icon: symIcon('star', '★', lvl), keyboard: false }).on('click', open(s)).addTo(LY.hubs);
    else L.circleMarker([s.lat, s.lon], { renderer: cv, radius: lvl === 2 ? 8 : s.kw >= 150 ? 5 : 4, color: '#fff', weight: lvl === 2 ? 2 : 1.5, fillColor: kwColor(s), fillOpacity: .95, bubblingMouseEvents: false }).on('click', open(s)).addTo(LY.st);
  }
  for (const id in favs) {
    if (stopIds.has(id)) continue;
    const s = rt?.st.find(x => x.id === id) || { ...favs[id], id, far: true };
    if (!visible(s)) continue;
    const icon = lvl === 3 && s.kw ? pillIcon('fav', '♥ ' + Math.round(s.kw) + '<small>kW</small>', '#E0457B') : symIcon('favm', '♥', lvl);
    L.marker([s.lat, s.lon], { icon, keyboard: false, zIndexOffset: 500 }).on('click', open(s)).addTo(LY.favs);
  }
  if (view === 'station' && selSt) L.circleMarker([selSt.lat, selSt.lon], { radius: lvl === 3 ? 30 : 16, color: '#2D5BFF', weight: 3, fill: true, fillColor: '#2D5BFF', fillOpacity: .12, interactive: false }).addTo(LY.favs);
  const ps = lvl === 1 ? 32 : 40;
  P.stops.forEach((x, i) => L.marker([x.st.lat, x.st.lon], { zIndexOffset: 1000, keyboard: false, icon: L.divIcon({ className: '', html: `<div class="mkw"><div class="pin" style="width:${ps}px;height:${ps}px">${i + 1}</div></div>`, iconSize: [44, 44], iconAnchor: [22, 22] }) })
    .on('click', e => { L.DomEvent.stop(e); stopIdx = i; go('stop'); }).addTo(LY.stops));
}
map.on('moveend', () => { if (R() && view !== 'fahrt' && view !== 'drive' && (zoomLevel() !== drawnLvl || drawnLvl === 3)) drawStations(lastP); });
map.on('click', () => { if (view === 'station') go(prevView); });
function openStation(s) {
  if (view !== 'station') prevView = view === 'stop' ? 'plan' : view;
  selSt = s;
  go('station');
  const z = Math.max(map.getZoom(), 11);
  map.setView([s.lat, s.lon], z, { animate: false });
  map.panBy([0, Math.min(snapPx('mid'), $('grab').offsetHeight + $('sbody').scrollHeight) / 2 - 30], { animate: false });
}
function pads() {
  // Zielhöhe des Sheets (nicht die gerade animierte Höhe)
  const sh = $('sheet').classList.contains('hide') ? 0 : Math.min(snapPx(sheetState), $('grab').offsetHeight + $('sbody').scrollHeight);
  const top = view === 'plan' ? $('chips').getBoundingClientRect().bottom + 10 : 70;
  return { paddingTopLeft: [24, top], paddingBottomRight: [24, sh + 24 + (window.innerWidth > 700 ? 0 : 0)] };
}
function fit() {
  if (!R()) return;
  const w = window.innerWidth > 700 ? { paddingTopLeft: [500, 40], paddingBottomRight: [40, 40] } : pads();
  map.fitBounds(L.latLngBounds(ROUTES.flatMap(r => [r.coords[0], ...r.coords.filter((_, i) => i % 20 === 0)])), { ...w, maxZoom: 13 });
}
function pickRoute(i) { RI = i; ov = {}; picked.clear(); map.closePopup(); drawRoutes(); render(); }

/* ---------- Ansichten ---------- */
function go(v) {
  if (v !== 'drive' && watchId != null) { navigator.geolocation.clearWatch(watchId); watchId = null; LY.me.clearLayers(); }
  if (v !== view) sheetState = 'mid';
  view = v;
  render();
  if (v === 'stop') {
    const x = curPlan().stops[stopIdx];
    if (x) { map.setView([x.st.lat, x.st.lon], 13, { animate: false }); map.panBy([0, $('sheet').offsetHeight / 2 - 40], { animate: false }); }
  }
  if (v === 'drive') startWatch();
}
function render() {
  const full = view === 'fahrt' || view === 'drive';
  $('fahrt').classList.toggle('hide', view !== 'fahrt');
  $('drive').classList.toggle('hide', view !== 'drive');
  $('search').classList.toggle('hide', view !== 'plan');
  $('chips').classList.toggle('hide', view !== 'plan');
  $('backBtn').classList.toggle('hide', view !== 'stop' && view !== 'station');
  $('fabs').classList.toggle('hide', full || view === 'auto');
  $('fitBtn').classList.toggle('hide', !R());
  applySheet();
  const tabView = view === 'stop' ? 'plan' : view === 'station' ? prevView : view;
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('on', t.dataset.go === tabView));
  $('chipSoc').textContent = S.soc; $('chipCap').textContent = S.cap; $('chipKw').textContent = S.minKw;
  layout();
  if (view === 'fahrt') return renderFahrt();
  if (view === 'drive') return renderDrive();
  $('sbody').innerHTML = view === 'stop' ? viewStop() : view === 'station' ? viewStation() : view === 'explore' ? viewExplore() : view === 'auto' ? viewAuto() : viewPlan();
  if (!full) drawStations();
}
function layout() {
  const r = $('search').getBoundingClientRect();
  $('chips').style.top = (r.bottom + 8) + 'px';
  const at = view === 'plan' ? $('chips').getBoundingClientRect().bottom + 2 + 'px' : 'calc(var(--sat) + 8px)';
  document.documentElement.style.setProperty('--attr', at);
}

function viewPlan() {
  if (!R()) {
    return `<div class="sh"><h2>Wohin geht's?</h2></div>
      <p class="small">Start und Ziel oben eingeben. Ich suche Routen, Ladestopps für deinen Born und große Ladeparks in der Nähe.</p>
      <div class="row"><button class="btn pri" data-act="run">Route planen</button></div>
      ${recent.length ? '<h3>Zuletzt geplant</h3><div class="places">' + recent.map((r, i) => `<button class="place" data-recent="${i}"><span class="t"><b>${esc(r.from)} → ${esc(r.to)}</b></span><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#5B6270" stroke-width="2" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg></button>`).join('') + '</div>' : ''}`;
  }
  const plans = ROUTES.map((rt, i) => planBest(rt, i === RI ? ov : {}));
  const ok = plans.map((p, i) => p.warn ? 1e9 : p.total);
  const best = ok.indexOf(Math.min(...ok)), shortest = ROUTES.reduce((a, r, i) => r.km < ROUTES[a].km ? i : a, 0);
  const maxT = Math.max(...plans.map(p => p.total));
  const P = plans[RI];
  const cards = ROUTES.map((rt, i) => {
    const p = plans[i];
    const tag = p.warn ? 'Laden unklar' : i === best ? 'Schnellste' : i === shortest ? 'Kürzeste' : p.stops.length < plans[best].stops.length ? 'Weniger Stopps' : 'Alternative';
    const dw = rt.min / maxT * 100, cw = (p.chargeT + p.detT) / maxT * 100;
    return `<button class="rc${i === RI ? ' on' : ''}" data-route="${i}">
      <div class="top"><b>Route ${'ABC'[i]}</b><span class="tag">${tag}</span></div>
      <div class="big">${fmtMin(p.total)}</div>
      <div class="small">${esc(rt.via || 'Route')} · ${Math.round(rt.km)} km</div>
      <div class="bar"><i class="d" style="width:${dw}%"></i><i class="c" style="width:${cw}%"></i></div>
      <div class="foot"><span>Fahrt ${fmtMin(rt.min)}</span><span>${p.stops.length} Stopp${p.stops.length === 1 ? '' : 's'} · ${fmtMin(p.chargeT)}</span></div></button>`;
  }).join('');
  return `<div class="sh"><h2>${ROUTES.length > 1 ? ROUTES.length + ' Routen' : 'Deine Route'}</h2><span class="small">${esc(A.name)} → ${esc(B.name)}</span></div>
    ${ROUTES.length > 1 ? `<div class="rcards">${cards}</div>` : `<div class="rcards">${cards}</div>`}
    ${P.warn ? `<div class="warn">${esc(P.warn)}</div>` : ''}
    <div class="stoplist">${P.stops.map((x, i) => `<button class="sl" data-stop="${i}"><span class="num">${i + 1}</span><span class="t"><b>${esc(x.st.name)}</b><span class="small">km ${Math.round(x.st.along)} · ${Math.round(x.arrive)} % → ${Math.round(x.to)} % · ${fmtMin(x.min)}</span></span><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#5B6270" stroke-width="2" aria-hidden="true"><path d="M9 5l7 7-7 7"/></svg></button>`).join('')}</div>
    ${!P.warn ? `<p class="small" style="margin:10px 0 0">Ankunft am Ziel mit ca. <b>${Math.round(P.destSoc)} %</b>${Object.keys(ov).length || vias.length ? ' · <button class="small" data-act="reset" style="text-decoration:underline">Automatisch wählen</button>' : ''}</p>` : ''}
    <div class="row"><button class="btn pri" data-go="fahrt">Fahrt ansehen</button><button class="btn sec" data-go="drive">Losfahren</button></div>`;
}

function viewStop() {
  const P = curPlan(), x = P.stops[stopIdx];
  if (!x) { setTimeout(() => go('plan')); return ''; }
  const s = x.st;
  const base = {}; P.stops.forEach((y, k) => { if (k < stopIdx) base[k] = y.st.id; });
  const opts = [s, ...x.alts].map(a => {
    const p = a === s ? P : planBest(R(), { ...base, [stopIdx]: a.id });
    const dk = Math.round(a.along - s.along);
    return { a, d: p.total - P.total, note: a === s ? 'gewählt' : dk === 0 ? 'gleiche Stelle' : dk > 0 ? dk + ' km später' : -dk + ' km früher', stops: p.stops.length, warn: p.warn };
  });
  const fill = Math.max(0, x.to - x.arrive);
  return `<div class="small">Stopp ${stopIdx + 1} von ${P.stops.length} · km ${Math.round(s.along)}</div>
    <div class="sh" style="align-items:flex-start;margin-top:2px"><h2 style="font-size:22px">${esc(s.name)}</h2>
      <button class="heart${favs[s.id] ? ' on' : ''}" data-fav="${esc(s.id)}" aria-label="${favs[s.id] ? 'Favorit entfernen' : 'Als Favorit merken'}"><svg width="20" height="20" viewBox="0 0 24 24" fill="${favs[s.id] ? '#E0457B' : 'none'}" stroke="#E0457B" stroke-width="2" aria-hidden="true"><path d="M12 21s-7.5-4.6-9.3-9.2C1.5 8.6 3.6 5 7 5c2 0 3.4 1.1 5 3 1.6-1.9 3-3 5-3 3.4 0 5.5 3.6 4.3 6.8C19.5 16.4 12 21 12 21z"/></svg></button></div>
    <div class="pills"><span class="pill dark">${s.known ? Math.round(s.kw) + ' kW' : 'kW unbekannt'}</span>${s.cap ? `<span class="pill">${s.cap} Ladepunkte</span>` : ''}<span class="pill">${s.off > .5 ? s.off.toFixed(1) + ' km abseits' : 'an der Route'}</span>${s.h === 1 ? '<span class="pill">24/7</span>' : ''}</div>
    ${s.addr ? `<p class="small" style="margin:8px 0 0">${esc(s.addr)}${typeof s.h === 'string' ? ' · ' + esc(s.h) : ''}</p>` : ''}
    <div class="cbox"><div class="cbar"><i style="left:0;width:${Math.max(0, x.arrive)}%;background:#12161C"></i><i style="left:${Math.max(0, x.arrive)}%;width:${fill}%;background:#FFB000"></i></div><div class="nw" style="font-weight:600;font-size:14px">${Math.round(x.arrive)} → ${Math.round(x.to)} % · ${fmtMin(x.min)}</div></div>
    <div class="links"><a class="btn sm out" href="https://maps.apple.com/?daddr=${s.lat},${s.lon}&dirflg=d" target="_blank" rel="noopener">Apple Karten</a><a class="btn sm out" href="https://www.google.com/maps/dir/?api=1&destination=${s.lat},${s.lon}&travelmode=driving" target="_blank" rel="noopener">Google Maps</a></div>
    ${vias.some(v => v.id === s.id) ? `<p class="small" style="margin:12px 0 0">Von dir fest eingeplant. <button class="small" data-via="${esc(s.id)}" style="text-decoration:underline">Wieder automatisch wählen</button></p>` : ''}
    <h3>${x.alts.length ? 'Alternativen' : 'Keine Alternativen in Reichweite'}</h3>
    <div class="alts">${opts.map(o => `<button class="alt${o.a === s ? ' on' : ''}" data-pick="${esc(o.a.id)}">
      <span class="t"><b>${esc(o.a.name)}</b><span class="small">${o.a.known ? Math.round(o.a.kw) + ' kW' : 'kW ?'}${o.a.cap ? ' · ' + o.a.cap + ' Ladepunkte' : ''}${o.a.off > .5 ? ' · ' + Math.round(o.a.detour) + ' min Umweg' : ''}${o.stops !== P.stops.length ? ' · ' + o.stops + ' Stopps' : ''}</span></span>
      <span class="r"><b>${o.a === s ? 'gewählt' : o.warn ? '–' : fmtDelta(o.d)}</b><span class="small" style="display:block">${o.a === s ? fmtMin(P.total) + ' gesamt' : o.note}</span></span></button>`).join('')}</div>`;
}

function viewStation() {
  const s = selSt; if (!s) { setTimeout(() => go(prevView)); return ''; }
  const rt = R(), P = lastP || { stops: [] };
  const si = P.stops.findIndex(x => x.st.id === s.id);
  const onRoute = rt && s.along != null && !s.far;
  const planned = vias.some(v => v.id === s.id);
  const rk = si < 0 && onRoute ? replacedStop(s, P) : -1;
  const arr = onRoute && si < 0 ? socAt({ stops: P.stops.filter((_, i) => i !== rk) }, s.along) - pct(s.off) : null;
  const repl = arr == null ? '' : `<p class="small" style="margin:10px 0 0">${arr >= S.minArr ? `Ankunft dort mit ca. <b>${Math.round(arr)} %</b>` : `Ohne Zwischenstopp nicht erreichbar (Ankunft wäre ca. ${Math.round(arr)} %)`}${rk >= 0 ? ` · ersetzt ${esc(P.stops[rk].st.name)}` : ''}</p>`;
  const where = si >= 0 ? `Ladestopp ${si + 1} deiner Route · km ${Math.round(s.along)}`
    : onRoute ? (s.off > .5 ? `${s.off.toFixed(1)} km neben der Route · +${Math.round(s.detour)} min Umweg` : `Direkt an der Route · km ${Math.round(s.along)}`) : favs[s.id] ? 'Favorit' : '';
  return `<div class="small">${esc(where)}</div>
    <div class="sh" style="align-items:flex-start;margin-top:2px"><h2 style="font-size:22px">${esc(s.name)}</h2>
      <button class="heart${favs[s.id] ? ' on' : ''}" data-fav="${esc(s.id)}" aria-label="${favs[s.id] ? 'Favorit entfernen' : 'Als Favorit merken'}"><svg width="22" height="22" viewBox="0 0 24 24" fill="${favs[s.id] ? '#E0457B' : 'none'}" stroke="#E0457B" stroke-width="2" aria-hidden="true"><path d="M12 21s-7.5-4.6-9.3-9.2C1.5 8.6 3.6 5 7 5c2 0 3.4 1.1 5 3 1.6-1.9 3-3 5-3 3.4 0 5.5 3.6 4.3 6.8C19.5 16.4 12 21 12 21z"/></svg></button></div>
    <div class="pills">${s.kw ? `<span class="pill dark">${Math.round(s.kw)} kW</span>` : ''}${s.cap ? `<span class="pill">${s.cap} Ladepunkte</span>` : ''}${s.h === 1 ? '<span class="pill">24/7</span>' : ''}</div>
    ${s.addr || typeof s.h === 'string' ? `<p class="small" style="margin:10px 0 0">${esc(s.addr || '')}${typeof s.h === 'string' ? (s.addr ? ' · ' : '') + esc(s.h) : ''}</p>` : ''}
    ${s.tesla ? '<p class="small" style="margin:6px 0 0">Tesla Supercharger: in der Tesla-App prüfen, ob er für andere Marken freigegeben ist.</p>' : ''}
    ${repl}
    <div class="row">${si >= 0 ? `<button class="btn pri" data-stop="${si}">Ladestopp ansehen</button>${planned ? `<button class="btn sec" data-via="${esc(s.id)}">Entfernen</button>` : ''}`
      : onRoute && s.off <= 25 ? `<button class="btn ${planned ? 'sec' : 'pri'}" data-via="${esc(s.id)}">${planned ? 'Nicht mehr einplanen' : rk >= 0 ? `Statt Stopp ${rk + 1} hier laden` : 'Hier laden'}</button>` : ''}</div>
    <div class="links"><a class="btn sm out" href="https://maps.apple.com/?daddr=${s.lat},${s.lon}&dirflg=d" target="_blank" rel="noopener">Apple Karten</a><a class="btn sm out" href="https://www.google.com/maps/dir/?api=1&destination=${s.lat},${s.lon}&travelmode=driving" target="_blank" rel="noopener">Google Maps</a></div>`;
}

function viewExplore() {
  const rt = R();
  const favList = Object.entries(favs);
  let list = '';
  if (exTab === 'top') {
    if (!rt) list = '<p class="empty">Plane zuerst eine Route. Dann zeige ich dir große Ladeparks bis 20 km neben der Strecke.</p>';
    else {
      const h = hubs(rt);
      list = h.length ? h.map(s => placeRow(s, String(Math.min(s.cap, 99)), false)).join('') : '<p class="empty">Keine großen Ladeparks (6+ Ladepunkte, 100+ kW) in der Nähe dieser Route gefunden.</p>';
    }
  } else {
    list = favList.length ? favList.map(([id, f]) => { const s = rt?.st.find(x => x.id === id); return placeRow(s || { ...f, id }, '♥', true, !s); }).join('')
      : '<p class="empty">Noch keine Favoriten. Tippe bei einer Ladesäule auf das Herz, dann erscheint sie hier und immer auf der Karte.</p>';
  }
  return `<div class="sh"><h2>Entdecken</h2></div>
    <p class="small" style="margin:4px 0 0">Große Ladeparks bis 20 km neben deiner Route</p>
    <div class="seg" role="tablist"><button role="tab" class="${exTab === 'top' ? 'on' : ''}" data-ex="top">Top-Ladeorte</button><button role="tab" class="${exTab === 'fav' ? 'on' : ''}" data-ex="fav">Favoriten · ${favList.length}</button></div>
    <div class="places">${list}</div>`;
}
function placeRow(s, big, fav, far) {
  const planned = vias.some(v => v.id === s.id);
  const meta = far ? 'Nicht in der Nähe dieser Route' : `${s.cap ? s.cap + ' Ladepunkte · ' : ''}${s.known ? Math.round(s.kw) + ' kW · ' : ''}${s.off < 1 ? 'an der Route' : '+' + Math.round(s.detour) + ' min Umweg'}`;
  return `<div class="place"><span class="badge${fav ? ' fav' : ''}">${esc(big)}</span>
    <button class="t" data-st="${esc(s.id)}"><b>${esc(s.name)}</b><span class="small">${esc(meta)}</span></button>
    ${!far && R() && s.off <= 25 ? `<button class="btn sm ${planned ? 'pri' : 'out'}" data-via="${esc(s.id)}">${planned ? 'Eingeplant' : 'Einplanen'}</button>` : fav ? `<button class="btn sm out" data-fav="${esc(s.id)}" aria-label="Favorit entfernen">♥</button>` : ''}</div>`;
}

function viewAuto() {
  const f = k => `<div><label for="s_${k}">${LABELS[k]}</label><input id="s_${k}" data-set="${k}" type="number" inputmode="decimal" step="${k === 'cons' ? 0.5 : 1}" value="${S[k]}"></div>`;
  return `<div class="sh"><h2>Mein Born</h2><span class="small">CUPRA Born 58 kWh</span></div>
    <div class="form">${['soc', 'cons', 'cap', 'maxkw'].map(f).join('')}</div>
    <h3>Ladestrategie</h3>
    <div class="form" style="margin-top:0">${['minArr', 'target', 'minDest', 'minKw'].map(f).join('')}</div>
    <div class="row"><button class="btn sec" data-act="defaults">Standardwerte</button>${R() ? '<button class="btn pri" data-go="plan">Zur Route</button>' : ''}</div>
    <p class="note">Verbrauch: auf der Autobahn bei 130 km/h eher 19–21, im Winter mehr. Die Ladezeiten sind Schätzungen mit einer typischen Ladekurve für 120 kW.<br>
    Ladesäulen: Ladesäulenregister der Bundesnetzagentur (CC BY 4.0)${DB?.built ? ', Stand ' + DB.built.split('-').reverse().join('.') : ''}, wöchentlich aktualisiert; im Ausland OpenStreetMap. Keine Live-Belegung. Routen: OSRM, Orte: OpenStreetMap, Karte: Esri. Version 1.1</p>
    ${LOCK ? '<div class="row"><button class="btn sec" data-act="lock">App sperren</button></div>' : ''}`;
}

/* ---------- Fahrt (Akku-Band) ---------- */
function timeline(P, rt) {
  const pts = [[0, S.soc]]; let t = 0, pos = 0;
  const rows = [{ k: 'start', title: A.name, sub: `Abfahrt mit ${Math.round(S.soc)} %`, time: clock(0) }];
  P.stops.forEach((x, i) => {
    const drive = (x.st.along - pos) / rt.km * rt.min + x.st.detour / 2;
    rows.push({ k: 'leg', title: 'Fahrt', sub: `${Math.round(x.st.along - pos)} km · ${fmtMin(drive)}` });
    t += drive; pts.push([t, x.arrive]);
    rows.push({ k: 'stop', i, title: x.st.name, sub: `km ${Math.round(x.st.along)} · ${x.st.known ? Math.round(x.st.kw) + ' kW' : 'kW ?'}${x.st.cap ? ' · ' + x.st.cap + ' Ladepunkte' : ''} · an ${Math.round(x.arrive)} % → ${Math.round(x.to)} %`, time: fmtMin(x.min), at: clock(t) });
    t += x.min; pts.push([t, x.to]);
    t += x.st.detour / 2; pos = x.st.along;
  });
  const last = (rt.km - pos) / rt.km * rt.min;
  rows.push({ k: 'leg', title: 'Fahrt', sub: `${Math.round(rt.km - pos)} km · ${fmtMin(last)}` });
  t += last; pts.push([t, P.destSoc]);
  rows.push({ k: 'end', title: B.name, sub: `Ankunft mit ca. ${Math.round(P.destSoc)} %`, time: clock(t) });
  return { pts, rows, T: t };
}
function renderFahrt() {
  const rt = R(), P = curPlan(), { pts, rows, T } = timeline(P, rt);
  const X = t => (t / T * 350).toFixed(1), Y = s => (108 - Math.max(0, Math.min(100, s)) * .98).toFixed(1);
  let seg = '';
  for (let i = 1; i < pts.length; i++) {
    const charging = pts[i][1] > pts[i - 1][1];
    seg += `<path d="M${X(pts[i - 1][0])} ${Y(pts[i - 1][1])} L${X(pts[i][0])} ${Y(pts[i][1])}" stroke="${charging ? '#FFB000' : '#2D5BFF'}" stroke-width="${charging ? 5 : 3}" fill="none" stroke-linecap="round" vector-effect="non-scaling-stroke"/>`;
  }
  const area = `M0 108 ${pts.map(p => `L${X(p[0])} ${Y(p[1])}`).join(' ')} L350 108 Z`;
  $('fahrt').innerHTML = `<div class="shead"><button class="ib" data-go="plan" aria-label="Zurück"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#12161C" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg></button>
      <div><div class="small">Route ${'ABC'[RI]}${rt.via ? ' · ' + esc(rt.via) : ''} · ${Math.round(rt.km)} km</div><h1 style="margin:2px 0 0;font-size:22px;line-height:1.15">${esc(A.name)} → ${esc(B.name)}</h1></div></div>
    <div class="stats"><div style="background:#F4F6FF"><b>${fmtMin(P.total)}</b><span>gesamt</span></div><div style="background:#FFF6E0"><b>${fmtMin(P.chargeT)}</b><span>laden</span></div><div><b>${Math.round(P.destSoc)} %</b><span>am Ziel</span></div></div>
    ${P.warn ? `<div class="warn">${esc(P.warn)}</div>` : ''}
    <div class="chart"><div class="lbl"><span>Akkustand unterwegs</span><span>100 %</span></div>
      <svg viewBox="0 0 350 112" preserveAspectRatio="none" role="img" aria-label="Akkustand von ${Math.round(S.soc)} bis ${Math.round(P.destSoc)} Prozent">
        <line x1="0" y1="108" x2="350" y2="108" stroke="#E4E7EC" vector-effect="non-scaling-stroke"/>
        <line x1="0" y1="${Y(S.minArr)}" x2="350" y2="${Y(S.minArr)}" stroke="#E4E7EC" stroke-dasharray="3 4" vector-effect="non-scaling-stroke"/>
        <path d="${area}" fill="#2D5BFF" opacity=".08"/>${seg}</svg>
      <div class="lbl"><span>Start ${Math.round(S.soc)} %</span><span>Reserve ${S.minArr} %</span><span>Ziel ${Math.round(P.destSoc)} %</span></div></div>
    <div class="tl">${rows.map(r => r.k === 'stop'
      ? `<button class="ti stop" data-stop="${r.i}"><span class="dot stop"><i>${r.i + 1}</i></span><span class="box"><span class="hd"><b>${esc(r.title)}</b><b class="nw">${r.time}</b></span><span class="small" style="display:block;margin-top:2px">${esc(r.sub)} · an ${r.at}</span></span></button>`
      : `<div class="ti"><span class="dot ${r.k === 'leg' ? 'leg' : ''}"><i></i></span><span class="box"><span class="hd"><b>${esc(r.title)}</b>${r.time ? `<b class="nw">${r.time}</b>` : ''}</span><span class="small" style="display:block;margin-top:2px">${esc(r.sub)}</span></span></div>`).join('')}</div>
    <div class="foot2"><button class="btn pri" data-go="drive">Losfahren</button>${P.stops.length ? '<button class="btn sec" data-stop="0">Stopp ändern</button>' : ''}</div>`;
  $('fahrt').scrollTop = 0;
}

/* ---------- Unterwegs ---------- */
function startWatch() {
  if (!navigator.geolocation || watchId != null) return;
  watchId = navigator.geolocation.watchPosition(p => {
    const rt = R(); if (!rt) return;
    const me = proj({ lat: p.coords.latitude, lon: p.coords.longitude }, rt);
    drivePos = me.off < 3 ? me.along : null;
    LY.me.clearLayers();
    L.marker([p.coords.latitude, p.coords.longitude], { icon: L.divIcon({ className: '', html: '<div class="me"></div>', iconSize: [18, 18] }) }).addTo(LY.me);
    if (view === 'drive') renderDrive();
  }, () => {}, { enableHighAccuracy: true, maximumAge: 15000 });
}
function socAt(P, pos) {
  let p0 = 0, s0 = S.soc;
  for (const x of P.stops) { if (pos <= x.st.along) break; p0 = x.st.along; s0 = x.to; }
  return Math.max(0, s0 - pct(pos - p0));
}
function renderDrive() {
  const rt = R(), P = curPlan();
  const pos = drivePos ?? 0, soc = socAt(P, pos);
  const next = P.stops.find(x => x.st.along > pos + .3);
  const tgt = next ? next.st : { name: B.name, lat: rt.coords[rt.coords.length - 1][0], lon: rt.coords[rt.coords.length - 1][1], along: rt.km };
  const dist = Math.max(0, tgt.along - pos), mins = dist / rt.km * rt.min;
  const arr = next ? next.arrive : P.destSoc;
  const C = 628.3, arc = soc / 100 * C, mark = Math.max(0, arr) / 100 * C;
  const range = Math.max(0, soc - 0) / pct(1);
  const after = next ? P.stops[P.stops.indexOf(next) + 1] : null;
  $('drive').innerHTML = `<div class="shead" style="justify-content:space-between"><button class="btn sm sec" data-go="fahrt">Übersicht</button><span class="small">Ankunft ${esc(B.name)} ${clock(P.total * (1 - pos / rt.km))}</span></div>
    <div class="ring"><svg width="236" height="236" viewBox="0 0 236 236" role="img" aria-label="Akku etwa ${Math.round(soc)} Prozent">
      <circle cx="118" cy="118" r="100" stroke="#1F2530" stroke-width="18" fill="none"/>
      <circle cx="118" cy="118" r="100" stroke="#2D5BFF" stroke-width="18" fill="none" stroke-linecap="round" stroke-dasharray="${arc.toFixed(1)} ${C}" transform="rotate(-90 118 118)"/>
      <circle cx="118" cy="118" r="100" stroke="#FFB000" stroke-width="18" fill="none" stroke-dasharray="4 ${C}" stroke-dashoffset="${(-mark).toFixed(1)}" transform="rotate(-90 118 118)"/></svg>
      <div class="in"><div class="pct">${Math.round(soc)}<small>%</small></div><div class="small" style="margin-top:6px">≈ ${Math.round(range)} km Reichweite</div></div></div>
    <p class="small" style="text-align:center;margin:8px 0 0">${drivePos == null ? 'Geschätzt ab Start · GPS wartet auf Position' : 'Geschätzt aus deiner Position'} · gelb: Ankunft ${Math.round(arr)} %</p>
    <div class="dcard"><div class="sh"><span class="lab">${next ? 'Nächster Ladestopp' : 'Ziel'}</span><span class="small">km ${Math.round(tgt.along)}</span></div>
      <h1>${esc(tgt.name)}</h1>
      <div class="dstats"><div><b>${fmtMin(mins)}</b><span>bis dahin</span></div><div><b>${Math.round(dist)} km</b><span>Strecke</span></div><div><b>${next ? Math.round(next.st.kw) + ' kW' : Math.round(arr) + ' %'}</b><span>${next ? (next.st.cap ? next.st.cap + ' Ladepunkte' : 'Leistung') : 'Akku am Ziel'}</span></div></div>
      <div class="row" style="margin-top:18px"><a class="btn pri" href="https://maps.apple.com/?daddr=${tgt.lat},${tgt.lon}&dirflg=d" target="_blank" rel="noopener">Apple Karten</a><a class="btn sec" href="https://www.google.com/maps/dir/?api=1&destination=${tgt.lat},${tgt.lon}&travelmode=driving" target="_blank" rel="noopener">Google</a></div></div>
    ${next ? `<div class="hint"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#8FA8FF" stroke-width="2" aria-hidden="true" style="flex:none"><circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16v.5" stroke-linecap="round"/></svg><span>Dort ca. ${fmtMin(next.min)} laden bis ${Math.round(next.to)} %${after ? `, danach weiter bis <b>${esc(after.st.name)}</b>` : ', dann reicht es bis ans Ziel'}.${next.alts.length ? ' <button data-stop="' + P.stops.indexOf(next) + '" style="color:#8FA8FF;text-decoration:underline">Alternativen</button>' : ''}</span></div>` : ''}
    <p class="small" style="margin-top:auto;padding-top:16px">Akkustand ist eine Schätzung aus dem geplanten Verbrauch, nicht aus dem Auto.</p>`;
}

/* ---------- Klicks ---------- */
document.addEventListener('click', e => {
  const t = e.target.closest('[data-go],[data-act],[data-route],[data-stop],[data-pick],[data-fav],[data-via],[data-ex],[data-st],[data-recent]');
  if (!t) return;
  if (justDragged && $('sheet').contains(t)) return;
  const d = t.dataset;
  if (d.go) {
    if ((d.go === 'fahrt' || d.go === 'drive') && !R()) return toast('Plane zuerst eine Route.');
    return go(d.go);
  }
  if (d.route != null) return pickRoute(+d.route);
  if (d.stop != null) { stopIdx = +d.stop; return go('stop'); }
  if (d.pick) {
    if (d.pick === curPlan().stops[stopIdx]?.st.id) return;
    const cur = curPlan(); ov = {}; cur.stops.forEach((y, k) => { if (k < stopIdx) ov[k] = y.st.id; }); ov[stopIdx] = d.pick; picked.add(d.pick);
    return go('stop');
  }
  if (d.fav) { map.closePopup(); return toggleFav(d.fav); }
  if (d.via) { map.closePopup(); return toggleVia(d.via); }
  if (d.ex) { exTab = d.ex; return render(); }
  if (d.st) { const s = R()?.st.find(x => x.id === d.st) || (favs[d.st] && { ...favs[d.st], id: d.st, far: true }); if (s) openStation(s); return; }
  if (d.recent != null) {
    const r = recent[+d.recent]; if (!r) return;
    $('from').value = r.from; $('from').dataset.lat = r.a.lat; $('from').dataset.lon = r.a.lon;
    $('to').value = r.to; $('to').dataset.lat = r.b.lat; $('to').dataset.lon = r.b.lon;
    return run();
  }
  if (d.act === 'run') return run();
  if (d.act === 'reset') { ov = {}; picked.clear(); if (vias.length) { vias = []; build(A, B).catch(err => { loading(); toast(err.message); }); } else render(); return; }
  if (d.act === 'defaults') { S = { ...DEF }; store.set('lp_settings', S); return render(); }
});
document.addEventListener('change', e => {
  const k = e.target.dataset?.set; if (!k) return;
  const v = parseFloat(String(e.target.value).replace(',', '.'));
  if (!isFinite(v) || v <= 0) { e.target.value = S[k]; return toast('Bitte eine gültige Zahl eingeben.'); }
  S[k] = v; store.set('lp_settings', S);
  ov = {}; picked.clear(); $('chipSoc').textContent = S.soc; $('chipCap').textContent = S.cap; $('chipKw').textContent = S.minKw;
  if (R()) drawStations();
});
$('backBtn').onclick = () => go(view === 'station' ? prevView : 'plan');

/* ---------- Bottom Sheet ziehen ----------
   Drei Stufen: eingeklappt, halb, groß. Ziehen am Griff oder an der Überschrift geht immer;
   im Inhalt, wenn er ganz oben steht (nach unten) oder das Sheet noch wachsen kann (nach oben). */
const ORDER = ['min', 'mid', 'max'];
function snapPx(st) {
  const vh = window.innerHeight, nav = $('tabs').offsetHeight;
  const maxAvail = vh - nav - (view === 'plan' ? 110 : 80);
  if (st === 'min') return 70;
  if (st === 'max') return maxAvail;
  return Math.min(vh * (view === 'plan' ? .52 : view === 'auto' ? .78 : .64), maxAvail);
}
function applySheet(anim = true) {
  const s = $('sheet');
  s.style.transition = anim ? '' : 'none';
  s.style.maxHeight = snapPx(sheetState) + 'px';
  s.classList.toggle('min', sheetState === 'min');
  const target = Math.min(snapPx(sheetState), $('grab').offsetHeight + $('sbody').scrollHeight);
  $('fabs').style.transition = anim ? '' : 'none';
  document.documentElement.style.setProperty('--sh', target + 'px');
}
const refit = () => { if (R() && view === 'plan') fit(); };
$('grab').onclick = () => { if (justDragged) return; sheetState = sheetState === 'min' ? 'mid' : 'min'; applySheet(); refit(); };
{
  const sh = $('sheet');
  let y0 = 0, x0 = 0, h0 = 0, mode = null, lastY = 0, lastT = 0, vel = 0;
  sh.addEventListener('touchstart', e => {
    if (e.touches.length !== 1) { mode = 'scroll'; return; }
    const t = e.touches[0];
    y0 = lastY = t.clientY; x0 = t.clientX; lastT = e.timeStamp; vel = 0; mode = null;
    h0 = sh.getBoundingClientRect().height;
  }, { passive: true });
  sh.addEventListener('touchmove', e => {
    if (mode === 'scroll') return;
    const t = e.touches[0], dy = t.clientY - y0, dx = t.clientX - x0;
    if (!mode) {
      if (Math.abs(dy) < 3 && Math.abs(dx) < 3) return;
      if (Math.abs(dx) > Math.abs(dy)) { mode = 'scroll'; return; }
      const onHead = e.target.closest('.grab,.sh');
      const atTop = $('sbody').scrollTop <= 0;
      const canGrow = h0 < snapPx('max') - 4 && $('sbody').scrollHeight > $('sbody').clientHeight + 2;
      mode = onHead || (dy > 0 && atTop) || (dy < 0 && (canGrow || sheetState === 'min')) ? 'drag' : 'scroll';
      if (mode === 'scroll') return;
      sh.style.transition = 'none';
    }
    if (e.cancelable) e.preventDefault();
    const hh = Math.max(60, Math.min(snapPx('max'), h0 - dy));
    sh.style.maxHeight = hh + 'px';
    $('fabs').style.transition = 'none';
    document.documentElement.style.setProperty('--sh', Math.min(hh, $('grab').offsetHeight + $('sbody').scrollHeight) + 'px');
    const dt = Math.max(1, e.timeStamp - lastT);
    vel = .7 * vel + .3 * ((t.clientY - lastY) / dt); lastY = t.clientY; lastT = e.timeStamp;
  }, { passive: false });
  const end = () => {
    if (mode !== 'drag') { mode = null; return; }
    mode = null;
    justDragged = true; setTimeout(() => { justDragged = false; }, 80);
    const h = sh.getBoundingClientRect().height, pts = ORDER.map(snapPx);
    let i;
    if (vel > .4) { i = 0; pts.forEach((p, k) => { if (p < h - 10) i = k; }); }
    else if (vel < -.4) { i = 2; for (let k = 2; k >= 0; k--) if (pts[k] > h + 10) i = k; }
    else i = pts.reduce((b, p, k) => Math.abs(p - h) < Math.abs(pts[b] - h) ? k : b, 0);
    const changed = sheetState !== ORDER[i];
    sheetState = ORDER[i];
    applySheet();
    if (changed) refit();
  };
  sh.addEventListener('touchend', end);
  sh.addEventListener('touchcancel', end);
}
window.addEventListener('resize', () => applySheet(false));
window.addEventListener('resize', layout);

/* ---------- Kartenknöpfe ---------- */
$('fitBtn').onclick = () => { if (view === 'station' || view === 'stop') go('plan'); fit(); };
$('meBtn').onclick = () => {
  if (!navigator.geolocation) return toast('Standort ist auf diesem Gerät nicht verfügbar.');
  navigator.geolocation.getCurrentPosition(p => {
    const ll = [p.coords.latitude, p.coords.longitude];
    LY.me.clearLayers();
    L.marker(ll, { icon: L.divIcon({ className: '', html: '<div class="me"></div>', iconSize: [18, 18] }), keyboard: false }).addTo(LY.me);
    map.setView(ll, Math.max(map.getZoom(), 12));
  }, () => toast('Standort nicht freigegeben. Erlaube den Zugriff in den Einstellungen von Safari.'), { enableHighAccuracy: true, timeout: 15000 });
};
for (const id of ['from', 'to']) $(id).addEventListener('focus', () => { if (sheetState !== 'min') { sheetState = 'min'; applySheet(); } });

/* ---------- App-Sperre ----------
   Einfache Sperre gegen neugierige Besucher. Gespeichert ist nur ein PBKDF2-Hash des Passworts.
   Kein echter Schutz der Daten: der Code der App ist öffentlich. */
const LOCK = null; // { salt: '…', iter: 150000, hash: '…' }
async function pwHash(pw, salt, iter) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pw), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: new TextEncoder().encode(salt), iterations: iter }, key, 256);
  return [...new Uint8Array(bits)].map(b => b.toString(16).padStart(2, '0')).join('');
}
function showLock() {
  $('lock').classList.remove('hide');
  setTimeout(() => $('lockPw').focus(), 50);
}
$('lockForm').addEventListener('submit', async e => {
  e.preventDefault();
  const pw = $('lockPw').value;
  $('lockBtn').disabled = true;
  try {
    if (await pwHash(pw, LOCK.salt, LOCK.iter) === LOCK.hash) {
      store.set('lp_unlock', LOCK.hash); $('lock').classList.add('hide'); $('lockPw').value = ''; $('lockErr').textContent = '';
    } else { $('lockErr').textContent = 'Passwort stimmt nicht.'; $('lockPw').select(); }
  } catch (err) { $('lockErr').textContent = 'Entsperren hier nicht möglich (nur über https).'; }
  $('lockBtn').disabled = false;
});
document.addEventListener('click', e => { if (e.target.closest('[data-act="lock"]')) { store.del('lp_unlock'); showLock(); } });
if (LOCK && store.get('lp_unlock', '') !== LOCK.hash) showLock();

// alte Zwischenspeicher aus Version 1.0 aufräumen
try { Object.keys(localStorage).filter(k => k.startsWith('lp_st_')).forEach(k => localStorage.removeItem(k)); } catch (e) {}

render();
}
