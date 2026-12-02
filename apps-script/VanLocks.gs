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
 */
const TAB = 'VAN LOCKS';
const KEEP_DAYS = 30;
const VERSION = 2;
const COLS = 5;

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

// Body (JSON): { date, at, vans: { route: van }, replace, group: 'C0' | 'C1' }
function doPost(e) {
  let body;
  try { body = JSON.parse(e.postData.contents); } catch (err) { return json_({ ok: false, error: 'bad request' }); }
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
