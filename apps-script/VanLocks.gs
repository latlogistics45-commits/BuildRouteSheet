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
 * between computers, in the SHARED RUNS tab (created on first use). They
 * hold drivers' names and phone numbers, so they need a password: in the Apps Script editor,
 * Project Settings (gear) > Script Properties > Add script property: RUN_PASSWORD = a password
 * of your choice. Type the same password in the app's Settings > "Shared run password" on
 * each computer. No RUN_PASSWORD = runs are not shared (van locks still work).
 *
 * Version 4: SHARED RUNS keeps only 3 days (today and the 2 days before, in the script's
 * time zone); older rows are removed on every shared-run save or read, so the tab never needs
 * cleaning by hand. A run takes several rows (one per part): if some are deleted by hand,
 * that copy is reported as damaged instead of breaking the app, and the next Run replaces it.
 */
const TAB = 'VAN LOCKS';
const KEEP_DAYS = 30;
const VERSION = 4;
const COLS = 5;
const RUN_TAB = 'SHARED RUNS';
const RUN_KEEP_DAYS = 3; // today + the 2 days before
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

// ---------- shared runs (version 3, cleanup + damage check in version 4) ----------
const RUN_HEAD = ['Date', 'Kind', 'Saved at', 'Part', 'Data'];
function runSheet_() {
  const ss = SpreadsheetApp.getActive();
  let sh = ss.getSheetByName(RUN_TAB);
  if (!sh) {
    sh = ss.insertSheet(RUN_TAB);
    sh.getRange('A:E').setNumberFormat('@');
    sh.getRange(1, 1, 1, RUN_COLS).setValues([RUN_HEAD]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  if (String(sh.getRange(1, 1).getValue()) !== 'Date') {
    // The header row was deleted: put it back above the data, so no part is skipped.
    sh.insertRowBefore(1);
    sh.getRange(1, 1, 1, RUN_COLS).setValues([RUN_HEAD]).setFontWeight('bold');
  }
  return sh;
}
// First date kept: today and the RUN_KEEP_DAYS - 1 days before, in the script's time zone.
function runCutoff_() {
  return Utilities.formatDate(new Date(Date.now() - (RUN_KEEP_DAYS - 1) * 86400000), Session.getScriptTimeZone(), 'yyyy-MM-dd');
}
// Rewrites the tab with only these rows.
function writeRuns_(sh, oldCount, keep) {
  if (oldCount) sh.getRange(2, 1, oldCount, RUN_COLS).clearContent();
  if (keep.length) sh.getRange(2, 1, keep.length, RUN_COLS).setValues(keep);
}
// The saved copy of one date + kind: its newest parts joined in order. If parts were deleted
// the joined text isn't valid JSON any more, and it is reported as damaged.
function savedRun_(rows, date, kind) {
  const mine = rows.filter((r) => r[0] === date && r[1] === kind);
  if (!mine.length) return { at: null, data: null };
  const at = mine.map((r) => r[2]).sort().pop();
  const data = mine.filter((r) => r[2] === at).sort((a, b) => Number(a[3]) - Number(b[3]))
    .map((r) => r[4].replace(/^~/, '')).join('');
  try { JSON.parse(data); } catch (err) { return { at, data: null, damaged: true }; }
  return { at, data };
}
function runRows_(sh) {
  const n = sh.getLastRow() - 1;
  return n > 0 ? sh.getRange(2, 1, n, RUN_COLS).getValues().map((r) => r.map(String)) : [];
}
const isKind_ = (k) => k === 'run' || k === 'phones';

// Body (JSON): { run: 'get', key, date, kind } -> { ok, v, at, data, damaged } (at/data null if none or damaged)
//              { run: 'put', key, date, kind, at, data } -> { ok, v, at, kept }
// A put older than a good saved copy is ignored (kept: false), so the newest run always wins;
// a damaged copy never blocks a put. Both drop rows older than RUN_KEEP_DAYS.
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
    const rows = runRows_(sh);
    // Only the last RUN_KEEP_DAYS days stay (blank rows left by hand edits go too).
    const cutoff = runCutoff_();
    const fresh = rows.filter((r) => isDate_(r[0]) && r[0] >= cutoff);
    const pruned = fresh.length !== rows.length;
    const saved = savedRun_(fresh, date, kind);
    if (body.run === 'get') {
      if (pruned) writeRuns_(sh, rows.length, fresh);
      return json_({ ok: true, v: VERSION, at: saved.data ? saved.at : null, data: saved.data, damaged: !!saved.damaged });
    }
    const data = String(body.data || '');
    const at = String(body.at || new Date().toISOString()).slice(0, 30);
    if (!data) return json_({ ok: false, error: 'bad request' });
    if (saved.data && saved.at > at) {
      if (pruned) writeRuns_(sh, rows.length, fresh);
      return json_({ ok: true, v: VERSION, at: saved.at, kept: false });
    }
    const keep = fresh.filter((r) => !(r[0] === date && r[1] === kind));
    for (let i = 0, p = 0; i < data.length; i += PART, p++) keep.push([date, kind, at, String(p), '~' + data.slice(i, i + PART)]);
    writeRuns_(sh, rows.length, keep);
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
