// Hidden document that performs saves and the sync that follows them. It has what the service worker lacks
// (DOMParser, Web Workers for pdf.js, file handles) and is not tied to the popup.

// Register the listener before anything else loads so no message is missed.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.target !== 'offscreen') return false;
  (async () => {
    if (msg.type === 'sync') {
      const [{ runSync }, { extPlatform }] = await Promise.all([import('../lib/sync.js'), import('../lib/platform-ext.js')]);
      return runSync(extPlatform);
    }
    if (msg.type === 'ingest') {
      const { ingestFromTab } = await import('../lib/ingest.js');
      return ingestFromTab(msg.tab, msg.page);
    }
    return { ok: false, error: 'Unknown request.' };
  })().then(sendResponse, (e) => {
    console.error('Papershelf: save failed', e);
    sendResponse({ ok: false, error: e?.message || String(e) });
  });
  return true;
});
