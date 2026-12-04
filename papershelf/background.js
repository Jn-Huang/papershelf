// Service worker: owns the chrome.* side of saving. The heavy work (network,
// PDF parsing, file writes) happens in the offscreen document, which has a DOM
// and outlives the popup.

import { scrapeDoc } from './lib/scrape.js';
import { listPapers, onChange, kvGet, kvDel } from './lib/db.js';
import { parseArxivId } from './lib/meta.js';
import { normUrl } from './lib/paper.js';
import { renewInBackground } from './lib/gauth.js';

const LIBRARY_URL = chrome.runtime.getURL('library/library.html');
const OFFSCREEN_URL = 'offscreen/offscreen.html';

// --- library tab ----------------------------------------------------------------

async function openLibrary() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['TAB'] });
  const open = contexts.find((c) => c.documentUrl?.startsWith(LIBRARY_URL) && c.tabId >= 0);
  if (open) {
    await chrome.tabs.update(open.tabId, { active: true });
    await chrome.windows.update(open.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url: LIBRARY_URL });
  }
}

chrome.runtime.onInstalled.addListener((details) => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'open-library', title: 'Open Papershelf library', contexts: ['action'] });
  });
  if (details.reason === 'install') chrome.tabs.create({ url: `${LIBRARY_URL}#welcome` });
});

// "Finish update" in the library reloads the extension, which closes its tabs: bring the library back.
(async () => {
  const asked = await kvGet('reopenLibrary');
  if (!asked) return;
  await kvDel('reopenLibrary');
  if (Date.now() - asked < 60000) openLibrary();
})();

chrome.contextMenus.onClicked.addListener((info) => {
  if (info.menuItemId === 'open-library') openLibrary();
});

chrome.commands.onCommand.addListener((command) => {
  if (command === 'open-library') openLibrary();
});

// --- offscreen document -------------------------------------------------------------

let creatingOffscreen = null;

async function ensureOffscreen() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (contexts.length) return;
  creatingOffscreen ||= chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ['DOM_PARSER', 'WORKERS', 'BLOBS'],
    justification: 'Parse paper metadata and PDFs, and write them to the papers folder.',
  }).finally(() => { creatingOffscreen = null; });
  await creatingOffscreen;
}

async function askOffscreen(message) {
  await ensureOffscreen();
  for (let attempt = 0; ; attempt++) {
    try {
      return await chrome.runtime.sendMessage({ ...message, target: 'offscreen' });
    } catch (e) {
      // The document exists but its listener is not registered yet.
      if (attempt >= 20 || !/Receiving end does not exist/i.test(String(e?.message))) throw e;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

// --- saving -----------------------------------------------------------------------

const saving = new Map(); // tabId -> in-flight save, so a double click doesn't save twice

async function saveTab(tabId) {
  const tab = await chrome.tabs.get(tabId);
  let page = null;
  try {
    const [injection] = await chrome.scripting.executeScript({ target: { tabId }, func: scrapeDoc });
    page = injection?.result || null;
  } catch {
    // Chrome's PDF viewer and restricted pages refuse scripts; the URL is enough for PDFs.
  }
  const result = await askOffscreen({ type: 'ingest', tab: { url: tab.url, title: tab.title }, page });
  if (result?.ok) {
    setBadge(tabId, true);
    // Send the new paper to Drive right away, so the phone has it even if the library is never opened.
    if (result.status !== 'duplicate') askOffscreen({ type: 'sync' }).catch(() => {});
  }
  return result;
}

function setBadge(tabId, saved) {
  chrome.action.setBadgeBackgroundColor({ tabId, color: '#2f7d4f' }).catch(() => {});
  chrome.action.setBadgeTextColor?.({ tabId, color: '#ffffff' }).catch(() => {});
  chrome.action.setBadgeText({ tabId, text: saved ? '✓' : '' }).catch(() => {});
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.target !== 'background') return false;
  (async () => {
    if (msg.type === 'save-tab') {
      if (!saving.has(msg.tabId)) {
        saving.set(msg.tabId, saveTab(msg.tabId).finally(() => saving.delete(msg.tabId)));
      }
      return saving.get(msg.tabId);
    }
    if (msg.type === 'open-library') {
      await openLibrary();
      return { ok: true };
    }
    if (msg.type === 'google-token') {
      // The offscreen document cannot talk to Google's sign-in itself.
      return { ok: !!(await renewInBackground()) };
    }
    return { ok: false, error: 'Unknown request.' };
  })().then(sendResponse, (e) => sendResponse({ ok: false, error: e?.message || String(e) }));
  return true;
});

// --- "already saved" badge ----------------------------------------------------------

let savedIndex = null; // Promise<{urls: Set, arxiv: Set}>, rebuilt after the library changes

function getSavedIndex() {
  savedIndex ||= listPapers().then((papers) => {
    const urls = new Set();
    const arxiv = new Set();
    for (const p of papers) {
      if (p.url) urls.add(normUrl(p.url));
      if (p.pdfUrl) urls.add(normUrl(p.pdfUrl));
      if (p.arxivId) arxiv.add(p.arxivId);
    }
    return { urls, arxiv };
  });
  return savedIndex;
}

onChange((msg) => { if (msg.what === 'paper') savedIndex = null; });

chrome.tabs.onUpdated.addListener(async (tabId, change, tab) => {
  if (change.status !== 'complete' || !/^https?:/i.test(tab.url || '')) return;
  try {
    const index = await getSavedIndex();
    const arxivId = parseArxivId(tab.url);
    setBadge(tabId, index.urls.has(normUrl(tab.url)) || (!!arxivId && index.arxiv.has(arxivId)));
  } catch {
    savedIndex = null;
  }
});
