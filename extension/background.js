'use strict';

// Build Route Sheet extension: background worker.
//
// The app itself is a web page hosted from the GitHub repo (APP_URL), so app changes go
// live for everyone on refresh. This extension only does the part a web page can't:
// Cortex signs its data requests per session, so the worker opens the two Cortex pages for
// the chosen date in background tabs, clicks the same buttons a person would (Routes
// download icon; Dispatch > Export schedule > Download), catches the .xlsx file each page
// builds plus the route locations and the fleet list, closes the tabs and hands everything to the app page
// through app-bridge.js. Nothing is saved to the Downloads folder.

const APP_URL = 'https://latlogistics45-commits.github.io/BuildRouteSheet/';
const SERVICE_AREA = 'a3b2e2b3-eb6b-42bd-b37b-560d5c39e4d8';
const CORTEX = 'https://logistics.amazon.com/';

chrome.action.onClicked.addListener(async () => {
  const [existing] = await chrome.tabs.query({ url: APP_URL + '*' });
  if (existing) {
    await chrome.tabs.update(existing.id, { active: true });
    await chrome.windows.update(existing.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url: APP_URL });
  }
});

// app-bridge.js opens a port per pull: {date, what} in; {type:'progress', text} and
// {type:'result', ok, files | phones | error} out. what = 'phones' only reads the drivers
// on each route and their work phone numbers (the end-of-day "Final" check); what = 'fleet'
// only reads the fleet list (the app's Fleet popup); anything else is the normal two-file pull,
// and what = 'stops' also reads every route's stops (winter passes, cubic feet; ~1.5 s a route,
// two at a time), except the routes listed in skip.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'pullCortex') return;
  let open = true;
  port.onDisconnect.addListener(() => { open = false; });
  const send = (msg) => { if (open) port.postMessage(msg); };
  port.onMessage.addListener((msg) => {
    const progress = (text) => send({ type: 'progress', text });
    const what = msg && msg.what;
    const job = what === 'phones'
      ? pullPhones(msg.date, progress).then((phones) => ({ type: 'result', ok: true, phones }))
      : what === 'fleet'
        ? pullFleet(msg.date, progress).then((vehicles) => ({ type: 'result', ok: true, vehicles }))
        : pull(msg && msg.date, progress, what === 'stops', Array.isArray(msg && msg.skip) ? msg.skip.map(String) : []).then((files) => ({ type: 'result', ok: true, files }));
    job.then(send)
      .catch((e) => send({ type: 'result', ok: false, error: e.message }));
  });
});

async function pull(date, progress, withStops, skip) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) throw new Error('bad date ' + date);
  progress(`Opening Cortex for ${date}…`);
  let done = 0;
  const step = async (kind) => {
    const f = await grab(kind, date, kind === 'routes' && withStops ? progress : null, skip);
    done++;
    // With stops, the routes tab finishes last and reports its own progress.
    if (!withStops || kind === 'routes') progress(done === 1 ? 'Got one file, waiting for the other…' : 'Building the sheet…');
    return f;
  };
  return Promise.all([step('routes'), step('dispatch')]);
}

// Final check: the drivers on each route and their work phone numbers, from the routes
// page's own route-summaries data (kept by cortex-hook.js). Nothing is downloaded.
async function pullPhones(date, progress) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) throw new Error('bad date ' + date);
  progress(`Reading drivers and phone numbers for ${date} from Cortex…`);
  return grab('phones', date);
}

// Fleet popup: just the vehicle list (number, type, operational / grounded). Changes nothing.
async function pullFleet(date, progress) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) throw new Error('bad date ' + date);
  progress('Reading the fleet list from Cortex…');
  return (await grab('fleet', date)).vehicles;
}

// stopsProgress: only for the routes tab, when the app asked for each route's stops too.
async function grab(kind, date, stopsProgress, skip) {
  const url = kind !== 'dispatch'
    ? `${CORTEX}operations/execution/dv/routes?selectedDay=${date}&serviceAreaId=${SERVICE_AREA}&brs=1`
    : `${CORTEX}dispatch?serviceAreaId=${SERVICE_AREA}&date=${date}`;
  const label = { routes: 'Routes download', phones: 'Phone numbers', fleet: 'Fleet list' }[kind] || 'Schedule export';
  const tab = await chrome.tabs.create({ url, active: false });
  try {
    await waitForLoad(tab.id, 60000);
    const t = await chrome.tabs.get(tab.id);
    if (!t.url || !t.url.startsWith(CORTEX) || /signin|login|\/ap\//i.test(t.url)) {
      throw new Error('you are not logged in to Cortex. Log in at logistics.amazon.com, then click "Run".');
    }
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: 'MAIN',
      func: kind === 'phones' ? pagePhones : kind === 'fleet' ? pageFleet : pageGrab,
      args: [kind, date],
    });
    const r = res && res.result;
    if (!r) throw new Error(`${label}: no result from the Cortex page`);
    if (r.error) throw new Error(`${label}: ${r.error}`);
    if (stopsProgress) r.stops = await readStops(tab.id, date, stopsProgress, skip, url);
    return r;
  } finally {
    chrome.tabs.remove(tab.id).catch(() => {});
  }
}

// How many routes are read at the same time: one Cortex tab each. Kept low so Cortex isn't
// pushed hard; if the extra tab fails, the routes tab finishes the rest on its own.
const STOP_TABS = 2;

// Opens each route's own page in Cortex, a few routes per call so the app can show progress;
// cortex-hook.js boils each route-details answer down. Routes named in skip (the app already
// has them from today's earlier run: their vans are locked) aren't opened. Returns
// [{ route, pts, cuft, pkgs, sized }] (empty when every route was skipped), or null if
// Cortex didn't give any.
async function readStops(tabId, date, progress, skip, url) {
  const run = async (tab, func, args) => {
    const [res] = await chrome.scripting.executeScript({ target: { tabId: tab }, world: 'MAIN', func, args });
    return res && res.result;
  };
  const list = await run(tabId, pageStopIds, [date, skip || []]).catch(() => null);
  if (!list || list.error) return null;
  const queue = [...list.ids], total = queue.length;
  let done = 0;
  const kept = list.skipped ? ` (${list.skipped} kept from earlier today)` : '';
  const say = () => progress(`Reading each route's stops in Cortex, ${STOP_TABS} at a time (winter passes, package sizes): ${done} of ${total}${kept}…`);
  say();
  // Each tab takes the next few routes from the shared queue; a failed call hands its routes back.
  const work = async (tab) => {
    while (queue.length) {
      const chunk = queue.splice(0, 3);
      const r = await run(tab, pageStops, [chunk]).catch(() => null);
      if (!r || r.error) { queue.unshift(...chunk); return false; }
      done += chunk.length;
      say();
    }
    return true;
  };
  const helpers = [], busy = [];
  let finished = false;
  const helper = async () => {
    const t = await chrome.tabs.create({ url, active: false });
    helpers.push(t.id);
    if (finished) { chrome.tabs.remove(t.id).catch(() => {}); return; }
    await waitForLoad(t.id, 60000);
    const ok = await run(t.id, pageReady, []).catch(() => null);
    if (!ok || !ok.ready || finished || !queue.length) return;
    const w = work(t.id);
    busy.push(w);
    await w;
  };
  try {
    if (total > 3) for (let i = 1; i < STOP_TABS; i++) helper().catch(() => {});
    await work(tabId);
    // The routes tab has run out of routes: wait only for a helper tab still reading some (a
    // helper still loading is left behind), then finish anything a helper handed back.
    await Promise.all(busy);
    if (queue.length) await work(tabId);
    finished = true;
    const seen = new Map();
    for (const tab of [tabId, ...helpers]) {
      const all = await run(tab, pageStopsRead, []).catch(() => null);
      for (const s of (all && all.stops) || []) if (!seen.has(s.route)) seen.set(s.route, s);
    }
    const stops = [...seen.values()];
    return stops.length || !total ? stops : null;
  } finally {
    finished = true;
    for (const id of helpers) chrome.tabs.remove(id).catch(() => {});
  }
}

// Runs inside the Cortex routes page (page's own JS world). Must be self-contained.
// The route ids to open for the date, leaving out the route codes in skip.
async function pageStopIds(date, skip) {
  try {
    if (!window.__brsStops) return { error: 'the extension could not watch the routes page' };
    const s = (window.__brsRouteSummaries || []).filter((x) => x.url.includes('localDate=' + date)).pop();
    if (!s) return { error: 'no routes' };
    const all = (JSON.parse(s.text).rmsRouteSummaries || []).filter((r) => r.routeId && r.routeCode);
    const ids = all.filter((r) => !skip.includes(r.routeCode)).map((r) => r.routeId);
    return { ids, skipped: all.length - ids.length };
  } catch (e) {
    return { error: e.message };
  }
}

// Runs inside an extra Cortex routes tab: waits until the page's own app has started
// (it has asked for the route list), so its router can open routes.
async function pageReady() {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const end = Date.now() + 30000;
  while (Date.now() < end) {
    if (window.__brsStops && (window.__brsRouteSummaries || []).length) { await sleep(1000); return { ready: true }; }
    await sleep(250);
  }
  return { ready: false };
}

// Runs inside a Cortex routes tab: opens each route in ids in turn.
async function pageStops(ids) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    if (!window.__brsStops) return { error: 'the extension could not watch the routes page' };
    for (const id of ids) {
      if (window.__brsStops[id]) continue;
      // The page's own router opens the route (its data requests are signed by the page).
      history.pushState({}, '', '/operations/execution/dv/routes/' + encodeURIComponent(id) + location.search);
      window.dispatchEvent(new PopStateEvent('popstate', { state: {} }));
      const until = Date.now() + 15000;
      while (!window.__brsStops[id] && Date.now() < until) await sleep(150);
    }
    return { ok: true };
  } catch (e) {
    return { error: e.message };
  }
}

// Runs inside a Cortex routes tab: everything it has read.
function pageStopsRead() {
  return { stops: Object.values(window.__brsStops || {}).filter((s) => s && s.route) };
}

function waitForLoad(tabId, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error('Cortex took too long to load')); }, ms);
    const listener = (id, info) => { if (id === tabId && info.status === 'complete') { cleanup(); resolve(); } };
    const cleanup = () => { clearTimeout(timer); chrome.tabs.onUpdated.removeListener(listener); };
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.get(tabId).then((t) => { if (t.status === 'complete') { cleanup(); resolve(); } }).catch(() => {});
  });
}

// Runs inside the Cortex page (page's own JS world). Must be self-contained.
async function pageGrab(kind, date) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, ms, what) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const v = fn();
      if (v) return v;
      await sleep(250);
    }
    throw new Error('timed out waiting for ' + what);
  };
  const buttons = () => [...document.querySelectorAll('button')];
  const byText = (re) => buttons().find((b) => re.test(b.textContent.trim()));

  try {
    // Catch the file the page builds (a Blob) instead of letting it save to Downloads.
    let armed = false, captured = null, fileName = null, centroids = null, vehicles = null;
    const origCreate = URL.createObjectURL;
    URL.createObjectURL = function (obj) {
      const u = origCreate.apply(this, arguments);
      if (armed && obj instanceof Blob && obj.size > 0 && !captured) captured = { blob: obj, url: u };
      return u;
    };
    const ours = (a) => captured && a.href === captured.url;
    const origClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      if (ours(this)) { fileName = this.download; return; }
      return origClick.apply(this, arguments);
    };
    const origDispatch = EventTarget.prototype.dispatchEvent;
    EventTarget.prototype.dispatchEvent = function (ev) {
      if (this instanceof HTMLAnchorElement && ev && ev.type === 'click' && ours(this)) { fileName = this.download; return true; }
      return origDispatch.apply(this, arguments);
    };

    if (kind === 'routes') {
      // The fleet list (vehicle numbers, type, operational / grounded) for van assignment.
      // Any Cortex page can ask for it, so it comes along with the routes tab.
      const fleet = (async () => {
        const out = [];
        let key = null;
        for (let page = 0; page < 20; page++) {
          const q = 'vehicleStatuses=ACTIVE,MAINTENANCE,PENDING' + (key ? '&continuationKey=' + encodeURIComponent(key) : '');
          const res = await fetch('/fleet-management/api/vehicles?' + q, { credentials: 'include' });
          if (!res.ok) throw new Error('fleet list HTTP ' + res.status);
          const d = ((await res.json()) || {}).data || {};
          for (const v of d.vehicles || []) {
            out.push({
              id: v.dspVehicleId, status: v.status, operational: v.operationalStatus,
              serviceType: v.serviceType, make: v.make, model: v.model,
            });
          }
          key = d.continuationKey;
          if (!key) break;
        }
        return out;
      })().catch((e) => ({ error: e.message }));
      const btn = await until(() => document.querySelector('button[aria-describedby="download_button_tooltip"]'), 60000, 'the Routes download button');
      await until(() => performance.getEntriesByType('resource').some((e) => e.name.includes('/route-summaries')), 60000, 'the routes to load');
      // cortex-hook.js keeps the route-summaries response; wait for the one for our date
      const forDate = () => (window.__brsRouteSummaries || []).filter((s) => s.url.includes('localDate=' + date)).pop();
      if (window.__brsRouteSummaries) await until(forDate, 20000, 'the route locations').catch(() => {});
      await sleep(1500); // let the list finish rendering
      const s = forDate();
      if (s) {
        try {
          centroids = (JSON.parse(s.text).rmsRouteSummaries || [])
            .filter((r) => r.routeCode && r.centroid && r.centroid.latitude != null)
            .map((r) => ({ route: r.routeCode, lat: r.centroid.latitude, lon: r.centroid.longitude }));
        } catch (e) { /* leave centroids null; the app says the KF check is unavailable */ }
      }
      vehicles = await fleet;
      armed = true;
      btn.click();
    } else {
      const ex = await until(() => { const b = byText(/^Export schedule$/); return b && !b.disabled && b; }, 60000, 'the Export schedule button');
      await until(() => /\b\d+\s+routes?\b|no routes|no blocks/i.test(document.body.innerText), 30000, 'the schedule to load').catch(() => {});
      await sleep(1000);
      const skip = byText(/^Skip for now$/); // first-visit "Welcome to Daily Dispatch" popup
      if (skip) { skip.click(); await sleep(400); }
      ex.click();
      const dl = await until(() => byText(/^Download$/), 15000, 'the Download button in the Export dialog');
      armed = true;
      dl.click();
    }

    await until(() => captured, 30000, 'the file');
    await sleep(300); // let the page set the file name
    const bytes = new Uint8Array(await captured.blob.arrayBuffer());
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return { name: fileName || (kind === 'routes' ? 'Routes.xlsx' : 'Dispatch.xlsx'), b64: btoa(bin), centroids, vehicles };
  } catch (e) {
    return { error: e.message };
  }
}

// Runs inside the Cortex routes page (page's own JS world). Must be self-contained.
// route-summaries lists, per route, its transporters (driver ids in order; more than one
// when the route was rescued / split) and, at the top level, each transporter's name and
// work phone number (there once the driver has signed in).
async function pagePhones(kind, date) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    const forDate = () => (window.__brsRouteSummaries || []).filter((s) => s.url.includes('localDate=' + date)).pop();
    const end = Date.now() + 60000;
    while (!forDate() && Date.now() < end) await sleep(250);
    if (!window.__brsRouteSummaries) return { error: 'the extension could not watch the routes page (reload the extension and try again)' };
    if (!forDate()) return { error: 'timed out waiting for the routes to load' };
    await sleep(1500); // a later answer for the same date may still come in
    const d = JSON.parse(forDate().text);
    const people = (d.transporters || []).map((t) => ({
      id: t.transporterId, first: t.firstName || '', last: t.lastName || '', phone: t.workPhoneNumber || '',
    }));
    const routes = (d.rmsRouteSummaries || []).filter((r) => r.routeCode).map((r) => ({
      route: r.routeCode, ids: (r.transporters || []).map((t) => t.transporterId).filter(Boolean),
    }));
    return { routes, people };
  } catch (e) {
    return { error: e.message };
  }
}

// Runs inside a Cortex page (page's own JS world). Must be self-contained. The fleet list
// only needs a logged-in Cortex page to ask from; nothing is clicked or downloaded.
async function pageFleet() {
  try {
    const out = [];
    let key = null;
    for (let page = 0; page < 20; page++) {
      const q = 'vehicleStatuses=ACTIVE,MAINTENANCE,PENDING' + (key ? '&continuationKey=' + encodeURIComponent(key) : '');
      const res = await fetch('/fleet-management/api/vehicles?' + q, { credentials: 'include' });
      if (!res.ok) return { error: 'fleet list HTTP ' + res.status };
      const d = ((await res.json()) || {}).data || {};
      for (const v of d.vehicles || []) {
        out.push({
          id: v.dspVehicleId, status: v.status, operational: v.operationalStatus,
          serviceType: v.serviceType, make: v.make, model: v.model,
        });
      }
      key = d.continuationKey;
      if (!key) break;
    }
    return { vehicles: out };
  } catch (e) {
    return { error: e.message };
  }
}
