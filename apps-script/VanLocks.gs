/**
 * Build Route Sheet: shared van lock (Cycle 0 + AMXL, and Cycle 1).
 *
 * Paste this into the drivers Google Sheet (Extensions > Apps Script), then
 * Deploy > New deployment > Web app, Execute as: Me, Who has access: Anyone.
 * Copy the web app URL (ends in /exec) into the app's Settings > "Van lock script URL".
 * After changing this code: Deploy > Manage deployments > edit (pencil) > Version: New version
 * > Deploy. That keeps the same URL.
 *
 * It only ever touches the VAN LOCKS tab (created on first use): one row per locked
 * route per day, with its group in column E: C0 (Cycle 0 + AMXL routes; blank in rows
 * saved before version 2) or C1 (Cycle 1, locked only when someone clicks "Lock Cycle 1").
 * Rows already there are never changed by a normal save, so the first van saved for a route
 * wins, whichever computer saved it. A replace clears that day's rows of that group only and
 * saves the new set (an empty set = unlocked).
 *
 * Version 3 also shares each date's last run (the Cortex files) and its Final phone check
 * between computers, in the SHARED RUNS tab (created on first use, last 3 days kept). They
 * hold drivers' names and phone numbers, so they need a password: in the Apps Script editor,
 * Project Settings (gear) > Script Properties > Add script property: RUN_PASSWORD = a password
 * of your choice. Type the same password in the app's Settings > "Shared run password" on
 * each computer. No RUN_PASSWORD = runs are not shared (van locks still work).
 */
const TAB = 'VAN LOCKS';
const KEEP_DAYS = 30;
const VERSION = 3;
const COLS = 5;
const RUN_TAB = 'SHARED RUNS';
const RUN_KEEP_DAYS = 3;
const RUN_COLS = 5; // Date, Kind, Saved at, Part, Data
const PART = 45000; // a cell holds at most 50,000 characters; each part starts with ~ so Sheets never reads it as a formula or number

function sheet_() {
  const ss = SpreadsheetApp.getActive();
  let sh = ss.getSheetByName(TAB);
  if (!sh) {
    sh = ss.insertSheet(TAB);
    sh.getRange('A:E').setNumberFormat('@'); // keep dates and van numbers as typed
    sh.setFrozenRows(1);
  }
  if (sh.getRange(1, 5).getValue() !== 'Cycle') {
    sh.getRange('E:E').setNumberFormat('@');
    sh.getRange(1, 1, 1, COLS).setValues([['Date', 'Route', 'Van', 'Locked at', 'Cycle']]).setFontWeight('bold');
  }
  return sh;
}

const json_ = (o) => ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
const isDate_ = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ''));
const clean_ = (s) => String(s == null ? '' : s).trim().slice(0, 20);
const group_ = (r) => (r[4] === 'C1' ? 'C1' : 'C0');

function rows_(sh) {
  const n = sh.getLastRow() - 1;
  return n > 0 ? sh.getRange(2, 1, n, COLS).getValues().map((r) => r.map(String)) : [];
}

function groupLock_(rows) {
  if (!rows.length) return null;
  const vans = {};
  for (const r of rows) vans[r[1]] = r[2];
  return { at: rows.map((r) => r[3]).sort()[0], vans };
}
// { at, vans: { route: van } (Cycle 0 + AMXL), c1: { at, vans } | null } for one date, or null.
function lockFor_(rows, date) {
  const mine = rows.filter((r) => r[0] === date);
  if (!mine.length) return null;
  const c0 = groupLock_(mine.filter((r) => group_(r) === 'C0'));
  return { at: c0 ? c0.at : null, vans: c0 ? c0.vans : {}, c1: groupLock_(mine.filter((r) => group_(r) === 'C1')) };
}

function doGet(e) {
  const date = e && e.parameter && e.parameter.date;
  if (!isDate_(date)) return json_({ ok: false, error: 'bad date' });
  return json_({ ok: true, v: VERSION, lock: lockFor_(rows_(sheet_()), date) });
}

// ---------- shared runs (version 3) ----------
function runSheet_() {
  const ss = SpreadsheetApp.getActive();
  let sh = ss.getSheetByName(RUN_TAB);
  if (!sh) {
    sh = ss.insertSheet(RUN_TAB);
    sh.getRange('A:E').setNumberFormat('@');
    sh.getRange(1, 1, 1, RUN_COLS).setValues([['Date', 'Kind', 'Saved at', 'Part', 'Data']]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}
function runRows_(sh) {
  const n = sh.getLastRow() - 1;
  return n > 0 ? sh.getRange(2, 1, n, RUN_COLS).getValues().map((r) => r.map(String)) : [];
}
const isKind_ = (k) => k === 'run' || k === 'phones';

// Body (JSON): { run: 'get', key, date, kind } -> { ok, v, at, data } (at/data null if none)
//              { run: 'put', key, date, kind, at, data } -> { ok, v, at, kept }
// A put older than what's saved is ignored (kept: false), so the newest run always wins.
function runPost_(body) {
  const pw = PropertiesService.getScriptProperties().getProperty('RUN_PASSWORD');
  if (!pw) return json_({ ok: false, v: VERSION, error: 'no RUN_PASSWORD set in the script' });
  if (String(body.key || '') !== pw) return json_({ ok: false, v: VERSION, error: 'wrong password' });
  const date = body.date, kind = body.kind;
  if (!isDate_(date) || !isKind_(kind)) return json_({ ok: false, error: 'bad request' });
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sh = runSheet_();
    let rows = runRows_(sh);
    const mine = rows.filter((r) => r[0] === date && r[1] === kind).sort((a, b) => Number(a[3]) - Number(b[3]));
    const savedAt = mine.length ? mine[0][2] : null;
    if (body.run === 'get') {
      return json_({ ok: true, v: VERSION, at: savedAt, data: mine.length ? mine.map((r) => r[4].slice(1)).join('') : null });
    }
    const data = String(body.data || '');
    const at = String(body.at || new Date().toISOString()).slice(0, 30);
    if (!data) return json_({ ok: false, error: 'bad request' });
    if (savedAt && savedAt > at) return json_({ ok: true, v: VERSION, at: savedAt, kept: false });
    const cutoff = Utilities.formatDate(new Date(Date.now() - RUN_KEEP_DAYS * 86400000), 'UTC', 'yyyy-MM-dd');
    const keep = rows.filter((r) => r[0] >= cutoff && !(r[0] === date && r[1] === kind));
    for (let i = 0, p = 0; i < data.length; i += PART, p++) keep.push([date, kind, at, String(p), '~' + data.slice(i, i + PART)]);
    if (rows.length) sh.getRange(2, 1, rows.length, RUN_COLS).clearContent();
    if (keep.length) sh.getRange(2, 1, keep.length, RUN_COLS).setValues(keep);
    return json_({ ok: true, v: VERSION, at, kept: true });
  } finally {
    lock.releaseLock();
  }
}

// Body (JSON): { date, at, vans: { route: van }, replace, group: 'C0' | 'C1' }
// or a shared-run request (has "run"): see runPost_.
function doPost(e) {
  let body;
  try { body = JSON.parse(e.postData.contents); } catch (err) { return json_({ ok: false, error: 'bad request' }); }
  if (body.run) return runPost_(body);
  const date = body.date;
  const group = body.group === 'C1' ? 'C1' : 'C0';
  if (!isDate_(date) || !body.vans || typeof body.vans !== 'object') return json_({ ok: false, error: 'bad request' });
  const entries = Object.entries(body.vans).slice(0, 500)
    .map(([route, van]) => [clean_(route), clean_(van)]).filter(([route, van]) => route && van);
  const at = clean_(body.at) ? String(body.at).slice(0, 30) : new Date().toISOString();

  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sh = sheet_();
    let rows = rows_(sh);
    const cutoff = Utilities.formatDate(new Date(Date.now() - KEEP_DAYS * 86400000), 'UTC', 'yyyy-MM-dd');
    const keep = rows.filter((r) => r[0] >= cutoff && !(body.replace && r[0] === date && group_(r) === group));
    if (keep.length !== rows.length) {
      // Rewrite the tab without old days (and without this day's group when replacing).
      if (rows.length) sh.getRange(2, 1, rows.length, COLS).clearContent();
      if (keep.length) sh.getRange(2, 1, keep.length, COLS).setValues(keep);
      rows = keep;
    }
    // A route already locked that day (in either group) keeps its van.
    const have = new Set(rows.filter((r) => r[0] === date).map((r) => r[1]));
    const add = entries.filter(([route]) => !have.has(route)).map(([route, van]) => [date, route, van, at, group]);
    if (add.length) sh.getRange(rows.length + 2, 1, add.length, COLS).setValues(add);
    return json_({ ok: true, v: VERSION, lock: lockFor_(rows.concat(add), date) });
  } finally {
    lock.releaseLock();
  }
}
