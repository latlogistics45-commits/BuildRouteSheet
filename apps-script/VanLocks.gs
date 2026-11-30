/**
 * Build Route Sheet: shared Cycle 0 + AMXL van lock.
 *
 * Paste this into the drivers Google Sheet (Extensions > Apps Script), then
 * Deploy > New deployment > Web app, Execute as: Me, Who has access: Anyone.
 * Copy the web app URL (ends in /exec) into the app's Settings > "Van lock script URL".
 *
 * It only ever touches the VAN LOCKS tab (created on first use): one row per locked
 * route per day. Rows already there are never changed by a normal save, so the first
 * van saved for a route wins, whichever computer saved it. "Lock these" in the app
 * (replace) clears that day's rows and saves the new set.
 */
const TAB = 'VAN LOCKS';
const KEEP_DAYS = 30;

function sheet_() {
  const ss = SpreadsheetApp.getActive();
  let sh = ss.getSheetByName(TAB);
  if (!sh) {
    sh = ss.insertSheet(TAB);
    sh.getRange('A:D').setNumberFormat('@'); // keep dates and van numbers as typed
    sh.getRange(1, 1, 1, 4).setValues([['Date', 'Route', 'Van', 'Locked at']]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}

const json_ = (o) => ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
const isDate_ = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ''));
const clean_ = (s) => String(s == null ? '' : s).trim().slice(0, 20);

function rows_(sh) {
  const n = sh.getLastRow() - 1;
  return n > 0 ? sh.getRange(2, 1, n, 4).getValues().map((r) => r.map(String)) : [];
}

// { at, vans: { route: van } } for one date, or null.
function lockFor_(rows, date) {
  const mine = rows.filter((r) => r[0] === date);
  if (!mine.length) return null;
  const vans = {};
  for (const r of mine) vans[r[1]] = r[2];
  return { at: mine.map((r) => r[3]).sort()[0], vans };
}

function doGet(e) {
  const date = e && e.parameter && e.parameter.date;
  if (!isDate_(date)) return json_({ ok: false, error: 'bad date' });
  return json_({ ok: true, lock: lockFor_(rows_(sheet_()), date) });
}

// Body (JSON): { date, at, vans: { route: van }, replace }
function doPost(e) {
  let body;
  try { body = JSON.parse(e.postData.contents); } catch (err) { return json_({ ok: false, error: 'bad request' }); }
  const date = body.date;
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
    const keep = rows.filter((r) => r[0] >= cutoff && !(body.replace && r[0] === date));
    if (keep.length !== rows.length) {
      // Rewrite the tab without old days (and without this day's rows when replacing).
      if (rows.length) sh.getRange(2, 1, rows.length, 4).clearContent();
      if (keep.length) sh.getRange(2, 1, keep.length, 4).setValues(keep);
      rows = keep;
    }
    const have = new Set(rows.filter((r) => r[0] === date).map((r) => r[1]));
    const add = entries.filter(([route]) => !have.has(route)).map(([route, van]) => [date, route, van, at]);
    if (add.length) sh.getRange(rows.length + 2, 1, add.length, 4).setValues(add);
    return json_({ ok: true, lock: lockFor_(rows.concat(add), date) });
  } finally {
    lock.releaseLock();
  }
}
