// Build Route Sheet: bridge between the hosted app page and this extension.
//
// Runs only on the app's own address (see manifest "content_scripts"). The page posts
// {source: 'brs-app', type: 'pullCortex', id, date, what}; this script asks the background worker
// to pull that date from Cortex and posts progress and the result back to the page as
// {source: 'brs-ext', id, type: 'progress' | 'result', ...}.
(() => {
  const version = chrome.runtime.getManifest().version;
  // Lets the page see the extension is installed before its own script runs.
  document.documentElement.dataset.brsExtension = version;

  const reply = (msg) => window.postMessage({ source: 'brs-ext', ...msg }, location.origin);
  reply({ type: 'hello', version });

  window.addEventListener('message', (ev) => {
    if (ev.source !== window || ev.origin !== location.origin) return;
    const m = ev.data;
    if (!m || m.source !== 'brs-app') return;
    if (m.type === 'ping') { reply({ type: 'hello', version }); return; }
    if (m.type !== 'pullCortex') return;

    let port;
    try {
      port = chrome.runtime.connect({ name: 'pullCortex' });
    } catch (e) {
      // Extension was reloaded or updated since this page opened.
      reply({ id: m.id, type: 'result', ok: false, error: 'the extension was updated; refresh this page and try again' });
      return;
    }
    let done = false;
    port.onMessage.addListener((msg) => {
      if (msg.type === 'result') done = true;
      reply({ id: m.id, ...msg });
    });
    port.onDisconnect.addListener(() => {
      if (!done) reply({ id: m.id, type: 'result', ok: false, error: 'the extension stopped before finishing; try again' });
    });
    port.postMessage({ date: m.date, what: m.what, skip: m.skip });
  });
})();
