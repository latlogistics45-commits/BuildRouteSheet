// Build Route Sheet: runs in the Cortex routes page before Cortex's own code (document_start,
// page JS world). It only does anything in tabs the extension opened itself, which carry
// "brs=1" in the URL; in your normal Cortex tabs it returns immediately.
//
// It keeps a copy of Cortex's route-summaries response, which has each route's centroid
// (the center of its stops). The app uses that to flag Klamath Falls routes.
(() => {
  if (!/[?&]brs=1(&|$)/.test(location.search)) return;
  const store = (window.__brsRouteSummaries = []);
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__brsUrl = String(url);
    return origOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    if (this.__brsUrl && this.__brsUrl.includes('/route-summaries')) {
      this.addEventListener('load', () => {
        if (this.status === 200) store.push({ url: this.__brsUrl, text: this.responseText });
      });
    }
    return origSend.apply(this, arguments);
  };
})();
