'use strict';

// ---------- settings ----------
const DEFAULTS = {
  sheetId: '10qV9_MsLH6pKv1fBsdFzFe1bRJwK2NdcsVoHS-1n4dQ',
  driversTab: 'DRIVERS',
  offC0: 10,
  offC1: 5,
  offOther: 0,
  // Routes whose code starts with these letters always go on this tab, e.g. "MRA=C1, XYZ=C0".
  prefixTabs: 'MRA=C1',
  // Routes whose stop center is within this many miles of Klamath Falls get the KF flag
  // (they need chains / winter gear).
  kfRadius: 30,
  // Routes whose stop center is farther than this from the station get the long-distance flag.
  farMiles: 50,
  // Small vans only go on routes estimated under this many miles for the day.
  smallVanMiles: 150,
  // Step vans (the biggest vehicles) not needed by step-van routes go to the routes with
  // the most packages whose stop center is within this many miles of the station...
  stepVanMiles: 15,
  // ... or within this many miles of Grants Pass.
  gpStepMiles: 5,
  // Web app URL of apps-script/VanLocks.gs in the drivers sheet: where the locked C0 + AMXL
  // vans are shared between computers. Blank = each computer keeps its own.
  lockUrl: 'https://script.google.com/macros/s/AKfycbxqh_AwY8H6sTV0UDOhkzW5A6SASlJDCac1GBwnV6IjSuJomH4z7u-xuOWUm-hVmppk1A/exec',
  // Password for shared runs (RUN_PASSWORD in the script). Never put it here: this file is
  // public. Each computer types it in Settings; blank = runs stay on this computer.
  shareKey: '',
};
const KLAMATH_FALLS = { lat: 42.2249, lon: -121.7817 };
// WOR1 station / stop 1 pickup: 601 Federal Way, Central Point, OR (approximate, ~1 mi).
const STATION = { lat: 42.385, lon: -122.893 };
// Grants Pass, OR (downtown): second area where spare step vans go to the biggest routes.
const GRANTS_PASS = { lat: 42.439, lon: -123.328 };
// Winter routes (chains / winter gear) get a ❄. A route is a winter route when ANY of its
// stops (from Cortex, read by the extension) is in one of these areas, i.e. the driver has to
// go over a pass; without stops, its stop center is checked instead. Returns the area's name, or ''.
const SISKIYOU_SUMMIT = { lat: 42.066, lon: -122.600 }; // I-5 south toward Yreka
// East of this longitude the roads out of the Rogue Valley climb into the Cascades: Hwy 66
// (Green Springs), Dead Indian Memorial Rd (Howard Prairie, Lake of the Woods) and Butte
// Falls. Ashland, Talent, Eagle Point, Shady Cove and Lake Creek are all west of it.
// Hwy 62 up to Prospect (north of BUTTE_FALLS_MAX_LAT) is NOT a winter area (user, 12/7).
const PASS_LON = -122.60;
const BUTTE_FALLS_MAX_LAT = 42.62;
function winterArea(c) {
  if (!c) return '';
  if (milesBetween(KLAMATH_FALLS, c) <= Number(settings.kfRadius)) return 'Klamath Falls';
  // South of the Siskiyou summit along the I-5 side (west of the Klamath Falls area).
  if (c.lat < SISKIYOU_SUMMIT.lat && c.lon < -122.2) return 'Siskiyou Pass (Yreka)';
  if (c.lon > PASS_LON && c.lat > 41.9 && c.lat < 43.3) {
    if (c.lat >= BUTTE_FALLS_MAX_LAT) return ''; // Hwy 62 / Prospect: not a winter area
    if (c.lat >= 42.45) return 'Butte Falls';
    if (c.lat >= 42.2) return 'Dead Indian Memorial Rd';
    return 'Green Springs (Hwy 66) / Siskiyou summit';
  }
  return '';
}
// A route's stops in winter areas: { area, n (stops there), areas: [[name, n], ...] }, or null.
function stopsWinter(pts) {
  const by = new Map();
  for (const [lat, lon] of pts) {
    const a = winterArea({ lat, lon });
    if (a) by.set(a, (by.get(a) || 0) + 1);
  }
  if (!by.size) return null;
  const areas = [...by].sort((a, b) => b[1] - a[1]);
  return { area: areas[0][0], n: areas.reduce((s, x) => s + x[1], 0), areas };
}
// Cortex gives no route distance, so the day's miles are estimated from the stop center:
// out and back by road (straight line x 1.25 each way) plus 20 mi between stops.
const estDayMiles = (straight) => Math.round(straight * 1.25 * 2 + 20);
function milesBetween(a, b) {
  const R = 3958.8, rad = (x) => (x * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function prefixTabRules() {
  const m = new Map();
  for (const part of String(settings.prefixTabs || '').split(/[,;\n]/)) {
    const [p, t] = part.split('=').map((s) => (s || '').trim());
    if (p && t) m.set(p.toUpperCase(), t);
  }
  return m;
}
const CORTEX_SERVICE_AREA = 'a3b2e2b3-eb6b-42bd-b37b-560d5c39e4d8';
// Standard values come from DEFAULTS (shared by everyone through the hosted app); only
// values changed on this computer are kept in localStorage.
const settings = Object.assign({}, DEFAULTS);
try {
  const saved = JSON.parse(localStorage.getItem('brs.settings') || '{}');
  for (const k of Object.keys(DEFAULTS)) if (k in saved) settings[k] = saved[k];
} catch (e) { /* ignore a corrupt saved value */ }

const $ = (id) => document.getElementById(id);
const state = {
  routes: null, schedule: null, drivers: null, built: null, activeTab: null,
  centroids: null, // Map routeCode -> {lat, lon}; only available via the extension's pull
};
// The Build Route Sheet extension's bridge (extension/app-bridge.js) marks the page at
// document_start, before this script runs, when the extension is installed.
const HAS_EXTENSION = () => !!document.documentElement.dataset.brsExtension;

// ---------- date ----------
function localISO(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
// Saved runs, phone checks and History keep today and the 2 days before; anything older is deleted.
const KEEP_DAYS = 3;
const keepFrom = () => localISO(new Date(Date.now() - (KEEP_DAYS - 1) * 86400000));
function setDate(iso) {
  $('date').value = iso;
  $('cortexLink').href =
    `https://logistics.amazon.com/operations/execution/dv/routes?selectedDay=${iso}&serviceAreaId=${CORTEX_SERVICE_AREA}`;
  $('dispatchLink').href =
    `https://logistics.amazon.com/dispatch?serviceAreaId=${CORTEX_SERVICE_AREA}&date=${iso}`;
  if (!state.sharedLock || state.sharedLock.date !== iso) loadSharedLock(iso);
  $('pullBtn').textContent = iso === localISO() ? 'Run for today' : `Run for ${shortDate(iso)}`;
  render();
}
const shortDate = (iso) => new Date(iso + 'T12:00:00').toLocaleDateString([], { weekday: 'short', month: 'numeric', day: 'numeric' });

// ---------- CSV / XLSX parsing ----------
function parseCSV(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows = [];
  let row = [], field = '', i = 0, q = false;
  while (i < text.length) {
    const c = text[i];
    if (q) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        q = false; i++; continue;
      }
      field += c; i++; continue;
    }
    if (c === '"') { q = true; i++; continue; }
    if (c === ',') { row.push(field); field = ''; i++; continue; }
    if (c === '\r') { i++; continue; }
    if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; i++; continue; }
    field += c; i++;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

// Returns one row-array per sheet. Cortex's schedule export ("Dispatch-YYYY-MM-DD.xlsx")
// opens on a "Summary" sheet; the route data is on the station sheet (e.g. "WOR1").
// SheetJS is bundled locally in vendor/ (extension pages may not load remote code).
async function readSheets(file) {
  if (/\.xls[xm]?$/i.test(file.name)) {
    const XLSX = window.XLSX;
    if (!XLSX) throw new Error('the Excel reader (vendor/xlsx.full.min.js) did not load');
    const wb = XLSX.read(await file.arrayBuffer(), { type: 'array', cellDates: false });
    return wb.SheetNames.map((n) => XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, raw: false, defval: '' }));
  }
  return [parseCSV(await file.text())];
}

const norm = (s) => String(s == null ? '' : s).trim().toLowerCase().replace(/\s+/g, ' ');

function findHeader(rows, required) {
  for (let r = 0; r < Math.min(rows.length, 30); r++) {
    const cells = rows[r].map(norm);
    if (required.every((h) => cells.includes(h))) return r;
  }
  return -1;
}

function toObjects(rows, headerRow) {
  const hdr = rows[headerRow].map(norm);
  const out = [];
  for (let r = headerRow + 1; r < rows.length; r++) {
    const row = rows[r];
    if (!row || row.every((c) => String(c).trim() === '')) continue;
    const o = {};
    hdr.forEach((h, i) => { if (h && !(h in o)) o[h] = String(row[i] == null ? '' : row[i]).trim(); });
    out.push(o);
  }
  return out;
}

function classify(rows) {
  const s = findHeader(rows, ['cycle', 'route', 'staging']);
  if (s >= 0) {
    let date = '';
    for (let r = 0; r < s; r++) if (norm(rows[r][0]) === 'date') date = String(rows[r][1] || '').trim();
    let station = '';
    for (let r = 0; r < s; r++) if (norm(rows[r][0]) === 'station') station = String(rows[r][1] || '').trim();
    return { kind: 'schedule', rows: toObjects(rows, s), date: normalizeDate(date), station };
  }
  const rt = findHeader(rows, ['route code']);
  if (rt >= 0) return { kind: 'routes', rows: toObjects(rows, rt) };
  return null;
}

function normalizeDate(s) {
  s = String(s || '').trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (m) {
    const y = m[3].length === 2 ? '20' + m[3] : m[3];
    return `${y}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  }
  if (/^\d{5}(\.\d+)?$/.test(s)) { // spreadsheet serial date
    const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(+s) * 86400000);
    return d.toISOString().slice(0, 10);
  }
  return s;
}

// ---------- value helpers ----------
// minutes since midnight from "8:45 AM", "08:45", "8:45:00 PM", or a day fraction like 0.364583
function parseTimeMinutes(s) {
  s = String(s || '').trim();
  if (!s) return null;
  let m = s.match(/(\d{1,2}):(\d{2})(?::\d{2})?\s*([AaPp][Mm])?/);
  if (m) {
    let h = +m[1];
    const min = +m[2];
    if (m[3]) {
      const pm = /p/i.test(m[3]);
      if (h === 12) h = pm ? 12 : 0; else if (pm) h += 12;
    }
    return h * 60 + min;
  }
  if (/^0?\.\d+$/.test(s)) return Math.round(parseFloat(s) * 1440);
  return null;
}
function fmtHHMM(mins) {
  if (mins == null) return '';
  mins = ((mins % 1440) + 1440) % 1440;
  return `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
}
// Route duration in minutes from "509", "8h 29m", "8:29", "8.5h"
function parseDuration(s) {
  s = String(s || '').trim();
  if (!s) return '';
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(+s);
  let m = s.match(/(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?/i);
  if (m && (m[1] || m[2])) return (+(m[1] || 0)) * 60 + (+(m[2] || 0));
  m = s.match(/^(\d+):(\d{2})/);
  if (m) return +m[1] * 60 + +m[2];
  return s;
}
// Leave Lot comes only from the schedule export: a row's Start time minus the lead time for
// that row's own cycle (C0 10 min, C1 5 min, others such as AMXL 0 by default). The Routes
// download's departure times are not used: they don't line up with the waves on every
// route type (MRA, XL).
function leaveLot(start, label) {
  if (start == null) return '';
  const off = label === 'C0' ? settings.offC0 : label === 'C1' ? settings.offC1 : settings.offOther;
  return fmtHHMM(start - Number(off));
}
// Packages: the higher of the schedule's count and the Routes download's total deliveries
// (the schedule's can lag behind, and it's blank for a route the schedule doesn't number).
function maxPackages(...vals) {
  const nums = vals.map((v) => String(v == null ? '' : v).trim()).filter((v) => v !== '' && !isNaN(+v)).map(Number);
  if (nums.length) return Math.max(...nums);
  const text = vals.find((v) => v != null && String(v).trim() !== '');
  return text == null ? '' : String(text).trim();
}
function padStaging(s) {
  s = String(s || '').trim();
  // STG.C1 -> STG.C01 (matches the sheet's LEN=6 rule, generalized)
  return s.replace(/^(STG\.[A-Za-z]+)(\d)(?!\d)/, '$10$2');
}
function stcScore(s) {
  const t = String(s || '').toLowerCase();
  if (t.includes('16ft')) return 1;
  if (t.includes('14ft')) return 2;
  if (t.includes('12ft')) return 3;
  if (t.includes('ww hub')) return 5;
  if (t.includes('extra large van')) return 4;
  if (t.includes('level 3')) return 6;
  if (t.includes('level 2')) return 7;
  if (t.includes('level 1')) return 8;
  if (t.includes('small van')) return 9;
  return 99;
}
function stcClass(s) {
  const t = String(s || '').toLowerCase();
  if (t.includes('custom delivery van')) return 'stc-cdv';
  if (t.includes('extra large van')) return 'stc-xl';
  if (t.includes('step van') || t.includes('level')) return 'stc-sv';
  return 'stc-other';
}
function routeKey(r) {
  const pfx = (String(r).match(/^[A-Za-z]+/) || [''])[0].toUpperCase();
  const num = parseInt((String(r).match(/\d+/) || ['0'])[0], 10);
  return { pfx, num };
}
function cycleLabel(c) {
  const m = String(c).match(/^cycle\s*(\d+)$/i);
  return m ? 'C' + m[1] : String(c).trim();
}

// ---------- drivers ----------
const SUFFIX = /\s+(jr|sr|ii|iii|iv)\.?$/i;
function firstLast(full) {
  const parts = String(full || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length <= 1) return parts.join(' ');
  return parts[0] + ' ' + parts[parts.length - 1];
}
function nameCandidates(full) {
  const out = [];
  const add = (n) => { n = norm(n); if (n && !out.includes(n)) out.push(n); };
  add(full);
  add(firstLast(full));                       // the sheet's rule: first + last word
  const noSuf = String(full || '').replace(SUFFIX, '');
  add(firstLast(noSuf));                      // "Jonathan Myers Jr" -> "Jonathan Myers"
  return out;
}

// Reads a Google Sheet tab via the Visualization API using a <script> tag (JSONP).
// fetch() is blocked by CORS when this page is opened straight from disk (file://),
// but script tags are not, so this works both from disk and from a web server.
// From a web address (the hosted app), Google answers fetch() normally; opened straight
// from disk (file://) it refuses, so there we fall back to JSONP below.
let jsonpSeq = 0;
async function fetchSheetRows(sheetId, tab) {
  if (/^https?:$/.test(location.protocol)) {
    const res = await fetch(`https://docs.google.com/spreadsheets/d/${encodeURIComponent(sheetId)}/gviz/tq?tqx=out:csv&headers=1&sheet=${encodeURIComponent(tab)}`);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return parseCSV(await res.text());
  }
  return new Promise((resolve, reject) => {
    const cb = `__brsSheet${Date.now()}_${jsonpSeq++}`;
    const s = document.createElement('script');
    const done = () => { delete window[cb]; s.remove(); clearTimeout(timer); };
    const timer = setTimeout(() => { done(); reject(new Error('timed out')); }, 15000);
    window[cb] = (resp) => {
      done();
      if (!resp || resp.status === 'error') {
        const m = resp && resp.errors && resp.errors[0];
        return reject(new Error(m ? (m.detailed_message || m.message) : 'sheet error'));
      }
      const rows = resp.table.rows.map((r) => (r.c || []).map((c) => (c == null ? '' : String(c.f != null ? c.f : c.v == null ? '' : c.v))));
      resolve([resp.table.cols.map((c) => c.label), ...rows]);
    };
    s.onerror = () => { done(); reject(new Error('could not reach Google Sheets')); };
    s.src = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(sheetId)}/gviz/tq?tqx=responseHandler:${cb}&headers=1&sheet=${encodeURIComponent(tab)}`;
    document.head.appendChild(s);
  });
}

async function loadDrivers() {
  $('driversStatus').className = 'status';
  $('driversStatus').textContent = 'Loading drivers list…';
  try {
    const rows = await fetchSheetRows(settings.sheetId, settings.driversTab);
    const map = new Map();
    const loose = new Map(); // looseKey -> goesBy, or null when two drivers collide
    const list = [];
    const quals = new Map(); // goesBy -> Set of qualifications from column C ("CDV, XL, SV")
    for (const r of rows.slice(1)) {
      const cortex = norm(r[0]);
      const goesBy = String(r[1] || '').trim();
      if (!cortex || !goesBy) continue;
      if (!map.has(cortex)) map.set(cortex, goesBy);
      const q = quals.get(goesBy) || new Set();
      for (const t of String(r[2] || '').split(/[,;/\s]+/)) if (t) q.add(t.toUpperCase());
      quals.set(goesBy, q);
      const k = looseKey(r[0]);
      if (k) loose.set(k, loose.has(k) && loose.get(k) !== goesBy ? null : goesBy);
      list.push({ full: String(r[0]).trim(), tokens: nameTokens(r[0]), goesBy });
    }
    if (!map.size) throw new Error('no names found');
    state.drivers = map;
    state.driversLoose = loose;
    state.driverList = list;
    state.driverQuals = quals;
    $('driversStatus').textContent = `Drivers list loaded: ${map.size} names from the ${settings.driversTab} tab.`;
  } catch (e) {
    state.drivers = new Map();
    state.driverQuals = null;
    $('driversStatus').className = 'status err';
    $('driversStatus').textContent = `Could not load drivers list (${e.message}). Names will show as in Cortex. Check the sheet's link sharing or Settings.`;
  }
  render();
}

// "Jamie Derek Van-Dyke" -> "jamie dyke", "Jonathan Myers Jr" -> "jonathan myers"
function looseKey(full) {
  const s = String(full || '').replace(/[-.']/g, ' ').replace(SUFFIX, '').trim();
  return norm(firstLast(s.replace(SUFFIX, '')));
}

// ---------- fuzzy driver matching ----------
// "Michael Vetter" vs "Michael Vetter Cummingford": the exact and first+last-word checks
// miss it, so as a last resort we accept
//   1. a two-name match: same first name, and the last name of one appears in the other
//      (each name may differ by one letter if it's 5+ letters long), or
//   2. a 95%-alike match on the whole name (one typo in a long name).
// Only a single, unambiguous best candidate is accepted.
function nameTokens(full) {
  return norm(String(full || '').replace(/[-.']/g, ' ').replace(SUFFIX, '')).split(' ').filter(Boolean);
}
function editDistance(a, b) {
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length];
}
const similarity = (a, b) => (a === b ? 1 : 1 - editDistance(a, b) / Math.max(a.length, b.length, 1));
const tokenEq = (a, b) => a === b || (Math.min(a.length, b.length) >= 5 && editDistance(a, b) <= 1);

function fuzzyDriver(full) {
  const t = nameTokens(full);
  if (t.length < 2 || !state.driverList) return null;
  const joined = t.join(' ');
  let best = null, bestScore = 0, tie = false;
  for (const d of state.driverList) {
    if (d.tokens.length < 2) continue;
    let score = 0;
    if (tokenEq(t[0], d.tokens[0])) {
      const lastIn = (x, ys) => ys.slice(1).some((y) => tokenEq(x, y));
      if (lastIn(t[t.length - 1], d.tokens) || lastIn(d.tokens[d.tokens.length - 1], t)) {
        // more shared names = stronger match
        score = 1 + t.slice(1).filter((x) => d.tokens.slice(1).some((y) => tokenEq(x, y))).length;
      }
    }
    if (!score && similarity(joined, d.tokens.join(' ')) >= 0.95) score = 1;
    if (!score) continue;
    if (score > bestScore) { best = d; bestScore = score; tie = false; }
    else if (score === bestScore && d.goesBy !== best.goesBy) tie = true;
  }
  return best && !tie ? best : null;
}

function preferredName(daFull, altFull) {
  const tries = [...nameCandidates(daFull), ...nameCandidates(altFull)];
  for (const n of tries) if (state.drivers && state.drivers.has(n)) return { name: state.drivers.get(n), matched: true };
  for (const full of [daFull, altFull]) {
    const k = looseKey(full);
    const v = k && state.driversLoose && state.driversLoose.get(k);
    if (v) return { name: v, matched: true };
  }
  for (const full of [daFull, altFull]) {
    const d = full && fuzzyDriver(full);
    if (d) return { name: d.goesBy, matched: true, fuzzy: `${full} → ${d.full}` };
  }
  return { name: firstLast(daFull || altFull), matched: false };
}

// ---------- build ----------
function build() {
  const msgs = [];
  const sched = state.schedule, routes = state.routes;
  if (!sched && !routes) return { msgs, cycles: null };

  // Early in the morning a cycle (usually Cycle 1) can be listed before Cortex has given
  // its routes numbers. Those rows have no route code yet: count them per cycle so the
  // sheet says they're coming instead of silently leaving them out.
  // Rows marked "DSP initiated" (in any column) aren't waiting on Cortex: they're
  // counted on their own as one total.
  const DSP_INIT = /dsp[\s_-]*initiated/i;
  const isDspInit = (r) => Object.values(r).some((v) => DSP_INIT.test(v));
  const pending = new Map();
  let dspInit = 0;
  const addPending = (label) => pending.set(label, (pending.get(label) || 0) + 1);

  const dl = new Map();
  if (routes) for (const r of routes.rows) {
    let code = r['route code'];
    if (DSP_INIT.test(code || '')) code = '';
    if (!code) {
      if (isDspInit(r)) dspInit++;
      else if (r['cycle'] || r['delivery service type']) addPending(r['cycle'] ? cycleLabel(r['cycle']) : 'No cycle');
      continue;
    }
    if (!dl.has(code)) dl.set(code, r);
  }

  // One entry per route: first non-helper row for driver; first row for everything else.
  const byRoute = new Map();
  const schedPending = new Map();
  // Unnumbered schedule rows by DA ID. When a route is rescued (split between drivers),
  // the schedule export can drop its route number from the original driver's row; the
  // Routes download still lists that driver, so the row can be matched back by ID.
  const blankById = new Map();
  let schedDsp = 0;
  for (const r of sched ? sched.rows : []) {
    let route = r['route'];
    if (DSP_INIT.test(route || '')) route = '';
    if (!route) {
      const helper = /helper/i.test(r['service type'] || '') || /helper/i.test(r['flags'] || '');
      if (helper) continue;
      if (isDspInit(r)) schedDsp++;
      else if (r['cycle']) {
        const label = cycleLabel(r['cycle']);
        schedPending.set(label, (schedPending.get(label) || 0) + 1);
        if (r['da id']) blankById.set(r['da id'], r);
      }
      continue;
    }
    let e = byRoute.get(route);
    if (!e) { e = { first: r, driverRow: null }; byRoute.set(route, e); }
    const helper = /helper/i.test(r['service type'] || '') || /helper/i.test(r['flags'] || '');
    if (!e.driverRow && !helper && r['da']) e.driverRow = r;
  }

  const cycles = new Map();
  const unmatched = [];
  const fuzzy = [];
  const rules = prefixTabRules();
  for (const [route, e] of byRoute) {
    const r = e.first;
    const d = dl.get(route);
    const label = rules.get(routeKey(route).pfx) || cycleLabel(r['cycle']);
    const stc = (d && d['delivery service type']) || r['service type'] || '';
    const daFull = (e.driverRow || r)['da'] || '';
    const altFull = d ? String(d['driver name'] || '').split('|')[0] : '';
    const who = daFull || altFull ? preferredName(daFull, altFull) : { name: '', matched: true };
    if (!who.matched) unmatched.push(`${route}: ${daFull || altFull}`);
    if (who.fuzzy) fuzzy.push(`${route}: ${who.fuzzy}`);
    const start = parseTimeMinutes(r['start time']);
    const row = {
      driver: who.name, matched: who.matched, fuzzy: who.fuzzy || '', cx: route,
      drivers: who.name && who.matched ? [who.name] : [],
      daIds: [(e.driverRow || r)['da id']].filter(Boolean),
      staging: padStaging(r['staging']),
      leave: leaveLot(start, cycleLabel(r['cycle'])),
      packages: maxPackages(r['packages'], d && d['total deliveries']),
      duration: d ? parseDuration(d['route duration']) : '',
      stc, stcAbbr: stcAbbr(stc, route), stcColor: clsColor(routeVanClass(stc, route)),
      _score: stcScore(stc), _key: routeKey(route),
    };
    if (!cycles.has(label)) cycles.set(label, []);
    cycles.get(label).push(row);
  }

  // The Routes download is the master list: add every route it has that the schedule
  // export doesn't. Staging only exists in the schedule, so it stays blank; packages come
  // from the download's total deliveries. Leave Lot comes only from the driver's unnumbered
  // schedule row (a rescued route), else stays blank. The tab is the cycle of that row,
  // else the cycle
  // most used by scheduled routes with the same prefix (e.g. XL* -> AMXL 1), else "Other".
  const prefixCycle = new Map();
  for (const [label, rows] of cycles) {
    for (const r of rows) {
      const counts = prefixCycle.get(r._key.pfx) || new Map();
      counts.set(label, (counts.get(label) || 0) + 1);
      prefixCycle.set(r._key.pfx, counts);
    }
  }
  const routesOnly = [];
  for (const [route, d] of dl) {
    if (byRoute.has(route)) continue;
    const key = routeKey(route);
    const counts = prefixCycle.get(key.pfx);
    const ids = String(d['transporter id'] || '').split('|').map((s) => s.trim()).filter(Boolean);
    const blank = ids.map((id) => blankById.get(id)).find(Boolean);
    if (blank) {
      // It's this route's row after all, not a route still waiting on a number.
      blankById.delete(blank['da id']);
      const l = cycleLabel(blank['cycle']);
      if (schedPending.get(l) > 1) schedPending.set(l, schedPending.get(l) - 1); else schedPending.delete(l);
    }
    const label = rules.get(key.pfx) || (blank && cycleLabel(blank['cycle'])) ||
      (counts ? [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0] : (sched ? 'Other' : 'Routes'));
    const start = blank ? parseTimeMinutes(blank['start time']) : null;
    const names = String(d['driver name'] || '').split('|').map((s) => s.trim()).filter(Boolean);
    const whos = names.map((n) => preferredName(n, ''));
    whos.forEach((w, i) => {
      if (!w.matched) unmatched.push(`${route}: ${names[i]}`);
      if (w.fuzzy) fuzzy.push(`${route}: ${w.fuzzy}`);
    });
    const stc = d['delivery service type'] || '';
    const row = {
      driver: whos.map((w) => w.name).join(' / '), matched: whos.every((w) => w.matched),
      fuzzy: whos.map((w) => w.fuzzy).filter(Boolean).join('; '), cx: route,
      drivers: whos.filter((w) => w.matched && w.name).map((w) => w.name),
      daIds: ids,
      staging: '', leave: blank ? leaveLot(start, cycleLabel(blank['cycle'])) : '',
      packages: maxPackages(blank && blank['packages'], d['total deliveries']),
      duration: parseDuration(d['route duration']),
      stc, stcAbbr: stcAbbr(stc, route), stcColor: clsColor(routeVanClass(stc, route)), routesOnly: !!sched,
      _score: stcScore(stc), _key: key,
    };
    routesOnly.push(route);
    if (!cycles.has(label)) cycles.set(label, []);
    cycles.get(label).push(row);
  }

  // Each tab: by Leave Lot (wave), then route number; routes with no Leave Lot go last.
  const leaveMin = (r) => (r.leave ? parseTimeMinutes(r.leave) : Infinity);
  for (const rows of cycles.values()) {
    rows.sort((a, b) => (leaveMin(a) - leaveMin(b) || 0) || a._key.pfx.localeCompare(b._key.pfx) || a._key.num - b._key.num);
  }

  // Winter flag: any of the route's stops (or, without stops, its stop center) is in Klamath
  // Falls or over a pass. Distance: its farthest stop (or its stop center) from the station.
  const kfByTab = [];
  for (const [label, rows] of cycles) {
    for (const r of rows) {
      const c = state.centroids && state.centroids.get(r.cx);
      const st = state.stops && state.stops.get(r.cx);
      r.hasLoc = !!(c || (st && st.pts.length));
      r.winterStops = null;
      r.cuft = st && st.sized ? st.cuft : null;
      // Stop center: the average of its stops (Cortex's own "centroid" can sit far from most
      // of them: TX1 on 12/7 showed Ashland, with 59 of 69 stops in Klamath Falls).
      r.center = st && st.pts.length
        ? { lat: st.pts.reduce((s, p) => s + p[0], 0) / st.pts.length, lon: st.pts.reduce((s, p) => s + p[1], 0) / st.pts.length }
        : c || null;
      if (st && st.pts.length) {
        r.winterStops = stopsWinter(st.pts);
        r.winterArea = r.winterStops ? r.winterStops.area : '';
        r.farMiles = Math.max(...st.pts.map(([lat, lon]) => milesBetween(STATION, { lat, lon })));
      } else {
        r.winterArea = winterArea(c);
        r.farMiles = c ? milesBetween(STATION, c) : null;
      }
      r.far = r.farMiles != null && r.farMiles > Number(settings.farMiles);
      r.estMiles = r.farMiles == null ? null : estDayMiles(r.farMiles);
      r.kf = [r.winterArea ? '❄' : '', r.far ? '🛣️' : ''].filter(Boolean).join(' ');
    }
    const kfs = rows.filter((r) => r.winterArea).map((r) => r.cx + (r.winterStops ? ` (${r.winterStops.n} stop${r.winterStops.n === 1 ? '' : 's'})` : ''));
    if (kfs.length) kfByTab.push(`<b>${esc(label)}:</b> <span class="routes">${kfs.map(esc).join(', ')}</span>`);
  }
  const allRows = [...cycles.values()].flat();
  if (kfByTab.length) {
    const winter = allRows.filter((r) => r.winterArea);
    const areas = [...new Set(winter.map((r) => r.winterArea))].map(esc).join(', ');
    const n = winter.length;
    msgs.push(['kf', `<b>❄ ${n} winter route${n === 1 ? '' : 's'}</b> (${areas}) — chains / winter gear required.<br>${kfByTab.join(' &nbsp;·&nbsp; ')}`]);
  }
  const far = allRows.filter((r) => r.far).sort((a, b) => b.farMiles - a.farMiles);
  if (far.length) {
    msgs.push(['', `🛣️ ${far.length} long-distance route${far.length === 1 ? '' : 's'} (${state.stops ? 'farthest stop' : 'stop center'} more than ${settings.farMiles} mi from the station): ` +
      far.map((r) => `${r.cx} ${Math.round(r.farMiles)} mi`).join(', ')]);
  }
  if (state.centroids && !state.stops && routes) {
    // A banner, not a list line: without stops, winter routes like TX1 (12/7) go unflagged.
    const ext = document.documentElement.dataset.brsExtension;
    msgs.unshift(['alert', '<b>⚠ Winter routes may be missing: this pull has no stop list.</b> ' +
      'Only each route\'s stop center was checked, so a route that heads over a pass from a non-winter start (like TX1 to Klamath Falls) is not flagged ❄ and may not get a W van. ' +
      `The Chrome extension needs version 2.4.0 or later${ext ? ` (this computer has ${esc(ext)})` : ''}: update or Reload it in chrome://extensions, refresh this page, then Run again.`]);
  }
  if (!state.centroids && routes) {
    msgs.push(['warn', 'Winter and long-distance checks unavailable: route locations only come with an automatic pull from Cortex (the extension), not from files loaded by hand.']);
  } else if (state.centroids) {
    const noLoc = allRows.filter((r) => !r.hasLoc).map((r) => r.cx);
    if (noLoc.length) msgs.push(['warn', `No location from Cortex for: ${noLoc.join(', ')} (can't tell if they are winter or long-distance routes)`]);
  }

  if (!routes) msgs.push(['warn', 'No Routes download loaded yet: Duration and STC columns will be blank.']);
  if (!sched) msgs.push(['warn', 'No schedule export loaded yet: Staging is blank and routes are not split by cycle.']);
  if (routes && sched) {
    const missing = [...byRoute.keys()].filter((k) => !dl.has(k));
    if (routesOnly.length) msgs.push(['alert', `<b>⚠ ${routesOnly.length} route${routesOnly.length === 1 ? ' is' : 's are'} only in the Routes download</b> (not numbered in the schedule export, e.g. a rescued route), so ${routesOnly.length === 1 ? 'it has' : 'they have'} no staging; packages come from the Routes download. Marked ◆ in the sheet: <span class="routes">${routesOnly.map(esc).join(', ')}</span>`]);
    const noLeave = allRows.filter((r) => r.routesOnly && !r.leave).map((r) => r.cx);
    if (noLeave.length) msgs.push(['alert', `<b>⚠ No Leave Lot time for ${noLeave.length} route${noLeave.length === 1 ? '' : 's'}</b> (not on the schedule export, so the wave isn't known): check the wave in Cortex: <span class="routes">${noLeave.map(esc).join(', ')}</span>`]);
    if (missing.length) msgs.push(['alert', `<b>⚠ ${missing.length} route${missing.length === 1 ? ' is' : 's are'} in the schedule export but not in the Routes download</b>, so ${missing.length === 1 ? 'it has' : 'they have'} no duration or STC: <span class="routes">${missing.map(esc).join(', ')}</span>`]);
  }
  // Both files may list the same unnumbered slots, so don't add them together: use the
  // schedule's counts (they carry the cycle) when it has any, else the Routes download's.
  if (schedPending.size || schedDsp) {
    pending.clear(); for (const [l, n] of schedPending) pending.set(l, n);
    dspInit = schedDsp;
  }
  if (pending.size) {
    const parts = [...pending].map(([label, n]) => `${label}: ${n}`).join(', ');
    msgs.push(['warn', `Possible error or reduction, check in Cortex: rows with no route number that aren't DSP initiated (not counted in the total): ${parts}`]);
  }
  if (dspInit) msgs.push(['', `${dspInit} DSP initiated (no route number; not counted in the total).`]);

  const noDriver = [...cycles.values()].flat().filter((r) => !r.driver).map((r) => r.cx);
  if (noDriver.length) msgs.push(['warn', `No driver assigned: ${noDriver.join(', ')}`]);
  if (fuzzy.length) msgs.push(['', `${fuzzy.length} driver(s) matched by close name, not exact (shaded orange, hover to see): ${fuzzy.join('; ')}`]);
  if (unmatched.length) msgs.push(['warn', `${unmatched.length} driver(s) not found in the DRIVERS tab (shown in yellow): ${unmatched.join('; ')}`]);

  // order: C0, C1, ... then any other labels
  const ordered = new Map([...cycles.entries()].sort((a, b) => {
    const ca = /^C\d+$/.test(a[0]), cb = /^C\d+$/.test(b[0]);
    if (ca && cb) return +a[0].slice(1) - +b[0].slice(1);
    if (ca !== cb) return ca ? -1 : 1;
    return a[0].localeCompare(b[0]);
  }));
  for (const [label, rows] of ordered) for (const r of rows) r._tab = label;
  if (routes || sched) msgs.push(...assignVehicles([...ordered.values()].flat()));
  return { msgs, cycles: ordered, pending, dspInit };
}

// ---------- Final: drivers + phone numbers ----------
// Run late in the day with its own button, after the sheet is built. It reads who Cortex has
// on each route now and their work phone numbers (there once the driver has signed in), checks
// the route and driver against the sheet, and fills the Phone column. It never touches vans.
// state.phones = { date, at, routes: Map routeCode -> [{ id, name, phone }] }
const PHONES_KEY = 'brs.phones';
state.phones = null;
const fmtPhone = (p) => {
  const d = String(p || '').replace(/\D/g, '');
  const ten = d.length === 11 && d[0] === '1' ? d.slice(1) : d.length === 10 ? d : '';
  return ten ? `(${ten.slice(0, 3)}) ${ten.slice(3, 6)}-${ten.slice(6)}` : String(p || '').trim();
};
const phonesFor = (date) => (state.phones && state.phones.date === date ? state.phones : null);
function setPhones(date, raw, at) {
  const people = new Map((raw.people || []).map((p) => [p.id, p]));
  const routes = new Map();
  for (const r of raw.routes || []) {
    routes.set(r.route, r.ids.map((id) => {
      const p = people.get(id) || {};
      return { id, name: [p.first, p.last].filter(Boolean).join(' '), phone: fmtPhone(p.phone) };
    }));
  }
  state.phones = { date, at, routes };
}
// The sheet's driver (from the Dispatch schedule, i.e. the route's original driver): same DA
// ID, else the same name (after the DRIVERS tab's go-by names).
function sheetDriverTest(r) {
  const sheetNames = new Set([r.driver, ...(r.drivers || [])].filter(Boolean).map(norm));
  return (t) => (r.daIds || []).includes(t.id) ||
    sheetNames.has(norm(preferredName(t.name, '').name)) || sheetNames.has(norm(t.name));
}
// One driver per route for the Phone numbers tab: the sheet's driver when the route is on the
// sheet, else the first driver Cortex lists. Rescue / split drivers only show in the hover.
function mainDriver(cx, list) {
  if (!list || !list.length) return { t: null, how: 'none' };
  let row = null;
  for (const rows of (state.built || new Map()).values()) { row = rows.find((x) => x.cx === cx); if (row) break; }
  if (row) {
    const t = list.find(sheetDriverTest(row));
    if (t) return { t, how: 'sheet' };
    return { t: list[0], how: 'nomatch', sheet: row.driver };
  }
  return { t: list[0], how: 'first' };
}
const DSP_INIT_RE = /dsp[\s_-]*initiated/i;
const phonesList = (p) => [...p.routes].map(([route, list]) => ({ route, list }));
function savePhones() {
  try {
    const all = JSON.parse(localStorage.getItem(PHONES_KEY) || '{}') || {};
    const p = state.phones;
    all[p.date] = { at: p.at, routes: phonesList(p) };
    const cutoff = keepFrom();
    for (const d of Object.keys(all)) if (d < cutoff) delete all[d];
    localStorage.setItem(PHONES_KEY, JSON.stringify(all));
  } catch (e) { /* storage full: still shown, just not kept */ }
}
function restorePhones(date) {
  try {
    const s = (JSON.parse(localStorage.getItem(PHONES_KEY) || '{}') || {})[date];
    state.phones = s ? { date, at: s.at, routes: new Map(s.routes.map((x) => [x.route, x.list])) } : null;
  } catch (e) { state.phones = null; }
}

// ---------- vans ----------
// Each route gets an operational vehicle of the type in its Delivery service type.
// Vehicle numbers ending in W have chains (winter equipped) and go to the ❄ routes first.
// Types are matched by size: route text "Standard Parcel - Extra Large Van - US" and fleet
// serviceType "STANDARD_PARCEL_EXTRA_LARGE_VAN_US" are both XL.
const VAN_NAMES = {
  XL: 'Extra Large Van', LARGE: 'Large Van', MEDIUM: 'Medium Van', SMALL: 'Small Van',
  CDV12: 'CDV 12ft', CDV14: 'CDV 14ft', CDV16: 'CDV 16ft', STEP: 'Step Van', BOX: 'Box Truck',
};
// When none of the right type are left, the next size up is used (and flagged).
// Step vans and box trucks have no stand-in.
const VAN_FALLBACK = {
  SMALL: ['MEDIUM', 'LARGE', 'XL'], MEDIUM: ['LARGE', 'XL'], LARGE: ['XL'],
  CDV12: ['CDV14', 'CDV16'], CDV14: ['CDV16'],
};
function routeVanClass(stc, code) {
  // XL1, XL2, ... are AMXL routes: always a box truck (the 500s).
  if (routeKey(code || '').pfx === 'XL') return 'BOX';
  const t = String(stc || '').toLowerCase();
  if (t.includes('box truck')) return 'BOX';
  if (t.includes('step van')) return 'STEP';
  const cdv = t.match(/(?:cdv|custom delivery van)\s*(\d{2})\s*ft/);
  if (cdv) return 'CDV' + cdv[1];
  if (t.includes('extra large van')) return 'XL';
  if (t.includes('large van')) return 'LARGE';
  if (t.includes('medium van')) return 'MEDIUM';
  if (t.includes('small van')) return 'SMALL';
  // Nursery (new-driver) and ride-along routes run in a standard Extra Large van.
  if (t.includes('nursery') || t.includes('on-road experience')) return 'XL';
  return '';
}
function vehicleClass(serviceType) {
  const t = String(serviceType || '').toUpperCase();
  if (t.includes('BOX_TRUCK')) return 'BOX';
  if (t.includes('STEP_VAN')) return 'STEP';
  const cdv = t.match(/CUSTOM_DELIVERY_VAN_(\d{2})FT/);
  if (cdv) return 'CDV' + cdv[1];
  if (t.includes('EXTRA_LARGE_VAN')) return 'XL';
  if (t.includes('LARGE_VAN')) return 'LARGE';
  if (t.includes('MEDIUM_VAN')) return 'MEDIUM';
  if (t.includes('SMALL_VAN')) return 'SMALL';
  return '';
}
// Short service-type codes for the STC column (SP = Standard Parcel).
const STC_ABBR = {
  STEP: 'SV', XL: 'SPXL', LARGE: 'SPL', MEDIUM: 'SPM', SMALL: 'SPSM', BOX: 'BT',
  CDV12: 'CDV12', CDV14: 'CDV14', CDV16: 'CDV16',
};
// A route's code: nursery routes keep their level (NR1-NR3), everything else its vehicle.
function stcAbbr(stc, code) {
  const nr = String(stc || '').match(/nursery route level\s*(\d)/i);
  if (nr) return 'NR' + nr[1];
  return STC_ABBR[routeVanClass(stc, code)] || (stc ? '?' : '');
}
function clsColor(cls) {
  if (/^CDV/.test(cls)) return 'stc-cdv';
  if (cls === 'XL') return 'stc-xl';
  if (cls === 'STEP') return 'stc-sv';
  if (cls === 'LARGE') return 'stc-large';
  return 'stc-other';
}
// Van numbers ending in R are rescue / sweep vans: never planned onto a route unless
// nothing else is left.
const isRescue = (id) => /r$/i.test(String(id).trim());
// "STANDARD_PARCEL_EXTRA_LARGE_VAN_US" -> "Standard Parcel Extra Large Van Us"
const prettyServiceType = (s) => String(s || 'Unknown type').toLowerCase().replace(/_/g, ' ').replace(/w/g, (c) => c.toUpperCase());
const anVan = (c) => (/^[AEIOU]/i.test(VAN_NAMES[c] || '') ? 'an ' : 'a ') + VAN_NAMES[c];
const vanNum = (id) => parseInt(String(id).match(/\d+/) || ['0'], 10);
// One physical vehicle = one van number: 309W, 309WR and 309 are the same van, whatever letters
// Cortex has on it today (it can be renamed between the Cycle 0 and Cycle 1 runs).
const vanKey = (id) => { const m = String(id).match(/\d+/); return m ? String(parseInt(m[0], 10)) : String(id).trim().toUpperCase(); };
// Driver qualification each vehicle class needs (DRIVERS tab column C).
const VAN_QUAL = { STEP: 'SV', BOX: 'XL' };
// Box trucks and step vans are DOT regulated: marked DOT in the Special column.
const DOT_CLASSES = new Set(['BOX', 'STEP']);
// Standard van sizes, smallest first, for putting small routes in smaller vans.
const VAN_SIZE = { SMALL: 1, MEDIUM: 2, LARGE: 3, XL: 4 };
// Every route van, biggest first, for "biggest van → biggest route" (box trucks stay on the
// AMXL routes). A step van route whose driver isn't SV also falls back down this list.
const BIG_ORDER = ['STEP', 'CDV16', 'CDV14', 'CDV12', 'XL', 'LARGE', 'MEDIUM', 'SMALL'];
// Which plan the vans follow: 'service' (each route's service type, the usual) or 'size'
// (biggest van → biggest route). Kept on this computer.
const VAN_MODE_KEY = 'brs.vanMode';
state.vanMode = localStorage.getItem(VAN_MODE_KEY) === 'size' ? 'size' : 'service';
const pkgCount = (r) => (typeof r.packages === 'number' ? r.packages : 1e9);

// DOT flag in the Special column: the route's vehicle (or, with no van yet, its type) is a
// box truck or step van.
function markDot(rows) {
  for (const r of rows) {
    const cls = r.vanVehicle ? r.vanVehicle.cls : r.vanClass;
    r.dot = DOT_CLASSES.has(cls);
    r.kf = [r.winterArea ? '❄' : '', r.far ? '🛣️' : '', r.dot ? 'DOT' : ''].filter(Boolean).join(' ');
  }
}

// ---------- van locks: Cycle 0 + AMXL, and Cycle 1 ----------
// The sheet is built twice a day: early for Cycle 0, then again hours later once Cycle 1 is
// numbered. By then the C0 and AMXL (XL route) drivers have their vans, so those van numbers
// are saved per date and later runs keep them (never handing them to another route).
// Cycle 0 + AMXL lock on their own the first time they're planned. Unlocking them plans every
// C0 / AMXL van from scratch without saving; "Lock Cycle 0 + AMXL to these vans" then makes
// that new plan the locked one.
// Cycle 1 is never locked on its own: the early run's Cycle 1 routes aren't real yet. After the
// real Cycle 1 run, "Lock Cycle 1" saves its vans; "Unlock Cycle 1" removes them (for everyone).
// Where it's saved: the VAN LOCKS tab of the drivers Google Sheet, through a small Apps
// Script (apps-script/VanLocks.gs, URL in Settings), so any computer or browser sees the
// same lock; the first van saved for a route wins. This computer also keeps a copy, used
// when the sheet can't be reached or no script URL is set.
// A date's lock: { at, vans: { route: van } (C0 + AMXL), c1: { at, vans } | null }.
const LOCK_KEY = 'brs.vanLocks';
function readLocks() {
  try { return JSON.parse(localStorage.getItem(LOCK_KEY) || '{}') || {}; } catch (e) { return {}; }
}
function writeLocks(all) {
  if (TEST_COPY) return;
  const cutoff = localISO(new Date(Date.now() - 7 * 86400000)); // keep a week
  for (const d of Object.keys(all)) if (d < cutoff) delete all[d];
  localStorage.setItem(LOCK_KEY, JSON.stringify(all));
}
// The date to lock; '' when the loaded files are for another day than the one selected.
function lockDate() {
  const d = $('date').value;
  if (!d || (state.schedule && state.schedule.date && state.schedule.date !== d)) return '';
  return d;
}
// The shared lock for the date: { date, lock, v, loading, error } (v = script version).
state.sharedLock = null;
state.keepC0 = true;
// The local test copy (serve-local.ps1, http://localhost:8765/) never reads or writes the drivers
// sheet (van locks, shared runs) and ignores every lock, so a backtest can't touch the real day.
const TEST_COPY = /^(localhost|127.0.0.1)$/.test(location.hostname);
const sharedOn = () => !TEST_COPY && !!String(settings.lockUrl || '').trim();
const sharedReady = (d) => sharedOn() && state.sharedLock && state.sharedLock.date === d &&
  !state.sharedLock.loading && !state.sharedLock.error;
function currentLock() {
  const d = lockDate();
  if (!d || TEST_COPY) return null;
  return (sharedReady(d) ? state.sharedLock.lock : readLocks()[d]) || null;
}
const hasVans = (g) => !!(g && g.vans && Object.keys(g.vans).length);
const c0Of = (lk) => (lk && lk.at && hasVans(lk) ? lk : null);
const c1Of = (lk) => (lk && hasVans(lk.c1) ? lk.c1 : null);
async function loadSharedLock(date) {
  if (!sharedOn() || !date) { state.sharedLock = null; return; }
  const sl = state.sharedLock = { date, lock: null, v: 0, loading: true, error: null };
  try {
    const res = await fetch(`${settings.lockUrl.trim()}?date=${encodeURIComponent(date)}`);
    const j = await res.json();
    if (!j.ok) throw new Error(j.error || 'script error');
    sl.lock = j.lock;
    sl.v = j.v || 1;
  } catch (e) {
    sl.error = e.message || String(e);
  }
  sl.loading = false;
  if (state.sharedLock === sl) render();
}
async function pushSharedLock(date, vans, replace, group) {
  const sl = state.sharedLock;
  try {
    const res = await fetch(settings.lockUrl.trim(), {
      method: 'POST', // text/plain body: no CORS preflight, which Apps Script can't answer
      body: JSON.stringify({ date, vans, replace: !!replace, group: group || 'C0', at: new Date().toISOString() }),
    });
    const j = await res.json();
    if (!j.ok) throw new Error(j.error || 'script error');
    if (state.sharedLock === sl) { sl.lock = j.lock; sl.v = j.v || 1; }
  } catch (e) {
    if (state.sharedLock === sl) sl.error = 'saving: ' + (e.message || String(e));
  }
  if (state.sharedLock === sl) render();
}
const lockTime = (lk) => new Date(lk.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const lockedKind = (r) => r._tab === 'C0' || r._key.pfx === 'XL';
const c1Kind = (r) => r._tab === 'C1' && !lockedKind(r);
// Stores the date's lock here and shows it right away (the sheet's answer replaces it).
function putLock(d, lk) {
  const all = readLocks();
  all[d] = lk;
  writeLocks(all);
  if (sharedReady(d)) state.sharedLock.lock = lk;
}
// Adds this run's C0 / AMXL vans to the date's lock; routes already locked keep their van.
// With replace, this run's vans become the whole C0 + AMXL lock (Cycle 1's is untouched).
function saveC0Lock(rows, replace) {
  const d = lockDate();
  if (!d) return;
  // Never save before the shared lock has been read: another computer may already have one.
  if (sharedOn() && state.sharedLock && state.sharedLock.date === d && state.sharedLock.loading) return;
  const c0 = rows.filter((r) => lockedKind(r) && r.van);
  if (!c0.length && !replace) return;
  const cur = currentLock();
  const base = replace ? null : c0Of(cur);
  const lk = { at: base ? base.at : new Date().toISOString(), vans: { ...(base ? base.vans : {}) }, c1: (cur && cur.c1) || null };
  const added = {};
  for (const r of c0) if (!(r.cx in lk.vans)) { lk.vans[r.cx] = r.van; added[r.cx] = r.van; }
  if (!Object.keys(added).length && !replace) return;
  const ready = sharedReady(d);
  putLock(d, lk);
  if (ready) pushSharedLock(d, replace ? lk.vans : added, replace, 'C0');
}
// Why Cycle 1 can't be locked or unlocked right now ('' = it can).
function c1LockBlocked() {
  if (!lockDate()) return 'the files loaded are for another day';
  const sl = state.sharedLock;
  if (!sharedOn()) return '';
  if (!sl || sl.loading) return 'still reading the lock from the Google Sheet';
  if (sl.error) return "can't reach the Google Sheet, so other computers wouldn't see it";
  if (sl.v < 2) return 'the VAN LOCKS script in the drivers sheet needs updating first (apps-script/VanLocks.gs)';
  return '';
}
// Lock: the Cycle 1 vans shown now become the date's Cycle 1 lock. Unlock (rows = null): removed.
function setC1Lock(rows) {
  const d = lockDate();
  if (!d || c1LockBlocked()) return;
  const vans = {};
  if (rows) for (const r of rows) if (c1Kind(r) && r.van) vans[r.cx] = r.van;
  const cur = currentLock() || { at: null, vans: {}, c1: null };
  putLock(d, { ...cur, c1: rows ? { at: new Date().toISOString(), vans } : null });
  if (sharedOn()) pushSharedLock(d, vans, true, 'C1');
}

// The two lock switches above the tabs: big and coloured, so it's obvious what's locked.
function renderLockBar() {
  const bar = $('lockBar');
  const rows = state.built ? [...state.built.values()].flat() : [];
  if (!lockDate() || !rows.length) { bar.classList.add('hidden'); return; }
  bar.classList.remove('hidden');
  const cur = currentLock();
  const c0 = c0Of(cur), c1 = c1Of(cur);
  const c0Btn = $('c0Lock'), c1Btn = $('c1Lock');
  if (!state.keepC0) {
    c0Btn.className = 'lock-switch off';
    c0Btn.innerHTML = '🔓 Cycle 0 + AMXL <b>UNLOCKED</b><small>planned from scratch, nothing saved — click to go back to the locked vans</small>';
  } else {
    c0Btn.className = 'lock-switch on';
    c0Btn.innerHTML = c0
      ? `🔒 Cycle 0 + AMXL <b>LOCKED</b><small>since ${esc(lockTime(c0))} — click to unlock and plan from scratch</small>`
      : '🔒 Cycle 0 + AMXL <b>LOCKED</b><small>locks on its own on this run</small>';
  }
  const c1Rows = rows.filter(c1Kind);
  const blocked = c1LockBlocked();
  if (c1) {
    c1Btn.className = 'lock-switch on';
    c1Btn.innerHTML = `🔒 Cycle 1 <b>LOCKED</b><small>${Object.keys(c1.vans).length} vans since ${esc(lockTime(c1))} — click to unlock</small>`;
  } else {
    c1Btn.className = 'lock-switch off';
    c1Btn.innerHTML = `🔓 Cycle 1 <b>UNLOCKED</b><small>${c1Rows.length ? 'vans re-planned every run — click to lock after the real Cycle 1 run' : 'no Cycle 1 routes in this run yet'}</small>`;
  }
  const size = state.vanMode === 'size';
  $('sizeMode').checked = size;
  $('sizeModeWrap').className = 'mode-switch' + (size ? ' on' : '');
  $('sizeModeNote').textContent = size
    ? 'ticked: the biggest routes (cubic feet of packages) get the biggest vans the driver may drive'
    : 'unticked: vans follow each route\'s service type';
  c1Btn.disabled = !!blocked || (!c1 && !c1Rows.some((r) => r.van));
  c1Btn.title = blocked ? `Can't change the Cycle 1 lock: ${blocked}.` : c1
    ? 'Unlock Cycle 1: its vans are planned from scratch again, on every computer.'
    : 'Lock Cycle 1: the Cycle 1 vans shown now are kept on every later run today, on every computer.';
}

// Fills r.van / r.vanNote on every row; returns messages for the page.
function assignVehicles(rows) {
  const msgs = [];
  state.spareVans = null;
  for (const r of rows) { r.van = ''; r.vanNote = ''; r.vanFlag = ''; r.noChains = false; r.vanSub = ''; r.locked = false; r.lockedFrom = null; r.lockRenamed = ''; r.vanClass = routeVanClass(r.stc, r.cx); }
  markDot(rows);
  const keep = state.keepC0;
  const cur = currentLock();
  const c0Lock = keep ? c0Of(cur) : null;
  const c1Lock = c1Of(cur);
  // Every locked van for the date: route -> { id, from (its lock), what }. C0 + AMXL first.
  const lockedVans = new Map();
  if (c0Lock) for (const [cx, id] of Object.entries(c0Lock.vans)) lockedVans.set(cx, { id, from: c0Lock, what: 'C0 / AMXL' });
  if (c1Lock) for (const [cx, id] of Object.entries(c1Lock.vans)) if (!lockedVans.has(cx)) lockedVans.set(cx, { id, from: c1Lock, what: 'Cycle 1' });
  const sl = state.sharedLock;
  if (sharedOn() && sl && sl.date === lockDate()) {
    if (sl.loading) msgs.push(['', '🔒 Reading the locked vans from the Google Sheet…']);
    else if (sl.error) msgs.push(['alert', `<b>⚠ Couldn't reach the shared van lock in the Google Sheet</b> (${esc(sl.error)}): using this computer's copy only. If the other run was on another computer, its locked C0 / AMXL / Cycle 1 vans are not protected — pull again in a minute.`]);
  }
  if (!keep && c0Of(cur)) {
    msgs.push(['alert', `<b>🔓 C0 + AMXL vans planned from scratch</b>: they may not match what C0 and AMXL drivers already have (locked at ${esc(lockTime(c0Of(cur)))}). ` +
      'Nothing is saved. Click <i>Cycle 0 + AMXL UNLOCKED</i> to go back to the locked vans' + (state.vehicles ? ', or use these new vans instead: <button class="banner-btn" data-act="relock">🔒 Lock these new C0 + AMXL vans</button>' : '.')]);
  }
  if (!state.vehicles && lockedVans.size) {
    // No fleet list this time, but the locked vans are still known.
    for (const r of rows) {
      const lk = lockedVans.get(r.cx);
      if (lk) { r.van = lk.id; r.locked = true; r.vanNote = `${lk.id}: ${lk.what} van locked at ${lockTime(lk.from)}`; }
    }
  }
  if (!state.vehicles) {
    if (state.vehicleError) msgs.push(['alert', `<b>⚠ No vans assigned:</b> couldn't get the fleet list from Cortex (${esc(state.vehicleError)}).`]);
    else if (state.routes) {
      const ext = document.documentElement.dataset.brsExtension;
      const old = ext && ext.split('.').map(Number).reduce((a, n, i) => a || (n !== [2, 1, 0][i] ? (n < [2, 1, 0][i] ? 1 : -1) : 0), 0) === 1;
      msgs.push(old
        ? ['alert', `<b>⚠ Van assignment unavailable: the Chrome extension is version ${esc(ext)}</b>, and the fleet list needs 2.1.0 or later. Update it in chrome://extensions (Reload, or Load unpacked from the extension folder), then pull again.`]
        : ['warn', 'Van assignment unavailable: the fleet list only comes with an automatic pull from Cortex (the extension, version 2.1.0 or later).']);
    }
    return msgs;
  }
  const all = state.vehicles.filter((v) => v.id);
  // The same van number listed twice (e.g. 309W and 309WR) is one vehicle: only one copy is
  // planned. An operational copy wins; between two, the R (rescue / sweep) one, so it's held back.
  const isOpV = (v) => v.status === 'ACTIVE' && v.operational === 'OPERATIONAL';
  const oneEach = new Map();
  for (const v of all) {
    const k = vanKey(v.id), o = oneEach.get(k);
    if (!o || (isOpV(v) && !isOpV(o)) || (isOpV(v) === isOpV(o) && isRescue(v.id) && !isRescue(o.id))) oneEach.set(k, v);
  }
  const dupNums = [...new Set(all.map((v) => vanKey(v.id)))].filter((k) => all.filter((v) => vanKey(v.id) === k).length > 1);
  if (dupNums.length) msgs.push(['warn', `Same van number listed more than once in the fleet list, used as one van: ${dupNums.map((k) => all.filter((v) => vanKey(v.id) === k).map((v) => esc(v.id)).join(' = ')).join('; ')}`]);
  const fleet = [...oneEach.values()]
    .filter(isOpV)
    .map((v) => ({ ...v, cls: vehicleClass(v.serviceType), winter: /wr?$/i.test(v.id), rescue: isRescue(v.id), taken: false }))
    .sort((a, b) => vanNum(a.id) - vanNum(b.id) || a.id.localeCompare(b.id));
  // Rescue / sweep (R) vans stay out of every normal pass; see the last resort below.
  const pool = fleet.filter((v) => !v.rescue);
  const rescue = fleet.filter((v) => v.rescue);
  const grounded = [...oneEach.values()].filter((v) => v.operational !== 'OPERATIONAL').length;

  const smallOk = (r) => r.estMiles == null || r.estMiles < Number(settings.smallVanMiles);
  // W vans in the 300s go out first, before the lower-numbered W vans (018W, ...).
  const w300 = (v) => (v.winter && vanNum(v.id) >= 300 && vanNum(v.id) < 400 ? 0 : 1);
  const winterPool = [...pool].sort((a, b) => w300(a) - w300(b));
  // DOT vehicles (step vans, box trucks) only ever go to a route whose drivers are all marked
  // qualified (SV / XL) in the DRIVERS tab; no driver yet, or not in the tab, = not qualified.
  const qualOk = (r, cls) => !VAN_QUAL[cls] || (!!state.driverQuals && !!r.matched && !!r.drivers && r.drivers.length > 0 &&
    r.drivers.every((d) => (state.driverQuals.get(d) || new Set()).has(VAN_QUAL[cls])));
  // Why a route's drivers can't have a DOT vehicle of this class.
  const whoNotQual = (r, cls = r.vanClass) => {
    const q = VAN_QUAL[cls];
    if (!state.driverQuals) return 'the DRIVERS tab couldn\'t be read';
    if (!r.drivers || !r.drivers.length) return r.driver ? `${r.driver} isn't in the DRIVERS tab` : 'no driver on it yet';
    if (!r.matched) return `${r.driver} isn't fully matched in the DRIVERS tab`;
    const miss = r.drivers.filter((d) => !(state.driverQuals.get(d) || new Set()).has(q));
    return `${miss.join(', ')} ${miss.length === 1 ? 'isn\'t' : 'aren\'t'} marked ${q} in the DRIVERS tab`;
  };
  const pick = (classes, ok, r, from = pool) => {
    for (const c of classes) {
      if (c === 'SMALL' && r && !smallOk(r)) continue; // keep small vans on short routes
      if (r && !qualOk(r, c)) continue;
      const v = from.find((x) => !x.taken && x.cls === c && ok(x));
      if (v) return v;
    }
    return null;
  };
  const give = (r, v, sub) => {
    v.taken = true;
    r.van = v.id;
    r.vanVehicle = v;
    if (sub) r.vanSub = sub;
  };
  // Locked vans (C0 / AMXL, then Cycle 1) go back on their routes before anything else is
  // planned, and are never handed to another route, even when that route has since been cancelled.
  const held = [], lockGone = [], lockDup = [];
  const lockedN = { 'C0 / AMXL': 0, 'Cycle 1': 0 };
  if (lockedVans.size) {
    const byCx = new Map(rows.map((r) => [r.cx, r]));
    for (const [cx, lk] of lockedVans) {
      const id = lk.id;
      // Matched by van number, so a van renamed since the lock (309W -> 309WR) is still this one.
      const v = fleet.find((x) => vanKey(x.id) === vanKey(id));
      const r = byCx.get(cx);
      if (!r) { if (v) v.taken = true; held.push(`${cx} ${id}`); continue; }
      if (v && v.taken) { r.van = id; r.vanVehicle = { ...v, id }; r.vanFlag = 'warn'; lockDup.push(`${cx} ${id}`); }
      else if (v) { give(r, v); if (v.id !== id) r.lockRenamed = id; }
      else {
        // Grounded or gone from the fleet list since: the driver still has the van.
        const raw = all.find((x) => vanKey(x.id) === vanKey(id));
        r.van = id;
        r.vanVehicle = {
          id, cls: raw ? vehicleClass(raw.serviceType) : '', serviceType: raw ? raw.serviceType : '',
          make: raw ? raw.make : '', model: raw ? raw.model : '', winter: /wr?$/i.test(id),
          gone: raw ? 'now shows grounded / out of service' : 'is no longer in the fleet list',
        };
        lockGone.push(`${cx} ${id}`);
      }
      r.locked = true;
      r.lockedFrom = lk;
      lockedN[lk.what]++;
    }
  }
  const exact = (r) => [r.vanClass];
  const up = (r) => VAN_FALLBACK[r.vanClass] || [];
  const need = rows.filter((r) => r.vanClass);
  // Winter routes first, so they get the W vans.
  // Then the biggest routes first (cubic feet of packages; package count when the pull has no
  // package sizes), so if a size runs out it's the small routes left over (they go in smaller
  // vans below). A route with no package count is treated as big.
  const vol = need.length > 0 && need.every((r) => r.cuft != null);
  const sizeBy = vol ? 'ft³' : 'packages';
  const size = (r) => (vol ? r.cuft : pkgCount(r));
  const sizeTxt = (r) => (vol ? `${r.cuft} ft³` : `${r.packages === '' ? '?' : r.packages} pkgs`);
  const open = () => need.filter((r) => !r.van).sort((a, b) =>
    (b.winterArea ? 1 : 0) - (a.winterArea ? 1 : 0) || size(b) - size(a) || pkgCount(b) - pkgCount(a));
  const isW = (v) => v.winter, notW = (v) => !v.winter, any = () => true;
  const sizeMode = state.vanMode === 'size';
  // Spare step vans stay near the station (stepVanMiles) or Grants Pass (gpStepMiles), going
  // by the route's stop center; only when no route there can take one do they go anywhere.
  const stepLeft = () => pool.some((v) => !v.taken && v.cls === 'STEP');
  const stepArea = (r) => {
    const c = r.center;
    if (!c) return '';
    if (milesBetween(STATION, c) <= Number(settings.stepVanMiles)) return 'station';
    if (milesBetween(GRANTS_PASS, c) <= Number(settings.gpStepMiles)) return 'Grants Pass';
    return '';
  };
  // "Biggest van → biggest route" (the switch above the tabs): service types are set aside,
  // except that AMXL routes keep their box trucks. Routes are ranked by the cubic feet of
  // their packages (by package count when a route has no sizes), and each takes the biggest
  // van left that it may use: step vans only with SV drivers, on the biggest routes near the
  // station or Grants Pass first; small vans only on short routes; W vans kept for the winter
  // routes, which pick first.
  const sizeRank = new Map();
  if (sizeMode) {
    need.filter((r) => r.vanClass !== 'BOX').sort((a, b) => size(b) - size(a) || pkgCount(b) - pkgCount(a))
      .forEach((r, i) => sizeRank.set(r, i + 1));
    const bySize = (list) => list.sort((a, b) => sizeRank.get(a) - sizeRank.get(b));
    for (const r of open().filter((x) => x.vanClass === 'BOX')) { const v = pick(['BOX'], any, r); if (v) give(r, v); }
    for (const r of bySize(open().filter((x) => x.winterArea && sizeRank.has(x)))) { const v = pick(BIG_ORDER, isW, r, winterPool); if (v) give(r, v, 'big'); }
    // Step vans: the biggest non-winter routes near the station / Grants Pass with SV drivers,
    // then (only if some are still spare) the biggest SV routes anywhere.
    [(r) => stepArea(r), () => true].forEach((ok, tier) => {
      for (const r of bySize(open().filter((x) => sizeRank.has(x) && !x.winterArea && ok(x)))) {
        if (!stepLeft()) return;
        const v = pick(['STEP'], any, r);
        if (v) { give(r, v, 'big'); r.stepArea = stepArea(r); r.stepTier = tier; }
      }
    });
    for (const r of bySize(open().filter((x) => sizeRank.has(x)))) {
      let v = null;
      for (const c of BIG_ORDER.slice(1)) { v = pick([c], notW, r) || pick([c], any, r); if (v) break; }
      if (v) give(r, v, 'big');
    }
  }
  if (!sizeMode) {
  for (const r of open().filter((x) => x.winterArea)) { const v = pick(exact(r), isW, r, winterPool); if (v) give(r, v); }
  for (const r of open().filter((x) => x.winterArea)) { const v = pick(up(r), isW, r, winterPool); if (v) give(r, v, 'winter'); }
  // Step vans hold the most, so none sit spare: step-van routes get theirs first (SV
  // drivers only, biggest routes first). Any left over go to the biggest standard-van routes
  // whose drivers are all SV (most cubic feet first, never winter routes):
  //   1. near the station (stepVanMiles) or Grants Pass (gpStepMiles)
  //   2. anywhere else
  // A step van is never given to a driver who isn't SV; it stays spare instead.
  for (const r of open().filter((x) => x.vanClass === 'STEP')) { const v = pick(['STEP'], any, r); if (v) give(r, v); }
  // A step-van route whose driver isn't SV gets the next biggest van instead (CDV 16, 14, ...).
  for (const r of open().filter((x) => x.vanClass === 'STEP' && !qualOk(x, 'STEP'))) {
    let v = null;
    for (const c of BIG_ORDER.slice(1)) { v = pick([c], notW, r) || pick([c], any, r); if (v) break; }
    if (v) give(r, v, 'notSV');
  }
  const tiers = [(r) => stepArea(r) && qualOk(r, 'STEP'), (r) => qualOk(r, 'STEP')];
  tiers.forEach((ok, tier) => {
    if (!stepLeft()) return;
    const cand = open()
      .filter((r) => VAN_SIZE[r.vanClass] && !r.winterArea && (vol || typeof r.packages === 'number') && ok(r))
      .sort((a, b) => size(b) - size(a) || pkgCount(b) - pkgCount(a));
    for (const r of cand) {
      const v = pick(['STEP'], any, r);
      if (!v) break;
      give(r, v, 'step');
      r.stepArea = stepArea(r);
      r.stepTier = tier;
    }
  });
  // Everyone else: right type, keeping W vans for last; then the next size up.
  for (const r of open()) { const v = pick(exact(r), notW, r) || pick(exact(r), any, r); if (v) give(r, v); }
  for (const r of open()) { const v = pick(up(r), notW, r) || pick(up(r), any, r); if (v) give(r, v, r.vanClass === 'SMALL' && !smallOk(r) ? 'far' : 'size'); }
  // Still short (e.g. not enough Extra Large vans): the spare smaller vans go to the routes
  // with the fewest packages, the smallest route in the smallest van. When there are more
  // spares than routes, the biggest spares are used.
  const shortRows = open().filter((r) => VAN_SIZE[r.vanClass]).sort((a, b) => pkgCount(a) - pkgCount(b));
  if (shortRows.length) {
    const top = Math.max(...shortRows.map((r) => VAN_SIZE[r.vanClass]));
    const spares = pool.filter((v) => !v.taken && VAN_SIZE[v.cls] && VAN_SIZE[v.cls] < top)
      .sort((a, b) => VAN_SIZE[b.cls] - VAN_SIZE[a.cls] || (a.winter ? 1 : 0) - (b.winter ? 1 : 0) || vanNum(a.id) - vanNum(b.id));
    const chosen = spares.slice(0, shortRows.length).reverse(); // smallest first
    for (const r of shortRows) {
      const i = chosen.findIndex((v) => VAN_SIZE[v.cls] < VAN_SIZE[r.vanClass] && (v.cls !== 'SMALL' || smallOk(r)));
      if (i >= 0) give(r, chosen.splice(i, 1)[0], 'down');
    }
  }
  // A far route still without a van, while a small van sits spare: a nearby route of the
  // same type (fewest packages, not a winter route) moves into the small van and hands
  // its van over.
  for (const r of open().filter((x) => VAN_SIZE[x.vanClass] > 1 && !smallOk(x))) {
    const small = pool.find((v) => !v.taken && v.cls === 'SMALL');
    if (!small) break;
    const q = rows
      .filter((x) => x.vanVehicle && !x.vanSub && !x.locked && x.vanClass === r.vanClass && smallOk(x) && !x.winterArea)
      .sort((a, b) => pkgCount(a) - pkgCount(b))[0];
    if (!q) continue;
    const v = q.vanVehicle;
    r.van = v.id;
    r.vanVehicle = v;
    give(q, small, 'down');
  }
  } // end of the service-type plan
  // Last resort: a long small-van route with nothing else left still gets a small van.
  for (const r of open().filter((x) => x.vanClass === 'SMALL')) { const v = pick(['SMALL'], any); if (v) give(r, v, 'farSmall'); }
  // Very last resort: a rescue / sweep (R) van of the right type, else the next size up,
  // else a smaller standard van (W ones to winter routes first). Always flagged.
  for (const r of open()) {
    const smaller = VAN_SIZE[r.vanClass] ? Object.keys(VAN_SIZE).filter((c) => VAN_SIZE[c] < VAN_SIZE[r.vanClass]).reverse() : [];
    let v = null;
    for (const c of [r.vanClass, ...(VAN_FALLBACK[r.vanClass] || []), ...smaller]) {
      if (!qualOk(r, c)) continue;
      const free = rescue.filter((x) => !x.taken && x.cls === c);
      v = (r.winterArea && free.find((x) => x.winter)) || free.find((x) => !x.winter) || free[0];
      if (v) break;
    }
    if (v) { give(r, v); r.rescueVan = true; }
  }
  markDot(rows);

  const noType = [], rescueUsed = [], short = new Map(), subs = [], downs = [], farUps = [], longSmall = [], noChains = [], qual = [], stepUps = [];
  for (const r of rows) {
    const notes = [];
    const v = r.vanVehicle;
    if (!r.vanClass) {
      noType.push(r.cx);
      r.vanFlag = 'none';
      notes.push(`Unknown vehicle type for "${r.stc || 'no service type'}"`);
    } else if (!v) {
      r.vanFlag = 'none';
      if (DOT_CLASSES.has(r.vanClass) && !qualOk(r, r.vanClass)) {
        notes.push(`Calls for ${anVan(r.vanClass)}, but ${whoNotQual(r)}: no van given`);
      } else {
        short.set(r.vanClass, [...(short.get(r.vanClass) || []), r.cx]);
        notes.push(`No operational ${VAN_NAMES[r.vanClass]} left`);
      }
    } else {
      notes.push(`${v.id}: ${VAN_NAMES[v.cls] || v.serviceType}${v.winter ? ', winter equipped (W)' : ''} — ${v.make || ''} ${v.model || ''}`.trim());
      if (r.locked) notes.push(`🔒 Locked ${r.lockedFrom.what} van: kept from the ${lockTime(r.lockedFrom.from)} lock` +
        (r.lockRenamed ? ` (locked as ${r.lockRenamed}; same van number, now listed as ${v.id})` : ''));
      if (v.gone) { r.vanFlag = 'warn'; notes.push(`This van ${v.gone} in Cortex`); }
      if (r.rescueVan) {
        rescueUsed.push(`${r.cx} ${v.id}${v.cls !== r.vanClass ? ` (${VAN_NAMES[v.cls]} for ${VAN_NAMES[r.vanClass]})` : ''}`);
        notes.push('Rescue / sweep van (R): used only because no other van was left');
      }
      if (r.vanSub === 'big') {
        const rank = sizeRank.get(r);
        notes.push(`Biggest van → biggest route: #${rank} of ${sizeRank.size} by ${sizeBy === 'ft³' ? `cubic feet (${r.cuft} ft³)` : `packages (${r.packages === '' ? '?' : r.packages})`}` +
          (v.cls === 'STEP' ? `; step van, driver SV, ${r.stepArea === 'station' ? 'near the station' : r.stepArea ? `near ${r.stepArea}` : 'no SV route left near the station or Grants Pass'}` : '') +
          (v.cls !== r.vanClass ? `; its service type calls for ${anVan(r.vanClass)}` : ''));
      } else if (r.vanSub === 'notSV') {
        r.vanFlag = 'sub';
        notes.push(`Calls for a step van, but ${whoNotQual(r, 'STEP')}, so the next biggest van`);
      } else if (r.vanSub === 'step') {
        const where = r.stepArea === 'station' ? 'near the station' : r.stepArea ? `near ${r.stepArea}` : 'outside the step van areas';
        stepUps.push(`${r.cx} ${v.id} (${sizeTxt(r)}, ${where})`);
        notes.push(`Spare step van on one of the biggest routes ${where} (${sizeTxt(r)}), driver SV` +
          (r.stepTier === 0 ? '' : '; no route near the station or Grants Pass left with an SV driver'));
        if (r.stepTier === 1) r.vanFlag = 'sub';
      } else if (r.vanSub) {
        if (r.vanSub === 'farSmall') { r.vanFlag = 'warn'; longSmall.push(`${r.cx} ${v.id} (~${r.estMiles} mi)`); }
        else (r.vanSub === 'down' ? downs : r.vanSub === 'far' ? farUps : subs).push(`${r.cx} ${v.id} (${VAN_NAMES[v.cls]} for ${VAN_NAMES[r.vanClass]}${r.vanSub === 'down' ? ', ' + (r.packages === '' ? '? pkgs' : r.packages + ' pkgs') : ''})`);
        r.vanFlag = 'sub';
        notes.push(r.vanSub === 'winter'
          ? `Route calls for ${anVan(r.vanClass)}, but there is no winter-equipped one, so a bigger W van (chains)`
          : r.vanSub === 'far'
            ? `Small van route, but about ${r.estMiles} mi for the day (small vans are kept for routes under ${settings.smallVanMiles} mi), so a bigger van`
          : r.vanSub === 'farSmall'
            ? `About ${r.estMiles} mi for the day (over ${settings.smallVanMiles}), but no bigger van was left`
          : r.vanSub === 'down'
            ? `Route calls for ${anVan(r.vanClass)}; none left, so a smaller van (${r.packages === '' ? 'packages unknown' : r.packages + ' packages'}, one of the smallest routes)`
            : `Route calls for ${anVan(r.vanClass)}; none left, so the next size up`);
      }
      if (r.winterArea && !v.winter) {
        noChains.push(`${r.cx} (${v.id})`);
        r.vanFlag = 'warn';
        r.noChains = true;
        notes.push('Winter route but no winter-equipped (W) van was left of this type');
      }
      const need = VAN_QUAL[v.cls];
      if (need && state.driverQuals) {
        const missing = (r.drivers || []).filter((d) => !(state.driverQuals.get(d) || new Set()).has(need));
        if (missing.length) {
          qual.push(`${r.cx} ${v.id}: ${missing.join(', ')}`);
          r.vanFlag = 'warn';
          notes.push(`${missing.join(', ')} not marked ${need} in the DRIVERS tab`);
        }
      }
    }
    if (r.rescueVan) r.vanFlag = 'warn';
    // The STC column shows the vehicle actually on the route (e.g. SV for a spare step van
    // on an XL route), not just what the route called for.
    if (v && STC_ABBR[v.cls]) { r.stcAbbr = STC_ABBR[v.cls]; r.stcColor = clsColor(v.cls); }
    r.vanNote = notes.join(' · ');
    delete r.vanVehicle;
  }

  // Red banner: DOT vehicles (step vans, box trucks) that couldn't go out for lack of
  // qualified drivers. In the size plan a step-van service type doesn't ask for one, so only
  // box-truck (AMXL) routes count there; spare step vans always do.
  const dotRoutes = rows.filter((r) => DOT_CLASSES.has(r.vanClass) && !r.locked && !qualOk(r, r.vanClass) &&
    (!sizeMode || r.vanClass === 'BOX'));
  const spareStep = pool.filter((v) => !v.taken && v.cls === 'STEP');
  const dotMsg = (dotRoutes.length || spareStep.length) ? ['dot',
    '<b>🚫 Not enough qualified drivers to be assigned the DOT vans.</b> ' +
    'A step van or box truck only ever goes to drivers marked SV (step van) or XL (box truck) in the DRIVERS tab; no one else was given one.' +
    (dotRoutes.length ? `<br>Routes that call for one: <span class="routes">${dotRoutes.map((r) =>
      `${esc(r.cx)} → ${r.van ? esc(r.van) : 'no van'}`).join(', ')}</span> (${dotRoutes.map((r) => `${esc(r.cx)}: ${esc(whoNotQual(r))}`).join('; ')})` : '') +
    (spareStep.length ? `<br>Step van${spareStep.length === 1 ? '' : 's'} left unused (no SV driver left on a route that could take ${spareStep.length === 1 ? 'it' : 'them'}): <span class="routes">${spareStep.map((v) => esc(v.id)).join(', ')}</span>` : '')] : null;
  const assigned = rows.filter((r) => r.van).length;
  state.spareVans = fleet.filter((v) => !v.taken).map((v) => ({
    van: v.id,
    stc: STC_ABBR[v.cls] || prettyServiceType(v.serviceType),
    stcColor: clsColor(v.cls),
    type: VAN_NAMES[v.cls] || prettyServiceType(v.serviceType),
    special: [v.rescue ? 'R' : '', v.winter ? '❄' : '', DOT_CLASSES.has(v.cls) ? 'DOT' : ''].filter(Boolean).join(' '),
    vehicle: [v.make, v.model].filter(Boolean).join(' '),
    dot: DOT_CLASSES.has(v.cls), winter: v.winter, rescue: v.rescue,
  }));
  const spare = new Map();
  for (const v of pool) if (!v.taken) spare.set(v.cls, (spare.get(v.cls) || 0) + 1);
  const rescueLeft = rescue.filter((v) => !v.taken).length;
  if (rescueLeft) spare.set('RESCUE', rescueLeft);
  const spareTxt = [...spare].map(([c, n]) => `${c === 'RESCUE' ? 'Rescue / sweep (R)' : VAN_NAMES[c] || 'Other'} ${n}`).join(', ') + ' — see the Extra vans tab';
  msgs.push(['', `🚐 Vans: ${assigned} of ${rows.length} routes assigned from ${pool.length} operational vehicles (${rescue.length ? rescue.length + ' rescue / sweep R vans held back; ' : ''}${grounded} grounded or out of service not used).` +
    (spareTxt ? ` Spare: ${spareTxt}.` : ' No spares left.')]);
  const n0 = lockedN['C0 / AMXL'], n1 = lockedN['Cycle 1'];
  if (n0) msgs.push(['', `🔒 ${n0} C0 / AMXL van${n0 === 1 ? '' : 's'} kept from the ${lockTime(c0Lock)} lock.`]);
  if (n1) msgs.push(['', `🔒 ${n1} Cycle 1 van${n1 === 1 ? '' : 's'} kept from the ${lockTime(c1Lock)} lock.`]);
  if (lockGone.length) msgs.push(['alert', `<b>⚠ Locked van now grounded or out of the fleet list</b> (kept on the route, check it): <span class="routes">${lockGone.map(esc).join(', ')}</span>`]);
  if (lockDup.length) msgs.push(['alert', `<b>⚠ Same van number locked on two routes</b> (check which driver really has it): <span class="routes">${lockDup.map(esc).join(', ')}</span>`]);
  if (held.length) msgs.push(['warn', `Locked van${held.length === 1 ? '' : 's'} held back: the route is no longer in Cortex, so the van isn't given to anyone else: ${held.join(', ')}`]);
  if (keep) saveC0Lock(rows);
  if (short.size) {
    msgs.push(['alert', `<b>⚠ Not enough operational vans</b> — no van assigned: ` +
      [...short].map(([c, rs]) => `<b>${esc(VAN_NAMES[c])}:</b> <span class="routes">${rs.map(esc).join(', ')}</span>`).join(' &nbsp;·&nbsp; ')]);
  }
  if (rescueUsed.length) msgs.push(['alert', `<b>⚠ Rescue / sweep (R) van put on a route</b> — no other van was left: <span class="routes">${rescueUsed.map(esc).join('; ')}</span>`]);
  if (noChains.length) msgs.push(['alert', `<b>❄ Winter route${noChains.length === 1 ? '' : 's'} without a W (chains) van:</b> <span class="routes">${noChains.map(esc).join(', ')}</span>`]);
  if (qual.length) msgs.push(['alert', `<b>⚠ Driver not qualified for the vehicle</b> (step van needs SV, box truck needs XL in the DRIVERS tab): <span class="routes">${qual.map(esc).join('; ')}</span>`]);
  if (stepUps.length) msgs.push(['', `Spare step vans on the biggest routes (by ${sizeBy === 'ft³' ? 'cubic feet' : 'package count'}) within ${settings.stepVanMiles} mi of the station or ${settings.gpStepMiles} mi of Grants Pass (SV drivers only): ${stepUps.join('; ')}`]);
  if (!state.centroids && stepUps.length) msgs.push(['warn', 'Without route locations, spare step vans went to the biggest routes anywhere.']);
  if (subs.length) msgs.push(['warn', `Bigger van used (the right size ran out, or a winter route needed a W van): ${subs.join('; ')}`]);
  if (farUps.length) msgs.push(['', `Small-van routes over ~${settings.smallVanMiles} mi given a bigger van (estimated miles): ${farUps.join('; ')}`]);
  if (longSmall.length) msgs.push(['warn', `Small van on a long route (no bigger van left): ${longSmall.join('; ')}`]);
  if (downs.length) msgs.push(['warn', `Smaller van used (not enough of the right size; given to the routes with the fewest packages): ${downs.join('; ')}`]);
  if (noType.length) msgs.push(['warn', `Couldn't tell the vehicle type for: ${noType.join(', ')} (no van assigned)`]);
  if (!state.centroids && rows.some((r) => r.van)) msgs.push(['warn', 'Without route locations, W (chains) vans were not reserved for winter routes.']);
  if (sizeMode) {
    msgs.push(['', `📦 Van plan: biggest van → biggest route, by ${sizeBy === 'ft³' ? 'cubic feet of packages' : 'package count (no package sizes in this pull)'}; ` +
      'service types set aside, except AMXL routes keep box trucks. Untick "Biggest van → biggest route" above the tabs to follow the service types again.']);
  }
  if (dotMsg) msgs.unshift(dotMsg);
  return msgs;
}

// Total routes, broken down by route type (CX, TX, AX, MRA, XL, ...).
function renderTotals(cycles, pending, dspInit) {
  const all = [...cycles.values()].flat();
  const byType = new Map();
  for (const r of all) {
    const t = r._key.pfx || 'Other';
    byType.set(t, (byType.get(t) || 0) + 1);
  }
  const types = [...byType].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  // Recap: C0 / C1 by tab, AMXL by route code (XL...), which Cortex puts in its own cycle.
  const recap = [
    ['Cycle 0', (cycles.get('C0') || []).length],
    ['Cycle 1', (cycles.get('C1') || []).length],
    ['AMXL', all.filter((r) => r._key.pfx === 'XL').length],
  ];
  let html = `<span class="grand">Total routes <span class="dash">-</span> ${all.length}</span>` +
    recap.map(([t, n]) => `<span class="recap"><b>${t}</b> <span class="dash">-</span> ${n}</span>`).join('') +
    '<span class="sep"></span>' +
    types.map(([t, n]) => `<span class="type"><b>${esc(t)}</b> <span class="dash">-</span> ${n}</span>`).join('');
  const waiting = [...(pending || new Map())].reduce((s, [, n]) => s + n, 0);
  if (waiting) {
    const detail = [...pending].map(([label, n]) => `${label} ${n}`).join(', ');
    html += `<span class="check" title="Listed in Cortex with no route number and not DSP initiated: possibly a reduction or an error. Check these in Cortex.">⚠ +${waiting} possible error / reduction — check (${esc(detail)})</span>`;
  }
  if (dspInit) html += `<span class="pending" title="Marked DSP initiated in Cortex, no route number">+ ${dspInit} DSP initiated</span>`;
  $('totals').innerHTML = html;
}

// ---------- render ----------
const COLS = [
  ['STC', 'stcAbbr'], ['Van', 'van'], ['Driver', 'driver'], ['CX', 'cx'], ['Staging', 'staging'], ['Leave Lot', 'leave'],
  ['Packages', 'packages'], ['Duration', 'duration'], ['Special', 'kf'],
];
// Extra vans tab: operational vehicles no route got. Same layout as the route tabs:
// STC, Van, the six route columns left blank, Special.
const SPARE_TAB = 'Extra vans';
const SPARE_KEYS = { stcAbbr: 'stc', van: 'van', kf: 'special' };
const SPARE_COLS = COLS.map(([h, k]) => [h, SPARE_KEYS[k] || '']);
// Phone numbers tab (after the Final check): every route in Cortex at that moment, whether or
// not it's on the sheet, with its driver's phone. Click the CX header to reverse the order.
const PHONE_TAB = 'Phone numbers';
const PHONE_TAB_COLS = [['CX', 'cx'], ['Phone', 'phone']];
state.phoneDesc = false;
// Match my sheet: the route log's CX column pasted in (any order, blank rows kept) comes back
// as the phone numbers in that same order, one per line, to paste down its Phone column as
// plain values. Spaces / dashes / capitals don't matter ("MRA 2" = "mra2").
state.matchText = '';
const cxKey = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
function matchPhones(text) {
  const byKey = new Map(phoneTabRows().map((r) => [cxKey(r.cx), r]));
  const lines = String(text || '').replace(/\r/g, '').replace(/\n+$/, '').split('\n');
  return lines.map((line) => {
    const cx = line.split('\t')[0].trim();
    const hit = cx ? byKey.get(cxKey(cx)) : null;
    return { cx, phone: hit ? hit.phone : '', found: !!hit, who: hit ? hit.who : '', other: !!(hit && hit.other) };
  });
}
function showMatch() {
  const text = state.matchText || '';
  const out = $('matchPreview'), btn = $('matchCopy'), st = $('matchStatus');
  if (!text.trim()) {
    out.innerHTML = '<p class="status">The phone numbers show here in the same order, ready to paste down the Phone column (as plain values, so each day stays as it was).</p>';
    btn.disabled = true; st.textContent = '';
    return;
  }
  const m = matchPhones(text);
  const filled = m.filter((x) => x.cx);
  const miss = filled.filter((x) => !x.found);
  out.innerHTML = '<table class="sheet phones"><thead><tr><th>Your CX</th><th>Phone</th></tr></thead><tbody>' +
    m.map((x) => `<tr><td class="c">${esc(x.cx)}</td><td class="phone${(x.cx && !x.found) || x.other ? ' van-warn' : /\?/.test(x.phone) ? ' van-sub' : ''}"` +
      `${x.who ? ` title="${esc(x.who)}"` : x.cx && !x.found ? ' title="Not in Cortex at the Final check: left blank"' : ''}>${esc(x.phone)}</td></tr>`).join('') +
    '</tbody></table>';
  btn.disabled = false;
  st.textContent = `${filled.length - miss.length} of ${filled.length} matched` +
    (miss.length ? ` · not found (left blank): ${miss.map((x) => x.cx).join(', ')}` : '');
}
async function copyMatch() {
  const m = matchPhones(state.matchText);
  try {
    // A driver with no phone yet ('?') is left out, so the pasted cell is blank, not '?'.
    const clean = (p) => p.split(' / ').filter((x) => x && x !== '?').join(' / ');
    await navigator.clipboard.writeText(m.map((x) => clean(x.phone)).join('\n'));
    $('matchStatus').textContent = `Copied ${m.length} lines. Click the Phone cell on the same row as the first CX you copied, and paste.`;
  } catch (e) {
    $('matchStatus').textContent = 'Copy failed: ' + e.message;
  }
}
function phoneTabRows() {
  const ph = phonesFor($('date').value);
  if (!ph) return [];
  const dir = state.phoneDesc ? -1 : 1;
  const line = (t) => `${t.name || 'unknown'}: ${t.phone || 'no phone in Cortex yet'}`;
  return [...ph.routes].filter(([cx]) => !DSP_INIT_RE.test(cx)).map(([cx, list]) => {
    const { t, how, sheet } = mainDriver(cx, list);
    if (!t) return { cx, phone: '', who: 'No driver on this route in Cortex', missing: true, other: false };
    const others = list.filter((x) => x !== t);
    const who = [
      line(t) + (how === 'sheet' ? ' (driver on the sheet)' : how === 'nomatch' ? ` (sheet has ${sheet || 'no driver'}; this is the first driver Cortex lists)` : ' (not on the sheet; first driver Cortex lists)'),
      others.length ? `Rescue / split, not shown: ${others.map(line).join(', ')}` : '',
    ].filter(Boolean).join(' · ');
    return { cx, phone: t.phone || '?', who, missing: !t.phone, other: how === 'nomatch' };
  }).sort((a, b) => natural(a.cx, b.cx) * dir);
}
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ---------- sort ----------
// Display order of each route tab. Saved on this computer; applies to every tab and to
// Copy / CSV / Print / Copy phone numbers. Click a header to sort by it, again to reverse.
const SORT_KEY = 'brs.sort';
const SORTS = {
  staging: { label: 'Staging', col: 'staging' },
  cx: { label: 'Route (CX)', col: 'cx' },
  leave: { label: 'Leave Lot', col: 'leave' },
  packages: { label: 'Packages', col: 'packages' },
  duration: { label: 'Duration', col: 'duration' },
  van: { label: 'Van', col: 'van' },
  stc: { label: 'Service type', col: 'stcAbbr' },
  driver: { label: 'Driver', col: 'driver' },
};
state.sort = (() => {
  try {
    const s = JSON.parse(localStorage.getItem(SORT_KEY) || 'null');
    if (s && SORTS[s.by]) return { by: s.by, desc: !!s.desc };
  } catch (e) { /* default */ }
  return { by: 'staging', desc: false };
})();
function setSort(by, desc) {
  state.sort = { by, desc };
  try { localStorage.setItem(SORT_KEY, JSON.stringify(state.sort)); } catch (e) { /* not kept */ }
  render();
}
const natural = (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
// TX1 < TX2 < TX10: prefix, then number.
const cmpRoute = (a, b) => a._key.pfx.localeCompare(b._key.pfx) || a._key.num - b._key.num || natural(a.cx, b.cx);
// Each key gives [blank?, value...]; blanks always go last, whichever direction.
const SORT_VALUE = {
  staging: (r) => [!r.staging, r.staging || ''],
  cx: () => [false],
  leave: (r) => [!r.leave, r.leave ? parseTimeMinutes(r.leave) : 0],
  packages: (r) => [typeof r.packages !== 'number', +r.packages || 0],
  duration: (r) => [typeof r.duration !== 'number', +r.duration || 0],
  van: (r) => [!r.van, r.van ? vanNum(r.van) : 0, String(r.van || '')],
  stc: (r) => [r._score === 99, r._score, r.stcAbbr || ''],
  driver: (r) => [!r.driver, r.driver || ''],
};
function sortRows(rows) {
  const { by, desc } = state.sort;
  const val = SORT_VALUE[by] || SORT_VALUE.staging;
  const dir = desc ? -1 : 1;
  return [...rows].sort((a, b) => {
    const va = val(a), vb = val(b);
    if (va[0] !== vb[0]) return va[0] ? 1 : -1;
    for (let i = 1; i < va.length; i++) {
      const c = typeof va[i] === 'number' ? va[i] - vb[i] : natural(va[i], vb[i]);
      if (c) return c * dir;
    }
    return cmpRoute(a, b) * (by === 'cx' ? dir : 1);
  });
}
function renderSortSel() {
  const sel = $('sortSel');
  if (!sel.options.length) {
    sel.innerHTML = Object.entries(SORTS).map(([k, v]) => `<option value="${k}">${esc(v.label)}</option>`).join('');
    sel.onchange = () => setSort(sel.value, false);
    $('sortDir').onclick = () => setSort(state.sort.by, !state.sort.desc);
  }
  sel.value = state.sort.by;
  $('sortDir').textContent = state.sort.desc ? '↓ High → low' : '↑ Low → high';
}

// Banners at the top can be ticked as read: a ticked banner folds down to its first line
// (click it to peek). Kept per date on this computer; if a banner's text changes (e.g. another
// route is added to it) it counts as new and shows in full again.
const ACK_KEY = 'brs.acks';
const ackKey = (html) => {
  const t = html.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
  let h = 5381;
  for (let i = 0; i < t.length; i++) h = ((h * 33) ^ t.charCodeAt(i)) >>> 0;
  return h.toString(36);
};
const readAcks = () => { try { return JSON.parse(localStorage.getItem(ACK_KEY) || '{}') || {}; } catch (e) { return {}; } };
const isAcked = (date, key) => (readAcks()[date] || []).includes(key);
function setAck(date, key, on) {
  const all = readAcks();
  const list = new Set(all[date] || []);
  if (on) list.add(key); else list.delete(key);
  all[date] = [...list];
  for (const d of Object.keys(all).sort().slice(0, -14)) delete all[d]; // keep the last 14 dates
  try { localStorage.setItem(ACK_KEY, JSON.stringify(all)); } catch (e) { /* not kept */ }
}

function render() { renderMain(); renderLockBar(); }
function renderMain() {
  const msgsEl = $('msgs');
  msgsEl.innerHTML = '';
  const alertsEl = $('alerts');
  alertsEl.innerHTML = '';
  const sel = $('date').value;
  const add = (cls, text) => {
    if (cls === 'alert' || cls === 'kf' || cls === 'dot') { // banners at the top; text is pre-escaped HTML
      const key = ackKey(text);
      const acked = isAcked(sel, key);
      const div = document.createElement('div');
      div.className = (cls === 'kf' ? 'alert kf-banner' : cls === 'dot' ? 'alert dot-banner' : 'alert') + (acked ? ' acked' : '');
      div.dataset.ack = key;
      div.innerHTML = `<input type="checkbox" class="ack-box" title="Read: tick to fold this away (untick to show it in full again)"${acked ? ' checked' : ''}>` +
        `<div class="alert-body">${text}</div>`;
      alertsEl.appendChild(div);
      return;
    }
    const li = document.createElement('li'); li.className = cls; li.textContent = text; msgsEl.appendChild(li);
  };

  if (state.schedule && state.schedule.date && sel && state.schedule.date !== sel) {
    add('alert', `<b>⚠ Wrong date:</b> the schedule export is for ${esc(state.schedule.date)}, but the selected date is ${esc(sel)}.`);
  }
  if (!state.schedule && !state.routes) {
    $('output').classList.add('hidden');
    return;
  }
  const { msgs, cycles, pending, dspInit } = build();
  msgs.forEach(([c, t]) => add(c, t));
  state.built = cycles;
  if (!cycles || !cycles.size) {
    add('err', (pending && pending.size) || dspInit
      ? 'No route numbers have been assigned yet. Try again once Cortex has numbered the routes.'
      : 'No routes were found in the loaded file(s).');
    $('output').classList.add('hidden');
    return;
  }
  $('output').classList.remove('hidden');
  const spare = state.spareVans;
  const hasPhones = !!phonesFor(sel);
  if (!cycles.has(state.activeTab) && !(state.activeTab === SPARE_TAB && spare) && !(state.activeTab === PHONE_TAB && hasPhones)) state.activeTab = cycles.keys().next().value;
  document.querySelector('.sort-ctl').classList.toggle('hidden', state.activeTab === PHONE_TAB);
  renderTotals(cycles, pending, dspInit);

  const tabs = $('tabs');
  tabs.innerHTML = '';
  for (const [label, rows] of cycles) {
    const t = document.createElement('div');
    t.className = 'tab' + (label === state.activeTab ? ' active' : '');
    t.textContent = `${label} (${rows.length})`;
    t.onclick = () => { state.activeTab = label; render(); };
    tabs.appendChild(t);
  }
  if (spare) {
    const t = document.createElement('div');
    t.className = 'tab spare-tab' + (state.activeTab === SPARE_TAB ? ' active' : '');
    t.textContent = `${SPARE_TAB} (${spare.length})`;
    t.title = 'Operational vehicles not assigned to a route';
    t.onclick = () => { state.activeTab = SPARE_TAB; render(); };
    tabs.appendChild(t);
  }
  if (hasPhones) {
    const t = document.createElement('div');
    t.className = 'tab phone-tab' + (state.activeTab === PHONE_TAB ? ' active' : '');
    t.textContent = `📞 ${PHONE_TAB} (${phoneTabRows().length})`;
    t.title = 'Every route in Cortex at the Final check, with its driver\'s phone number';
    t.onclick = () => { state.activeTab = PHONE_TAB; render(); };
    tabs.appendChild(t);
  }
  $('printTitle').textContent = `${state.activeTab} — ${sel}${state.schedule && state.schedule.station ? ' — ' + state.schedule.station : ''}`;
  if (state.activeTab === SPARE_TAB) {
    let h = '<table class="sheet spare"><thead><tr>' + SPARE_COLS.map(([x]) => `<th>${esc(x)}</th>`).join('') + '</tr></thead><tbody>';
    for (const v of spare) {
      const tip = [v.type, v.vehicle, v.rescue ? 'Rescue / sweep van (R)' : ''].filter(Boolean).join(' — ');
      h += `<tr><td class="c stcab ${v.stcColor}" title="${esc(tip)}">${esc(v.stc)}</td>` +
        `<td class="van${v.winter ? ' van-w' : ''}${v.rescue ? ' van-warn' : ''}" title="${esc(tip)}">${esc(v.van)}</td>` +
        '<td></td>'.repeat(6) +
        `<td class="kf${v.dot ? ' dot' : ''}"${v.dot ? ' title="DOT regulated vehicle"' : v.winter ? ' title="Winter equipped (chains)"' : ''}>${esc(v.special)}</td></tr>`;
    }
    if (!spare.length) h += `<tr><td colspan="${SPARE_COLS.length}">Every operational vehicle is assigned.</td></tr>`;
    $('tableWrap').innerHTML = h + '</tbody></table>';
    return;
  }
  if (state.activeTab === PHONE_TAB) {
    const list = phoneTabRows();
    if (state.matchDate !== sel) { state.matchDate = sel; state.matchText = ''; } // new date: start empty
    let h = '<div class="match-box"><div class="match-in">' +
      '<label for="matchIn"><b>Match my sheet:</b> paste the CX column from your route log</label>' +
      `<textarea id="matchIn" rows="12" spellcheck="false" placeholder="CX12&#10;CX101&#10;MRA 2&#10;…">${esc(state.matchText || '')}</textarea></div>` +
      '<div class="match-out"><div class="match-head"><button id="matchCopy" class="secondary" disabled>Copy matched phones</button>' +
      '<span class="status" id="matchStatus"></span></div><div id="matchPreview"></div></div></div>';
    h += '<table class="sheet phones"><thead><tr>' +
      `<th class="sortable sorted" data-phone-sort title="Sort by route (click to reverse)">CX ${state.phoneDesc ? '▼' : '▲'}</th><th>Phone</th></tr></thead><tbody>`;
    for (const r of list) {
      h += `<tr><td class="c">${esc(r.cx)}</td>` +
        `<td class="phone${r.other ? ' van-warn' : r.missing ? ' van-sub' : ''}" title="${esc(r.who)}">${esc(r.phone)}</td></tr>`;
    }
    if (!list.length) h += '<tr><td colspan="2">No routes in the Final check.</td></tr>';
    $('tableWrap').innerHTML = h + '</tbody></table>';
    $('tableWrap').querySelector('th[data-phone-sort]').onclick = () => { state.phoneDesc = !state.phoneDesc; render(); };
    $('matchIn').oninput = () => { state.matchText = $('matchIn').value; showMatch(); };
    $('matchCopy').onclick = copyMatch;
    showMatch();
    return;
  }

  const rows = sortRows(cycles.get(state.activeTab));
  renderSortSel();
  const sortOf = (k) => Object.keys(SORTS).find((x) => SORTS[x].col === k);
  let html = '<table class="sheet"><thead><tr>' + COLS.map(([h, k]) => {
    const by = sortOf(k);
    if (!by) return `<th>${esc(h)}</th>`;
    const on = state.sort.by === by;
    return `<th class="sortable${on ? ' sorted' : ''}" data-sort="${by}" title="Sort by ${esc(SORTS[by].label)}${on ? ' (click again to reverse)' : ''}">${esc(h)}${on ? (state.sort.desc ? ' ▼' : ' ▲') : ''}</th>`;
  }).join('') + '</tr></thead><tbody>';
  for (const r of rows) {
    html += (r.routesOnly ? '<tr class="routes-only" title="Only in the Routes download: not in the schedule export">' : '<tr>') +
      `<td class="c stcab ${r.stcColor}" title="${esc('Route: ' + (r.stc || 'no service type') + (r.van ? ' · Van ' + r.van : ''))}">${esc(r.stcAbbr)}</td>` +
      `<td class="van${r.vanFlag ? ' van-' + r.vanFlag : ''}${/wr?$/i.test(r.van) ? ' van-w' : ''}${r.noChains ? ' van-nochain' : ''}${r.locked ? ' locked' : ''}"${r.vanNote ? ` title="${esc(r.vanNote)}"` : ''}>${esc(r.van)}</td>` +
      `<td class="drv${r.matched ? '' : ' unmatched'}${r.fuzzy ? ' fuzzy' : ''}"${r.fuzzy ? ` title="Close-name match: ${esc(r.fuzzy)}"` : ''}>${esc(r.driver)}</td>` +
      `<td class="c" title="${esc(r.stc)}">${r.routesOnly ? '◆ ' : ''}${esc(r.cx)}</td>` +
      `<td class="c">${esc(r.staging)}</td>` +
      `<td class="c">${esc(r.leave)}</td>` +
      `<td class="n">${esc(r.packages)}</td>` +
      `<td class="n">${esc(r.duration)}</td>` +
      `<td class="kf${r.winterArea ? ' yes' : ''}${r.far ? ' far' : ''}${r.dot ? ' dot' : ''}"${r.farMiles != null || r.dot ? ` title="${esc([
        r.winterArea ? `Winter route: ${r.winterArea}` : '',
        r.farMiles != null ? `${Math.round(r.farMiles)} mi from the station (about ${r.estMiles} mi for the day, estimated)` : '',
        r.dot ? 'DOT regulated vehicle (box truck / step van)' : '',
      ].filter(Boolean).join(' · '))}"` : ''}>${esc(r.kf)}</td>` +
      '</tr>';
  }
  html += '</tbody></table>';
  $('tableWrap').innerHTML = html;
  $('tableWrap').querySelectorAll('th[data-sort]').forEach((th) => {
    th.onclick = () => { const by = th.dataset.sort; setSort(by, state.sort.by === by ? !state.sort.desc : false); };
  });
}

function activeRows() {
  if (state.activeTab === SPARE_TAB) return state.spareVans || [];
  if (state.activeTab === PHONE_TAB) return phoneTabRows();
  return state.built ? sortRows(state.built.get(state.activeTab) || []) : [];
}
function toDelimited(sep, quote) {
  const q = (v) => {
    v = String(v);
    return quote && /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v.replace(/[\t\n]/g, ' ');
  };
  const cols = state.activeTab === SPARE_TAB ? SPARE_COLS : state.activeTab === PHONE_TAB ? PHONE_TAB_COLS : COLS;
  const lines = [cols.map(([h]) => q(h)).join(sep)];
  for (const r of activeRows()) lines.push(cols.map(([, k]) => q(k && r[k] != null ? r[k] : '')).join(sep));
  return lines.join('\n');
}

// ---------- file handling ----------
async function handleFiles(files, hint) {
  for (const f of files) {
    try {
      let c = null;
      for (const rows of await readSheets(f)) { c = classify(rows); if (c) break; }
      if (!c) { flash(`"${f.name}" doesn't look like a Cortex routes download or schedule export.`); continue; }
      c.fileName = f.name;
      state[c.kind] = c;
      const box = c.kind === 'routes' ? $('dropRoutes') : $('dropSchedule');
      box.classList.add('ok');
      const n = c.kind === 'routes' ? c.rows.filter((r) => r['route code']).length : new Set(c.rows.map((r) => r['route']).filter(Boolean)).size;
      box.querySelector('span').textContent = `${f.name}: ${n} routes${c.date ? ' · ' + c.date : ''}`;
      if (c.kind === 'schedule' && c.date && /^\d{4}-\d{2}-\d{2}$/.test(c.date) && $('date').value !== c.date && state.dateFromUser !== true) {
        setDate(c.date);
      }
    } catch (e) {
      flash(`Could not read "${f.name}": ${e.message}`);
    }
  }
  render();
}
function flash(text) {
  const li = document.createElement('li');
  li.className = 'err';
  li.textContent = text;
  $('msgs').appendChild(li);
}

let pickerHint = null;
for (const box of [$('dropRoutes'), $('dropSchedule')]) {
  box.addEventListener('click', () => { pickerHint = box.dataset.kind; $('filePicker').click(); });
  box.addEventListener('dragover', (e) => { e.preventDefault(); box.classList.add('over'); });
  box.addEventListener('dragleave', () => box.classList.remove('over'));
  box.addEventListener('drop', (e) => {
    e.preventDefault();
    box.classList.remove('over');
    handleFiles([...e.dataTransfer.files], box.dataset.kind);
  });
}
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => { e.preventDefault(); if (e.dataTransfer.files.length) handleFiles([...e.dataTransfer.files]); });
$('filePicker').addEventListener('change', (e) => { handleFiles([...e.target.files], pickerHint); e.target.value = ''; });

function clearFiles() {
  state.routes = state.schedule = state.built = state.centroids = state.stops = state.vehicles = state.vehicleError = null;
  for (const b of [$('dropRoutes'), $('dropSchedule')]) {
    b.classList.remove('ok');
    b.querySelector('span').textContent = 'Drop CSV/XLSX here or click';
  }
  render();
}
$('clearFiles').onclick = clearFiles;

// ---------- automatic pull from Cortex (needs the extension) ----------
// The extension opens Cortex in background tabs, clicks the Routes download and Dispatch
// "Export schedule", catches the two .xlsx files (and route locations) and sends them back
// through its bridge script with window.postMessage.
let bridgeSeq = 0;
function askExtension(date, onProgress, what, skip) {
  return new Promise((resolve) => {
    const id = `pull${Date.now()}_${bridgeSeq++}`;
    const onMsg = (ev) => {
      const m = ev.data;
      if (ev.source !== window || !m || m.source !== 'brs-ext' || m.id !== id) return;
      if (m.type === 'progress') onProgress(m.text);
      if (m.type === 'result') { window.removeEventListener('message', onMsg); resolve(m); }
    };
    window.addEventListener('message', onMsg);
    window.postMessage({ source: 'brs-app', type: 'pullCortex', id, date, what, skip: skip || [] }, location.origin);
  });
}
function setPull(kind, text) {
  const el = $('pullStatus');
  el.className = 'pull-status' + (kind === 'err' ? ' err' : '');
  el.innerHTML = (kind === 'busy' ? '<span class="spinner"></span>' : '') + esc(text);
  $('pullBtn').disabled = $('finalBtn').disabled = kind === 'busy';
}
function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
// Routes whose vans are locked (C0 + AMXL, and Cycle 1 once locked) are planned for the day,
// so their stops aren't opened in Cortex again: they come from this date's last run on this
// computer. Returns { skip: [route codes], kept: [their saved stops] }.
function keptStops(date) {
  const out = { skip: [], kept: [] };
  try {
    const cur = lockDate() === date ? currentLock() : null;
    if (!cur) return out;
    const locked = new Set([...Object.keys((c0Of(cur) || {}).vans || {}), ...Object.keys((c1Of(cur) || {}).vans || {})]);
    const last = (JSON.parse(localStorage.getItem(RUN_KEY) || '{}') || {})[date];
    const saved = last && (last.files || []).map((f) => f.stops).find(Array.isArray);
    for (const s of saved || []) {
      if (s && s.route && locked.has(s.route) && Array.isArray(s.pts)) { out.skip.push(s.route); out.kept.push(s); }
    }
  } catch (e) { /* nothing kept: every route is read */ }
  return out;
}
let pullSeq = 0;
async function pullCortex(date) {
  if (!HAS_EXTENSION() || !date) return;
  const my = ++pullSeq;
  const { skip, kept } = keptStops(date); // before clearFiles: it needs this date's schedule
  clearFiles();
  loadSharedLock(date); // re-read: the other run may have been on another computer since
  setPull('busy', `Pulling ${date} from Cortex…`);
  const resp = await askExtension(date, (text) => { if (my === pullSeq) setPull('busy', text); }, 'stops', skip);
  if (my !== pullSeq) return; // a newer date was picked meanwhile
  if (!resp || !resp.ok) {
    setPull('err', `Couldn't pull ${date}: ${(resp && resp.error) || 'no answer from the extension'}`);
    return;
  }
  // The locked routes' stops from the earlier run go back in, so this run is complete too.
  const got = (resp.files || []).map((f) => f.stops).find(Array.isArray);
  if (got) { const have = new Set(got.map((s) => s.route)); for (const s of kept) if (!have.has(s.route)) got.push(s); }
  const at = new Date().toISOString();
  saveRun(date, resp.files, at);
  addHistory(date, at, resp.files, 'here');
  await useFiles(resp.files);
  state.shownRunAt = at;
  const done = `Pulled ${date} from Cortex at ${clock(at)}.`;
  setPull('', done);
  if (!shareOn()) return;
  const err = await shareRun(date, 'run', at, { files: resp.files });
  if (my === pullSeq) setPull(err ? 'err' : '', err ? `${done} Couldn't share it with other computers: ${err}` : `${done} Shared with other computers.`);
}
const clock = (iso) => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
async function useFiles(files) {
  const cents = files.map((f) => f.centroids).find(Array.isArray);
  state.centroids = cents ? new Map(cents.map((c) => [c.route, { lat: c.lat, lon: c.lon }])) : null;
  // Each route's stops (extension 2.4.0+): [lat, lon] rounded to ~1 km, and the cubic feet of its packages.
  const stops = files.map((f) => f.stops).find(Array.isArray);
  state.stops = stops ? new Map(stops.filter((s) => s && s.route).map((s) => [s.route, { pts: s.pts || [], cuft: s.cuft, pkgs: s.pkgs, sized: s.sized }])) : null;
  const fleet = files.map((f) => f.vehicles).find((v) => v);
  state.vehicles = Array.isArray(fleet) ? fleet : null;
  state.vehicleError = fleet && fleet.error ? fleet.error : null;
  await handleFiles(files.map((f) => new File([b64ToBytes(f.b64)], f.name)));
}

// ---------- last run, kept on this computer ----------
// The sheet only runs when "Run" is clicked, never on its own. The last run for each date is
// kept here, so closing and reopening the page shows it again without asking Cortex (which
// could re-plan the Cycle 1 vans).
const RUN_KEY = 'brs.lastRun';
function saveRun(date, files, at) {
  try {
    const all = JSON.parse(localStorage.getItem(RUN_KEY) || '{}') || {};
    all[date] = { at, files };
    const cutoff = keepFrom();
    for (const d of Object.keys(all)) if (d < cutoff) delete all[d];
    localStorage.setItem(RUN_KEY, JSON.stringify(all));
  } catch (e) {
    // Too big for this browser's storage: keep only this date.
    try { localStorage.setItem(RUN_KEY, JSON.stringify({ [date]: { at, files } })); } catch (e2) { /* not kept */ }
  }
}
// Shows the date's last run: this computer's copy right away, then the shared one from the
// drivers sheet if it's newer (a run, or a Final phone check, done on another computer).
// Reading the shared copy never asks Cortex.
async function restoreRun(date) {
  restorePhones(date);
  let saved = null;
  try { saved = (JSON.parse(localStorage.getItem(RUN_KEY) || '{}') || {})[date]; } catch (e) { /* ignore */ }
  if (!HAS_EXTENSION()) { render(); return; }
  const my = pullSeq;
  const day = date === localISO() ? 'today' : date;
  const fresh = `Click "${$('pullBtn').textContent}" to pull fresh from Cortex.`;
  const notRun = `Not run yet for ${day}. Click "${$('pullBtn').textContent}" to pull it from Cortex.`;
  const mine = saved ? `Showing the ${clock(saved.at)} run for ${day} (saved on this computer). ${fresh}` : notRun;
  state.shownRunAt = saved ? saved.at : null;
  if (saved) await useFiles(saved.files); else render();
  if (!shareOn()) {
    setPull('', mine + (saved || !sharedOn() ? '' : ' (To see runs from other computers, enter the shared run password in Settings.)'));
    return;
  }
  setPull('busy', `${mine} Checking the drivers sheet for a newer run…`);
  let run, ph;
  try {
    [run, ph] = await Promise.all([fetchShared(date, 'run'), fetchShared(date, 'phones')]);
  } catch (e) {
    if (my === pullSeq) setPull('err', `${mine} Couldn't read shared runs from the drivers sheet: ${e.message || e}`);
    return;
  }
  if (my !== pullSeq) return; // another date was picked, or Run was clicked, meanwhile
  // A damaged shared copy counts as none: this computer's copy (if any) is shared in its place.
  const damaged = [run && run.damaged && 'run', ph && ph.damaged && 'Final phone check'].filter(Boolean);
  if (run && run.damaged) run = null;
  if (ph && ph.damaged) ph = null;
  const broken = damaged.length
    ? ` The shared ${damaged.join(' and ')} for ${day} in the drivers sheet is incomplete (rows were deleted from the SHARED RUNS tab), so it was skipped.` +
      (saved ? ' This computer\'s copy was shared in its place.' : ' Open the app on the computer that ran it (it re-shares its copy), or click Run again.')
    : '';
  const localPh = phonesFor(date);
  // This computer has a newer copy than the sheet (e.g. run before sharing was set up):
  // share it now, so the other computers get it too.
  if (saved && (!run || saved.at > run.at)) shareRun(date, 'run', saved.at, { files: saved.files });
  if (localPh && (!ph || localPh.at > ph.at)) shareRun(date, 'phones', localPh.at, { routes: phonesList(localPh) });
  const newPhones = !!(ph && ph.routes && (!localPh || ph.at > localPh.at));
  if (newPhones) {
    state.phones = { date, at: ph.at, routes: new Map(ph.routes.map((x) => [x.route, x.list])) };
    savePhones();
  }
  if (run && run.files && (!saved || run.at > saved.at)) {
    saveRun(date, run.files, run.at);
    addHistory(date, run.at, run.files, 'shared');
    await useFiles(run.files);
    state.shownRunAt = run.at;
    if (my !== pullSeq) return;
    setPull(broken ? 'err' : '', `Showing the ${clock(run.at)} run for ${day} (from another computer, through the drivers sheet). ${fresh}${broken}`);
    return;
  }
  if (newPhones) render();
  setPull(broken ? 'err' : '', mine + (newPhones ? ` Phone numbers from the ${clock(ph.at)} Final check on another computer.` : '') + broken);
}

// ---------- shared runs: the drivers sheet's SHARED RUNS tab (VanLocks.gs version 3) ----------
// Every run and Final phone check is also saved there, so any computer shows the same sheet
// and phone numbers. Drivers' names and phones are in it, so it needs the password set in the
// script (Settings > Shared run password); the script URL alone is public.
const shareOn = () => sharedOn() && !!String(settings.shareKey || '').trim();
async function shareCall(body) {
  const res = await fetch(settings.lockUrl.trim(), {
    method: 'POST', // text/plain body: no CORS preflight, which Apps Script can't answer
    body: JSON.stringify({ ...body, key: String(settings.shareKey).trim() }),
  });
  const j = await res.json();
  if (!(j.v >= 3)) throw new Error('the script in the drivers sheet needs updating first (apps-script/VanLocks.gs version 3)');
  if (!j.ok) throw new Error(j.error || 'script error');
  return j;
}
// Saves one date's run ({ files }) or phone check ({ routes }); '' = saved, else the error.
async function shareRun(date, kind, at, obj) {
  try {
    await shareCall({ run: 'put', date, kind, at, data: JSON.stringify(obj) });
    return '';
  } catch (e) {
    return e.message || String(e);
  }
}
// The date's shared copy, null if none, or { damaged: true } if rows of it were deleted from the
// SHARED RUNS tab (a run takes several rows; with one gone the rest can't be read).
async function fetchShared(date, kind) {
  const j = await shareCall({ run: 'get', date, kind });
  if (j.damaged) return { damaged: true };
  if (!j.data) return null;
  try { return { ...JSON.parse(j.data), at: j.at }; } catch (e) { return { damaged: true }; }
}

// ---------- History: every pull of today and the 2 days before ----------
// The "🕘 History" menu in the header lists each pull (not just the last one) for today and
// the 2 days before, with its time and what was in it (cycles, CX / TX / ... route counts), so an
// earlier pull can be opened again. Kept in this browser's IndexedDB (a pull is a few hundred KB,
// too big to keep many in localStorage). Opening one never asks Cortex.
const HIST_DB = 'brs-history', HIST_STORE = 'runs';
let histDbP = null;
function histDb() {
  if (!histDbP) histDbP = new Promise((resolve, reject) => {
    if (!window.indexedDB) { reject(new Error('this browser has no IndexedDB')); return; }
    const req = indexedDB.open(HIST_DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(HIST_STORE, { keyPath: 'at' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return histDbP;
}
async function histTx(mode, fn) {
  const db = await histDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(HIST_STORE, mode);
    const req = fn(tx.objectStore(HIST_STORE));
    tx.oncomplete = () => resolve(req && 'result' in req ? req.result : undefined);
    tx.onerror = () => reject(tx.error);
  });
}
const histCutoff = keepFrom; // today and the 2 days before
// What a pull holds: routes by type (CX, TX, ...) and by cycle. Read from its own files, so it
// doesn't touch the sheet on screen.
async function summarizeFiles(files) {
  const codes = new Set(), cycleOf = new Map();
  const DSP_INIT = /dsp[\s_-]*initiated/i;
  for (const f of files) {
    let sheets;
    try { sheets = await readSheets(new File([b64ToBytes(f.b64)], f.name)); } catch (e) { continue; }
    for (const rows of sheets) {
      const c = classify(rows);
      if (!c) continue;
      for (const r of c.rows) {
        const code = String((c.kind === 'routes' ? r['route code'] : r['route']) || '').trim();
        if (!code || DSP_INIT.test(code)) continue;
        codes.add(code);
        // The schedule's cycle wins; the Routes download's is used when the schedule has none.
        if (r['cycle'] && (c.kind === 'schedule' || !cycleOf.has(code))) cycleOf.set(code, cycleLabel(r['cycle']));
      }
      break;
    }
  }
  const types = {}, cycles = {};
  for (const code of codes) {
    const t = routeKey(code).pfx || 'Other';
    types[t] = (types[t] || 0) + 1;
    const cy = cycleOf.get(code);
    if (cy) cycles[cy] = (cycles[cy] || 0) + 1;
  }
  return { total: codes.size, types, cycles };
}
// Adds one pull (skipped if that exact pull is already kept) and drops dates older than KEEP_DAYS.
async function addHistory(date, at, files, source) {
  try {
    const cutoff = histCutoff();
    if (date < cutoff) return;
    const have = await histTx('readonly', (st) => st.get(at));
    if (!have) {
      const summary = await summarizeFiles(files);
      await histTx('readwrite', (st) => st.put({ at, date, files, source, summary }));
    }
    await pruneHistory();
  } catch (e) { /* History is a convenience: the run itself is already saved */ }
}
async function pruneHistory() {
  const cutoff = histCutoff();
  const all = await histTx('readonly', (st) => st.getAll());
  const old = all.filter((e) => e.date < cutoff);
  if (old.length) await histTx('readwrite', (st) => { old.forEach((e) => st.delete(e.at)); });
}
async function listHistory() {
  const cutoff = histCutoff();
  const all = await histTx('readonly', (st) => st.getAll());
  return all.filter((e) => e.date >= cutoff)
    .sort((a, b) => (a.date === b.date ? (a.at < b.at ? 1 : -1) : (a.date < b.date ? 1 : -1)));
}
function histLine(e) {
  const s = e.summary || { total: 0, types: {}, cycles: {} };
  const cycRank = (c) => (/^C\d+$/.test(c) ? 0 : 1); // C0, C1, ... first, then AMXL and others
  const cyc = Object.entries(s.cycles).sort((a, b) => cycRank(a[0]) - cycRank(b[0]) || a[0].localeCompare(b[0], undefined, { numeric: true }));
  const types = Object.entries(s.types).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const both = s.types.CX && s.types.TX;
  return `<span class="h-time">${esc(clock(e.at))}</span>` +
    `<span class="h-total">${s.total} routes</span>` +
    `<span class="h-cyc">${cyc.map(([c, n]) => `<b>${esc(c)}</b> ${n}`).join(' · ') || '<i>no cycles yet</i>'}</span>` +
    `<span class="h-types">${types.map(([t, n]) => `<b${t === 'CX' || t === 'TX' ? ' class="h-key"' : ''}>${esc(t)}</b> ${n}`).join(' · ')}</span>` +
    (both ? '<span class="h-both" title="Has both CX and TX routes">✓ CX + TX</span>' : '') +
    (e.source === 'shared' ? '<span class="h-src" title="Pulled on another computer, received through the drivers sheet">other PC</span>' : '');
}
async function renderHistory() {
  const menu = $('histMenu');
  menu.innerHTML = '<div class="h-empty">Loading…</div>';
  let list;
  try { list = await listHistory(); } catch (e) {
    menu.innerHTML = `<div class="h-empty">History isn't available in this browser: ${esc(e.message || e)}</div>`;
    return;
  }
  if (!list.length) {
    menu.innerHTML = '<div class="h-empty">No pulls kept yet for the last 3 days. Every "Run" from now on is kept here.</div>';
    return;
  }
  const today = localISO();
  let html = '', day = null;
  for (const e of list) {
    if (e.date !== day) {
      day = e.date;
      const name = e.date === today ? 'Today · ' : e.date === localISO(new Date(Date.now() - 86400000)) ? 'Yesterday · ' : '';
      html += `<div class="h-day">${name}${esc(shortDate(e.date))}</div>`;
    }
    const on = state.shownRunAt === e.at && $('date').value === e.date;
    html += `<button type="button" class="h-item${on ? ' on' : ''}" data-at="${esc(e.at)}" title="Open this pull (doesn't ask Cortex)">${histLine(e)}</button>`;
  }
  menu.innerHTML = html + '<div class="h-foot">Times are this computer\'s. Opening a pull never asks Cortex; click Run for a fresh one.</div>';
}
async function openHistory(at) {
  let e = null;
  try { e = await histTx('readonly', (st) => st.get(at)); } catch (err) { /* below */ }
  if (!e) { setPull('err', 'That pull is no longer kept.'); return; }
  if (e.date !== $('date').value) state.keepC0 = true; // a new day starts with C0 + AMXL locked
  state.dateFromUser = true;
  const my = ++pullSeq; // drop the answer of a pull or shared-run check still running
  clearFiles();
  setDate(e.date);
  restorePhones(e.date);
  await useFiles(e.files);
  if (my !== pullSeq) return;
  state.shownRunAt = e.at;
  const day = e.date === localISO() ? 'today' : e.date;
  setPull('', `Showing the ${clock(e.at)} pull for ${day} (from History). Click "${$('pullBtn').textContent}" to pull fresh from Cortex.`);
}
function toggleHistory(open) {
  const menu = $('histMenu');
  const show = open === undefined ? menu.classList.contains('hidden') : open;
  if (show === !menu.classList.contains('hidden')) return;
  menu.classList.toggle('hidden', !show);
  $('histBtn').setAttribute('aria-expanded', String(show));
  if (show) renderHistory();
}
$('histBtn').onclick = (ev) => { ev.stopPropagation(); toggleHistory(); };
$('histMenu').addEventListener('click', (ev) => {
  ev.stopPropagation();
  const item = ev.target.closest('.h-item');
  if (!item) return;
  toggleHistory(false);
  openHistory(item.dataset.at);
});
document.addEventListener('click', () => toggleHistory(false));
document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') toggleHistory(false); });
// Runs saved before History existed (the last run per date on this computer) are added once.
try {
  for (const [d, r] of Object.entries(JSON.parse(localStorage.getItem(RUN_KEY) || '{}') || {})) {
    if (r && r.at && r.files) addHistory(d, r.at, r.files, 'here');
  }
} catch (e) { /* ignore */ }
// Each time the page opens, saved runs, phone checks and History older than KEEP_DAYS are deleted
// (not only when a new run is saved).
for (const key of [RUN_KEY, PHONES_KEY]) {
  try {
    const all = JSON.parse(localStorage.getItem(key) || '{}') || {};
    const old = Object.keys(all).filter((d) => d < keepFrom());
    if (old.length) { old.forEach((d) => delete all[d]); localStorage.setItem(key, JSON.stringify(all)); }
  } catch (e) { /* ignore */ }
}
pruneHistory().catch(() => {});

// ---------- Final: phone numbers (needs extension 2.2.1+) ----------
const extAtLeast = (want) => {
  const have = String(document.documentElement.dataset.brsExtension || '0').split('.').map(Number);
  const w = want.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((have[i] || 0) !== w[i]) return (have[i] || 0) > w[i];
  return true;
};
async function pullPhones(date) {
  if (!HAS_EXTENSION() || !date) return;
  if (!extAtLeast('2.2.1')) {
    setPull('err', `The Final check needs the Chrome extension 2.2.1 or later (this one is ${document.documentElement.dataset.brsExtension}). Reload it in chrome://extensions, then refresh this page.`);
    return;
  }
  if (!state.built || !state.built.size) {
    setPull('err', `Run the sheet for ${date === localISO() ? 'today' : date} first; the Final check matches its drivers.`);
    return;
  }
  const my = ++pullSeq;
  setPull('busy', `Final check: reading drivers and phone numbers for ${date}…`);
  const resp = await askExtension(date, (text) => { if (my === pullSeq) setPull('busy', text); }, 'phones');
  if (my !== pullSeq) return;
  if (!resp || !resp.ok || !resp.phones) {
    setPull('err', `Couldn't read phone numbers for ${date}: ${(resp && resp.error) || 'no answer from the extension'}`);
    return;
  }
  setPhones(date, resp.phones, new Date().toISOString());
  savePhones();
  state.activeTab = PHONE_TAB;
  render();
  const done = `Final check done at ${clock(state.phones.at)}: Phone numbers tab filled. Vans unchanged.`;
  setPull('', done);
  if (!shareOn()) return;
  const err = await shareRun(date, 'phones', state.phones.at, { routes: phonesList(state.phones) });
  if (my === pullSeq) setPull(err ? 'err' : '', err ? `${done} Couldn't share the phone numbers with other computers: ${err}` : `${done} Shared with other computers.`);
}

// ---------- toolbar ----------
$('copyBtn').onclick = async () => {
  try {
    await navigator.clipboard.writeText(toDelimited('\t', false));
    $('copyStatus').textContent = `Copied ${activeRows().length} rows. Click cell A1 of the ${state.activeTab} tab in Sheets and paste.`;
  } catch (e) {
    $('copyStatus').textContent = 'Copy failed: ' + e.message;
  }
};
$('csvBtn').onclick = () => {
  const blob = new Blob([toDelimited(',', true)], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${state.activeTab}_${$('date').value || 'routes'}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};
$('printBtn').onclick = () => window.print();

// ---------- settings UI ----------
// The standard rules are DEFAULTS in this file, so a change pushed to the repo reaches
// everyone. Only values someone changed on this computer are stored, and they're flagged.
function showSettings() {
  const changed = [];
  for (const k of Object.keys(DEFAULTS)) {
    $(k).value = settings[k];
    const differs = k !== 'shareKey' && String(settings[k]) !== String(DEFAULTS[k]);
    $(k).classList.toggle('changed', differs);
    $(k).title = differs ? `Standard value: ${DEFAULTS[k]}` : '';
    if (differs) changed.push(k);
  }
  $('settingsStatus').textContent = changed.length
    ? `${changed.length} setting(s) changed on this computer only (highlighted).`
    : 'Using the standard settings.';
  $('resetSettings').disabled = !changed.length;
}
function saveSettings() {
  const overrides = {};
  for (const k of Object.keys(DEFAULTS)) if (String(settings[k]) !== String(DEFAULTS[k])) overrides[k] = settings[k];
  localStorage.setItem('brs.settings', JSON.stringify(overrides));
}
showSettings();
$('saveSettings').onclick = () => {
  for (const k of Object.keys(DEFAULTS)) {
    const v = $(k).value.trim();
    settings[k] = typeof DEFAULTS[k] === 'number' ? (v === '' ? DEFAULTS[k] : Number(v)) : (v || DEFAULTS[k]);
  }
  saveSettings();
  showSettings();
  loadSharedLock(lockDate());
  loadDrivers();
  if (shareOn() && $('date').value) restoreRun($('date').value); // look for a shared run now
};
// Reset keeps the shared run password (it's not one of the standard settings).
$('resetSettings').onclick = () => {
  const key = settings.shareKey;
  Object.assign(settings, DEFAULTS, { shareKey: key });
  saveSettings();
  showSettings();
  loadSharedLock(lockDate());
  loadDrivers();
};
$('reloadDrivers').onclick = loadDrivers;
// Cycle 0 + AMXL switch: unlocking only changes this screen (nothing saved) until
// "Lock these new C0 + AMXL vans" (a button in the red unlocked banner); clicking it again
// goes back to the locked vans.
$('c0Lock').onclick = () => { state.keepC0 = !state.keepC0; render(); };
// Van plan switch: biggest van → biggest route, or each route's service type. Locked vans
// stay where they are either way.
$('sizeMode').onchange = () => {
  state.vanMode = $('sizeMode').checked ? 'size' : 'service';
  try { localStorage.setItem(VAN_MODE_KEY, state.vanMode); } catch (e) { /* this session only */ }
  render();
};
if (TEST_COPY) $('testCopy').classList.remove('hidden');
$('alerts').addEventListener('change', (e) => {
  const box = e.target.closest('.ack-box');
  if (!box) return;
  const div = box.closest('.alert');
  setAck($('date').value, div.dataset.ack, box.checked);
  div.classList.toggle('acked', box.checked);
  div.classList.remove('peek');
});
$('alerts').addEventListener('click', (e) => {
  const body = e.target.closest('.acked .alert-body');
  if (body && !e.target.closest('button')) { body.parentElement.classList.toggle('peek'); return; }
  if (!e.target.closest('[data-act="relock"]') || !state.built) return;
  saveC0Lock([...state.built.values()].flat(), true);
  state.keepC0 = true;
  render();
});
// Cycle 1 switch: locking saves the Cycle 1 vans shown now for every computer; unlocking
// removes them for every computer, and Cycle 1 is planned from scratch again.
$('c1Lock').onclick = () => {
  if (!state.built) return;
  if (c1Of(currentLock())) {
    if (!confirm('Unlock Cycle 1?\n\nIts vans will be planned from scratch again, on every computer. Only do this if the Cycle 1 drivers don\'t have their vans yet.')) return;
    setC1Lock(null);
  } else {
    setC1Lock([...state.built.values()].flat());
  }
  render();
};
// Picking a date never pulls from Cortex: it shows that date's last run (if this computer
// has one) and waits for "Run".
function chooseDate(iso) {
  state.dateFromUser = true;
  state.keepC0 = true; // a new day always starts with Cycle 0 + AMXL locked
  pullSeq++; // drop the answer of a pull still running for the old date
  clearFiles();
  setDate(iso);
  restoreRun(iso);
}
$('date').addEventListener('change', () => { if ($('date').value) chooseDate($('date').value); });
$('today').onclick = () => chooseDate(localISO());
$('pullBtn').onclick = () => pullCortex($('date').value);
$('finalBtn').onclick = () => pullPhones($('date').value);

// ---------- Fleet popup (needs extension 2.3.0+ for a fresh pull) ----------
// Counts of the vehicles in the fleet list by type. Read only: it never touches the sheet,
// the van plan or the lock (state.vehicles is left alone).
const FLEET_ORDER = ['STEP', 'BOX', 'XL', 'LARGE', 'MEDIUM', 'SMALL', 'CDV16', 'CDV14', 'CDV12', ''];
let fleetSeq = 0;
function renderFleet(list, source) {
  const all = list.filter((v) => v.id);
  const isOp = (v) => v.status === 'ACTIVE' && v.operational === 'OPERATIONAL';
  const groups = new Map();
  for (const v of all) {
    const cls = vehicleClass(v.serviceType);
    const key = cls || 'other:' + (v.serviceType || '');
    if (!groups.has(key)) groups.set(key, { cls, serviceType: v.serviceType, op: [], down: [] });
    (isOp(v) ? groups.get(key).op : groups.get(key).down).push(v);
  }
  const rank = (g) => { const i = FLEET_ORDER.indexOf(g.cls); return i < 0 ? FLEET_ORDER.length : i; };
  const rows = [...groups.values()].sort((a, b) => rank(a) - rank(b));
  const byNum = (a, b) => vanNum(a.id) - vanNum(b.id) || a.id.localeCompare(b.id);
  const op = all.filter(isOp);
  const rescue = op.filter((v) => isRescue(v.id)).length;
  const winter = op.filter((v) => /wr?$/i.test(v.id)).length;
  const name = (g) => VAN_NAMES[g.cls] || prettyServiceType(g.serviceType);
  const code = (g) => STC_ABBR[g.cls] || '?';
  const vans = (arr) => arr.sort(byNum).map((v) => {
    const cls = [isRescue(v.id) ? 'fl-r' : '', /wr?$/i.test(v.id) ? 'fl-w' : ''].filter(Boolean).join(' ');
    const tip = [v.make, v.model].filter(Boolean).join(' ') + (v.operational && v.operational !== 'OPERATIONAL' ? ` — ${v.operational}` : '') + (v.status && v.status !== 'ACTIVE' ? ` — ${v.status}` : '');
    return `<span${cls ? ` class="${cls}"` : ''} title="${esc(tip)}">${esc(v.id)}</span>`;
  }).join(' ');
  $('fleetBody').innerHTML =
    `<div class="totals">` +
      `<span class="recap">Operational <b>${op.length}</b></span>` +
      rows.filter((g) => g.op.length).map((g) => `<span class="type">${esc(name(g))} <b>${g.op.length}</b></span>`).join('') +
      `<span class="sep"></span><span class="dash">${all.length} in the fleet list · ${all.length - op.length} grounded / maintenance / pending · ` +
      `${winter} winter (W) · ${rescue} rescue / sweep (R)</span>` +
    `</div>` +
    `<table class="sheet fleet"><thead><tr><th>STC</th><th>Type</th><th>Operational</th><th>Not operational</th><th>Total</th><th>Operational van numbers</th></tr></thead><tbody>` +
    rows.map((g) => `<tr><td class="stcab ${g.cls ? clsColor(g.cls) : 'stc-other'}">${esc(code(g))}</td><td>${esc(name(g))}</td>` +
      `<td class="n"><b>${g.op.length}</b></td><td class="n">${g.down.length || ''}</td><td class="n">${g.op.length + g.down.length}</td>` +
      `<td class="fl-vans">${vans(g.op)}${g.down.length ? ` <span class="fl-down">(not operational: ${vans(g.down)})</span>` : ''}</td></tr>`).join('') +
    `<tr class="fl-total"><td></td><td><b>Total</b></td><td class="n"><b>${op.length}</b></td><td class="n">${all.length - op.length}</td><td class="n">${all.length}</td><td></td></tr>` +
    `</tbody></table>` +
    `<p class="status"><span class="fl-w">W</span> = winter (chains) · <span class="fl-r">R</span> = rescue / sweep (counted as operational, used last) · a number can end in both, e.g. 016WR = rescue van with chains · hover a van for make / model. Van numbers in grey are grounded, in maintenance or pending.</p>`;
  $('fleetSource').textContent = source;
}
async function openFleet() {
  if (!$('fleetDlg').open) $('fleetDlg').showModal();
  const have = Array.isArray(state.vehicles) && state.vehicles.length;
  if (!HAS_EXTENSION() || !extAtLeast('2.3.0')) {
    const why = !HAS_EXTENSION()
      ? 'The fleet list needs the Build Route Sheet Chrome extension.'
      : `A fresh fleet pull needs the Chrome extension 2.3.0 or later (this one is ${document.documentElement.dataset.brsExtension}). Reload it in chrome://extensions, then refresh this page.`;
    if (have) renderFleet(state.vehicles, `From the last Run (not fresh). ${why}`);
    else { $('fleetBody').innerHTML = ''; $('fleetSource').textContent = why + (HAS_EXTENSION() ? ' Or click Run first: its fleet list shows here.' : ''); }
    $('fleetRefresh').disabled = !HAS_EXTENSION() || !extAtLeast('2.3.0');
    return;
  }
  const my = ++fleetSeq;
  $('fleetRefresh').disabled = true;
  if (!have) $('fleetBody').innerHTML = '';
  $('fleetSource').innerHTML = '<span class="spinner dark"></span>Reading the fleet list from Cortex…';
  const resp = await askExtension($('date').value || localISO(), (text) => { if (my === fleetSeq) $('fleetSource').innerHTML = '<span class="spinner dark"></span>' + esc(text); }, 'fleet');
  if (my !== fleetSeq) return;
  $('fleetRefresh').disabled = false;
  if (!resp || !resp.ok || !Array.isArray(resp.vehicles)) {
    const err = `Couldn't read the fleet list: ${(resp && resp.error) || 'no answer from the extension'}`;
    if (have) renderFleet(state.vehicles, `${err}. Showing the fleet list from the last Run instead.`);
    else $('fleetSource').textContent = err;
    return;
  }
  renderFleet(resp.vehicles, `Pulled from Cortex at ${clock(new Date().toISOString())}. Read only: the sheet and its vans are not changed.`);
}
$('fleetBtn').onclick = openFleet;
$('fleetRefresh').onclick = openFleet;
$('fleetClose').onclick = () => $('fleetDlg').close();
$('fleetDlg').addEventListener('click', (e) => { if (e.target === $('fleetDlg')) $('fleetDlg').close(); });


// expose for testing
window.BRS = { state, handleFiles, parseCSV, classify, build, render, setDate };

setDate(localISO());
loadDrivers();
if (HAS_EXTENSION()) {
  // Never runs on its own when the page opens: shows the last run saved on this computer.
  $('pullBtn').classList.remove('hidden');
  $('finalBtn').classList.remove('hidden');
  restoreRun($('date').value);
} else {
  $('extNotice').classList.remove('hidden');
  $('manual').open = true;
}

// Legend: open or closed as it was last left on this computer.
$('legend').open = localStorage.getItem('brs.legendOpen') === '1';
$('legend').addEventListener('toggle', () => localStorage.setItem('brs.legendOpen', $('legend').open ? '1' : '0'));
