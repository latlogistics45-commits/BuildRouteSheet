// Build Route Sheet: runs in the Cortex routes page before Cortex's own code (document_start,
// page JS world). It only does anything in tabs the extension opened itself, which carry
// "brs=1" in the URL; in your normal Cortex tabs it returns immediately.
//
// It keeps a copy of Cortex's route-summaries response, which has each route's centroid
// and the drivers' phone numbers. When the extension opens a route's own page, it also boils
// that route's route-details response down to what the app needs: where its stops are (rounded
// to ~1 km, for the winter-pass and distance checks) and the cubic feet of its packages (from
// each package's length x width x height, for "biggest route gets the biggest van").
(() => {
  if (!/[?&]brs=1(&|$)/.test(location.search)) return;
  const store = (window.__brsRouteSummaries = []);
  const stops = (window.__brsStops = {}); // routeId -> { route, pts, cuft, pkgs, sized }
  const summarize = (j) => {
    const d = j.rmsRouteDetails || {};
    const addr = new Map();
    for (const a of Array.isArray(j.addresses) ? j.addresses : Object.values(j.addresses || {})) {
      if (a && a.addressId) addr.set(a.addressId, a);
    }
    const seen = new Set(), pts = [];
    let cuIn = 0, pkgs = 0, sized = 0;
    for (const s of d.stops || []) {
      const a = addr.get(s.addressId), g = a && a.geocode;
      if (g && g.latitude != null && g.longitude != null) {
        const p = [Math.round(g.latitude * 100) / 100, Math.round(g.longitude * 100) / 100];
        const k = p.join();
        if (!seen.has(k)) { seen.add(k); pts.push(p); }
      }
      for (const t of s.tasks || []) {
        if (t.taskType !== 'DROP_OFF') continue; // each package also has a PICK_UP at the station
        pkgs++;
        const l = +t.length, w = +t.width, h = +t.height;
        if (l > 0 && w > 0 && h > 0) { cuIn += /CM/i.test(t.volumeUnit || '') ? (l * w * h) / 16.387 : l * w * h; sized++; }
      }
    }
    return { route: d.routeCode, pts, cuft: Math.round((cuIn / 1728) * 10) / 10, pkgs, sized };
  };
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__brsUrl = String(url);
    return origOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    const url = this.__brsUrl || '';
    if (url.includes('/route-summaries')) {
      this.addEventListener('load', () => {
        if (this.status === 200) store.push({ url, text: this.responseText });
      });
    } else if (url.includes('/route-details')) {
      this.addEventListener('load', () => {
        if (this.status !== 200) return;
        try {
          const j = JSON.parse(this.responseText);
          const id = new URL(url, location.origin).searchParams.get('routeId') || (j.rmsRouteDetails || {}).routeId;
          if (id) stops[id] = summarize(j);
        } catch (e) { /* that route just has no stop data */ }
      });
    }
    return origSend.apply(this, arguments);
  };
})();
