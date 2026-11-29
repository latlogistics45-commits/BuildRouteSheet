'use strict';

// ---------- settings ----------
const DEFAULTS = {
  sheetId: '10qV9_MsLH6pKv1fBsdFzFe1bRJwK2NdcsVoHS-1n4dQ',
  driversTab: 'DRIVERS',
  offC0: 10,
  offC1: 5,
  offOther: 5,
  // Routes whose code starts with these letters always go on this tab, e.g. "MRA=C1, XYZ=C0".
  prefixTabs: 'MRA=C1',
  // Routes whose stop center is within this many miles of Klamath Falls get the KF flag
  // (they need chains / winter gear).
  kfRadius: 30,
  // Routes whose stop center is farther than this from the station get the long-distance flag.
  farMiles: 50,
};
const KLAMATH_FALLS = { lat: 42.2249, lon: -121.7817 };
// WOR1 station / stop 1 pickup: 601 Federal Way, Central Point, OR (approximate, ~1 mi).
const STATION = { lat: 42.385, lon: -122.893 };
// Winter routes (chains / winter gear) get a ❄. A route is a winter route when its stop
// center (from Cortex) falls in one of these areas. Returns the area's name, or ''.
const SISKIYOU_SUMMIT = { lat: 42.066, lon: -122.600 }; // I-5 south toward Yreka
const SEXTON_SUMMIT = { lat: 42.598, lon: -123.373 };   // I-5 north toward Roseburg
function winterArea(c) {
  if (!c) return '';
  if (milesBetween(KLAMATH_FALLS, c) <= Number(settings.kfRadius)) return 'Klamath Falls';
  // South of the Siskiyou summit along the I-5 side (west of the Klamath Falls area).
  if (c.lat < SISKIYOU_SUMMIT.lat && c.lon < -122.2) return 'Siskiyou Pass (Yreka)';
  // North of the Sexton summit on the I-5 side (east of here is Shady Cove / Prospect).
  if (c.lat > SEXTON_SUMMIT.lat && c.lon < -123.0) return 'Sexton Pass (Roseburg)';
  return '';
}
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
  showStc: localStorage.getItem('brs.showStc') === '1', // hidden by default; remembered
};
// The Build Route Sheet extension's bridge (extension/app-bridge.js) marks the page at
// document_start, before this script runs, when the extension is installed.
const HAS_EXTENSION = () => !!document.documentElement.dataset.brsExtension;

// ---------- date ----------
function localISO(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function setDate(iso) {
  $('date').value = iso;
  $('cortexLink').href =
    `https://logistics.amazon.com/operations/execution/dv/routes?selectedDay=${iso}&serviceAreaId=${CORTEX_SERVICE_AREA}`;
  $('dispatchLink').href =
    `https://logistics.amazon.com/dispatch?serviceAreaId=${CORTEX_SERVICE_AREA}&date=${iso}`;
  render();
}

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
    for (const r of rows.slice(1)) {
      const cortex = norm(r[0]);
      const goesBy = String(r[1] || '').trim();
      if (!cortex || !goesBy) continue;
      if (!map.has(cortex)) map.set(cortex, goesBy);
      const k = looseKey(r[0]);
      if (k) loose.set(k, loose.has(k) && loose.get(k) !== goesBy ? null : goesBy);
      list.push({ full: String(r[0]).trim(), tokens: nameTokens(r[0]), goesBy });
    }
    if (!map.size) throw new Error('no names found');
    state.drivers = map;
    state.driversLoose = loose;
    state.driverList = list;
    $('driversStatus').textContent = `Drivers list loaded: ${map.size} names from the ${settings.driversTab} tab.`;
  } catch (e) {
    state.drivers = new Map();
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
    const off = label === 'C0' ? settings.offC0 : label === 'C1' ? settings.offC1 : settings.offOther;
    const start = parseTimeMinutes(r['start time']);
    const pk = r['packages'];
    const row = {
      driver: who.name, matched: who.matched, fuzzy: who.fuzzy || '', cx: route,
      staging: padStaging(r['staging']),
      leave: start == null ? '' : fmtHHMM(start - Number(off)),
      packages: pk === '' ? '' : (isNaN(+pk) ? pk : +pk),
      duration: d ? parseDuration(d['route duration']) : '',
      stc,
      _score: stcScore(stc), _key: routeKey(route),
    };
    if (!cycles.has(label)) cycles.set(label, []);
    cycles.get(label).push(row);
  }

  // The Routes download is the master list: add every route it has that the schedule
  // export doesn't. Staging, Leave Lot and Packages only exist in the schedule, so they
  // stay blank. The tab is the cycle most used by scheduled routes with the same prefix
  // (e.g. XL* -> AMXL 1), else "Other".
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
    const label = rules.get(key.pfx) || (counts ? [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0] : (sched ? 'Other' : 'Routes'));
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
      staging: '', leave: '', packages: '',
      duration: parseDuration(d['route duration']),
      stc, routesOnly: !!sched,
      _score: stcScore(stc), _key: key,
    };
    routesOnly.push(route);
    if (!cycles.has(label)) cycles.set(label, []);
    cycles.get(label).push(row);
  }

  for (const rows of cycles.values()) {
    rows.sort((a, b) => a._score - b._score || a._key.pfx.localeCompare(b._key.pfx) || a._key.num - b._key.num);
  }

  // Winter flag: route's stop center (from Cortex) is in Klamath Falls or over a pass.
  const kfByTab = [];
  for (const [label, rows] of cycles) {
    for (const r of rows) {
      const c = state.centroids && state.centroids.get(r.cx);
      r.hasLoc = !!c;
      r.winterArea = winterArea(c);
      r.farMiles = c ? milesBetween(STATION, c) : null;
      r.far = r.farMiles != null && r.farMiles > Number(settings.farMiles);
      r.kf = [r.winterArea ? '❄' : '', r.far ? '🛣️' : ''].filter(Boolean).join(' ');
    }
    const kfs = rows.filter((r) => r.winterArea).map((r) => r.cx);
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
    msgs.push(['', `🛣️ ${far.length} long-distance route${far.length === 1 ? '' : 's'} (stop center more than ${settings.farMiles} mi from the station): ` +
      far.map((r) => `${r.cx} ${Math.round(r.farMiles)} mi`).join(', ')]);
  }
  if (!state.centroids && routes) {
    msgs.push(['warn', 'Winter and long-distance checks unavailable: route locations only come with an automatic pull from Cortex (the extension), not from files loaded by hand.']);
  } else if (state.centroids) {
    const noLoc = allRows.filter((r) => !r.hasLoc).map((r) => r.cx);
    if (noLoc.length) msgs.push(['warn', `No location from Cortex for: ${noLoc.join(', ')} (can't tell if they are winter or long-distance routes)`]);
  }

  if (!routes) msgs.push(['warn', 'No Routes download loaded yet: Duration and STC columns will be blank.']);
  if (!sched) msgs.push(['warn', 'No schedule export loaded yet: Staging, Leave Lot and Packages are blank and routes are not split by cycle.']);
  if (routes && sched) {
    const missing = [...byRoute.keys()].filter((k) => !dl.has(k));
    if (routesOnly.length) msgs.push(['alert', `<b>⚠ ${routesOnly.length} route${routesOnly.length === 1 ? ' is' : 's are'} only in the Routes download</b> (not in the schedule export), so ${routesOnly.length === 1 ? 'it has' : 'they have'} no staging, leave lot or packages. Marked ◆ in the sheet: <span class="routes">${routesOnly.map(esc).join(', ')}</span>`]);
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
  return { msgs, cycles: ordered, pending, dspInit };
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
  ['Driver', 'driver'], ['CX', 'cx'], ['Staging', 'staging'], ['Leave Lot', 'leave'],
  ['Packages', 'packages'], ['Duration', 'duration'], ['Special', 'kf'], ['STC', 'stc'],
];
const visibleCols = () => (state.showStc ? COLS : COLS.filter(([, k]) => k !== 'stc'));
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function render() {
  const msgsEl = $('msgs');
  msgsEl.innerHTML = '';
  const alertsEl = $('alerts');
  alertsEl.innerHTML = '';
  const add = (cls, text) => {
    if (cls === 'alert' || cls === 'kf') { // banners at the top; text is pre-escaped HTML
      const div = document.createElement('div');
      div.className = cls === 'kf' ? 'alert kf-banner' : 'alert';
      div.innerHTML = text;
      alertsEl.appendChild(div);
      return;
    }
    const li = document.createElement('li'); li.className = cls; li.textContent = text; msgsEl.appendChild(li);
  };

  const sel = $('date').value;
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
  if (!cycles.has(state.activeTab)) state.activeTab = cycles.keys().next().value;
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

  const rows = cycles.get(state.activeTab);
  const showStc = state.showStc;
  $('stcHint').classList.toggle('hidden', showStc);
  let html = '<table class="sheet"><thead><tr>' + visibleCols().map(([h]) => `<th>${esc(h)}</th>`).join('') + '</tr></thead><tbody>';
  for (const r of rows) {
    html += (r.routesOnly ? '<tr class="routes-only" title="Only in the Routes download: not in the schedule export">' : '<tr>') +
      `<td class="drv${r.matched ? '' : ' unmatched'}${r.fuzzy ? ' fuzzy' : ''}"${r.fuzzy ? ` title="Close-name match: ${esc(r.fuzzy)}"` : ''}>${esc(r.driver)}</td>` +
      `<td class="c${showStc ? '' : ' ' + stcClass(r.stc)}" title="${esc(r.stc)}">${r.routesOnly ? '◆ ' : ''}${esc(r.cx)}</td>` +
      `<td class="c">${esc(r.staging)}</td>` +
      `<td class="c">${esc(r.leave)}</td>` +
      `<td class="n">${esc(r.packages)}</td>` +
      `<td class="n">${esc(r.duration)}</td>` +
      `<td class="kf${r.winterArea ? ' yes' : ''}${r.far ? ' far' : ''}"${r.farMiles != null ? ` title="${esc([
        r.winterArea ? `Winter route: ${r.winterArea}` : '',
        `${Math.round(r.farMiles)} mi from the station`,
      ].filter(Boolean).join(' · '))}"` : ''}>${esc(r.kf)}</td>` +
      (showStc ? `<td class="stc ${stcClass(r.stc)}">${esc(r.stc)}</td>` : '') +
      '</tr>';
  }
  html += '</tbody></table>';
  $('tableWrap').innerHTML = html;
  $('printTitle').textContent = `${state.activeTab} — ${sel}${state.schedule && state.schedule.station ? ' — ' + state.schedule.station : ''}`;
}

function activeRows() {
  return state.built ? state.built.get(state.activeTab) || [] : [];
}
function toDelimited(sep, quote) {
  const q = (v) => {
    v = String(v);
    return quote && /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v.replace(/[\t\n]/g, ' ');
  };
  const cols = visibleCols();
  const lines = [cols.map(([h]) => q(h)).join(sep)];
  for (const r of activeRows()) lines.push(cols.map(([, k]) => q(r[k])).join(sep));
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
  state.routes = state.schedule = state.built = state.centroids = null;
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
function askExtension(date, onProgress) {
  return new Promise((resolve) => {
    const id = `pull${Date.now()}_${bridgeSeq++}`;
    const onMsg = (ev) => {
      const m = ev.data;
      if (ev.source !== window || !m || m.source !== 'brs-ext' || m.id !== id) return;
      if (m.type === 'progress') onProgress(m.text);
      if (m.type === 'result') { window.removeEventListener('message', onMsg); resolve(m); }
    };
    window.addEventListener('message', onMsg);
    window.postMessage({ source: 'brs-app', type: 'pullCortex', id, date }, location.origin);
  });
}
function setPull(kind, text) {
  const el = $('pullStatus');
  el.className = 'pull-status' + (kind === 'err' ? ' err' : '');
  el.innerHTML = (kind === 'busy' ? '<span class="spinner"></span>' : '') + esc(text);
  $('pullBtn').disabled = kind === 'busy';
}
function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
let pullSeq = 0;
async function pullCortex(date) {
  if (!HAS_EXTENSION() || !date) return;
  const my = ++pullSeq;
  clearFiles();
  setPull('busy', `Pulling ${date} from Cortex…`);
  const resp = await askExtension(date, (text) => { if (my === pullSeq) setPull('busy', text); });
  if (my !== pullSeq) return; // a newer date was picked meanwhile
  if (!resp || !resp.ok) {
    setPull('err', `Couldn't pull ${date}: ${(resp && resp.error) || 'no answer from the extension'}`);
    return;
  }
  const cents = resp.files.map((f) => f.centroids).find(Array.isArray);
  state.centroids = cents ? new Map(cents.map((c) => [c.route, { lat: c.lat, lon: c.lon }])) : null;
  await handleFiles(resp.files.map((f) => new File([b64ToBytes(f.b64)], f.name)));
  const t = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  setPull('', `Pulled ${date} from Cortex at ${t}.`);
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
    const differs = String(settings[k]) !== String(DEFAULTS[k]);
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
  loadDrivers();
};
$('resetSettings').onclick = () => {
  Object.assign(settings, DEFAULTS);
  localStorage.removeItem('brs.settings');
  showSettings();
  loadDrivers();
};
$('reloadDrivers').onclick = loadDrivers;
function chooseDate(iso) {
  state.dateFromUser = true;
  setDate(iso);
  pullCortex(iso);
}
$('date').addEventListener('change', () => { if ($('date').value) chooseDate($('date').value); });
$('today').onclick = () => chooseDate(localISO());
$('pullBtn').onclick = () => pullCortex($('date').value);

$('showStc').checked = state.showStc;
$('showStc').addEventListener('change', () => {
  state.showStc = $('showStc').checked;
  localStorage.setItem('brs.showStc', state.showStc ? '1' : '0');
  render();
});

// expose for testing
window.BRS = { state, handleFiles, parseCSV, classify, build, render, setDate };

setDate(localISO());
loadDrivers();
if (HAS_EXTENSION()) {
  $('pullBtn').classList.remove('hidden');
  pullCortex($('date').value);
} else {
  $('extNotice').classList.remove('hidden');
  $('manual').open = true;
}
