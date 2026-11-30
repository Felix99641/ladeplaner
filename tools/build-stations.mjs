// Baut data/stations.json aus dem Ladesäulenregister der Bundesnetzagentur (CC BY 4.0).
// Eingabe: ladesaeulen.json.gz (aufbereitet von github.com/ratopi/ladesaeule).
// Aufruf: node tools/build-stations.mjs <pfad/zu/ladesaeulen.json.gz> data/stations.json
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { dirname } from 'node:path';

const [, , inFile = 'ladesaeulen.json.gz', outFile = 'data/stations.json'] = process.argv;
const raw = JSON.parse(gunzipSync(readFileSync(inFile)).toString('utf8'));

const NAMES = [
  [/^EnBW/i, 'EnBW'], [/^Tesla/i, 'Tesla Supercharger'], [/^IONITY/i, 'IONITY'], [/^BP Europa/i, 'Aral pulse'],
  [/^Shell/i, 'Shell Recharge'], [/^EWE Go/i, 'EWE Go'], [/^Allego/i, 'Allego'], [/^Pfalzwerke/i, 'Pfalzwerke'],
  [/^Lidl/i, 'Lidl'], [/^Kaufland/i, 'Kaufland'], [/^ALDI S/i, 'ALDI SÜD'], [/^ALDI/i, 'ALDI Nord'], [/^E\.ON/i, 'E.ON'],
  [/^Vattenfall/i, 'Vattenfall'], [/^Mer Germany/i, 'Mer'], [/^Fastned/i, 'Fastned'], [/^Total/i, 'TotalEnergies'],
  [/^EnergieDienst/i, 'EnergieDienst'], [/^Electra/i, 'Electra'], [/^Pfalzwerke/i, 'Pfalzwerke'], [/^Mercedes-Benz/i, 'Mercedes-Benz'],
  [/^(Autobahn Tank|Tank & Rast)/i, 'Tank & Rast'], [/^McDonald/i, "McDonald's"], [/^Porsche/i, 'Porsche'], [/^Elli/i, 'Elli']
];
function opName(o) {
  o = String(o || '').trim();
  for (const [re, n] of NAMES) if (re.test(o)) return n;
  return o.replace(/\s*(GmbH\s*&\s*Co\.?\s*KG|GmbH|mbH|AG\s*&\s*Co\.?\s*KG|AG|SE\s*&\s*Co\.?\s*KG|SE|KGaA|KG|e\.\s?K\.|oHG|e\.V\.|Co\.KG|und Co\.KG)\b\.?/gi, '')
    .replace(/\s{2,}/g, ' ').replace(/[,\s&-]+$/, '').trim() || 'Ladestation';
}
const num = v => parseFloat(String(v ?? '').replace(',', '.')) || 0;

const sites = [];
const grid = new Map();
const cell = (lat, lon) => Math.round(lat * 100) + ':' + Math.round(lon * 70);
const dist = (a, b, c, d) => { const x = (d - b) * Math.cos((a + c) / 2 * Math.PI / 180), y = c - a; return Math.sqrt(x * x + y * y) * 111.2; };

let devices = 0;
for (const r of raw.data) {
  if (!r.geo || r.status !== 'operational') continue;
  const pts = (r.charging?.points || []).filter(p => (p.plugs || []).some(x => /CCS|Combo/i.test(x)));
  if (!pts.length) continue;
  const kw = Math.max(...pts.map(p => Math.max(...(p.power || []).map(num), 0)));
  if (kw < 40) continue;
  devices++;
  const op = opName(r.operator || r.display_name);
  const { lat, lon } = r.geo;
  const k = cell(lat, lon), [ca, co] = k.split(':').map(Number);
  let hit = null;
  for (let i = -1; i <= 1 && !hit; i++) for (let j = -1; j <= 1 && !hit; j++)
    for (const s of grid.get((ca + i) + ':' + (co + j)) || []) if (s.op === op && dist(s.lat, s.lon, lat, lon) < 0.15) { hit = s; break; }
  const h = r.access?.opening_hours;
  if (hit) {
    hit.kw = Math.max(hit.kw, kw); hit.n += pts.length;
    hit.sl += lat; hit.so += lon; hit.c++;
    if (h === '24/7') hit.h = 1;
  } else {
    const a = r.addr || {};
    const s = { op, lat, lon, sl: lat, so: lon, c: 1, kw, n: pts.length, city: (a.city || '').split('/')[0].trim(), street: [a.street, a.house_number].filter(Boolean).join(' ').replace(/^Flurstück.*$/i, '').trim(), h: h === '24/7' ? 1 : h ? h : 0 };
    sites.push(s);
    if (!grid.has(k)) grid.set(k, []);
    grid.get(k).push(s);
  }
}

const ops = [...new Set(sites.map(s => s.op))];
const opi = new Map(ops.map((o, i) => [o, i]));
const out = {
  v: 1,
  source: 'Bundesnetzagentur, Ladesäulenregister (CC BY 4.0)',
  sourceFile: raw.meta?.source || '',
  built: new Date().toISOString().slice(0, 10),
  fields: ['lat', 'lon', 'kw', 'ccsPoints', 'operator', 'city', 'street', 'hours (1 = 24/7, 0 = unbekannt)'],
  ops,
  s: sites.map(s => [+(s.sl / s.c).toFixed(5), +(s.so / s.c).toFixed(5), Math.round(s.kw), s.n, opi.get(s.op), s.city, s.street, s.h])
};
mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, JSON.stringify(out));
console.log(`${devices} Schnelllader-Einrichtungen → ${sites.length} Standorte, ${ops.length} Betreiber → ${outFile}`);
