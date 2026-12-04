// Where PDFs live on a phone or tablet: in this browser's own storage, one record per
// paper. A PDF is fetched from Google Drive the first time the paper is opened and kept,
// so it opens again without a connection. (On the Mac, PDFs live in the papers folder:
// lib/files.js.)

import { kvGet, kvUpdate, kvSet } from './db.js';
import { accessToken } from './gauth.js';
import { createDrive, DRIVE_DEFAULTS } from './drive.js';

const DB_NAME = 'papershelf-pdfs';
const STORE = 'pdf';
let dbPromise = null;

function open() {
  dbPromise ||= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

async function run(mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const req = fn(t.objectStore(STORE));
    t.oncomplete = () => resolve(req?.result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('This device is out of storage space.'));
  });
}

export class NeedsSignInError extends Error {
  constructor() {
    super('Sign in to Google to download this paper.');
    this.name = 'NeedsSignInError';
  }
}

/** {paperId: {size, at}} for every PDF kept on this device. */
export const cachedMap = async () => (await kvGet('pdfCache')) || {};
export const cachedIds = async () => new Set(Object.keys(await cachedMap()));

export async function getCachedPdf(id) {
  const bytes = await run('readonly', (s) => s.get(id));
  return bytes || null;
}

export async function cachePdf(id, bytes) {
  await run('readwrite', (s) => s.put(bytes, id));
  await kvUpdate('pdfCache', (map) => ({ ...(map || {}), [id]: { size: bytes.byteLength, at: Date.now() } }));
}

export async function dropPdf(id) {
  await run('readwrite', (s) => s.delete(id));
  await kvUpdate('pdfCache', (map) => { const next = { ...(map || {}) }; delete next[id]; return next; });
}

/** Removes downloaded PDFs. Papers saved on this device and not uploaded yet are kept. */
export async function clearPdfs(keepIds = new Set()) {
  const map = await cachedMap();
  let freed = 0;
  for (const [id, info] of Object.entries(map)) {
    if (keepIds.has(id)) continue;
    await dropPdf(id);
    freed += info.size || 0;
  }
  await clearReadingViews();
  return freed;
}

// --- reading views (arXiv papers as a page) ---------------------------------------------
//
// The text of a paper opened in the reading view is kept by lib/arxivhtml.js and its
// figures by the service worker (sw.js), both in one browser cache. Opening a paper only
// loads the figures scrolled past, so the rest is fetched here, once per paper.

const READING_CACHE = 'papershelf-reading-v1';

/** Makes a paper's reading view complete on this device. Does nothing when it already
 *  is, when the paper is not from arXiv, or when no service worker is there to keep figures. */
export async function keepReadingView(paper) {
  try {
    if (!paper?.arxivId || !globalThis.navigator?.serviceWorker?.controller) return false;
    if (((await kvGet('readKept')) || {})[paper.id]) return true;
    const { prefetchArticle } = await import('./arxivhtml.js');
    const result = await prefetchArticle(paper.arxivId);
    // A figure or two that arXiv does not have is how the paper is; many failing means the
    // connection went away, and the next opening tries again.
    if (result.stored === false || result.failed > Math.max(1, result.total * 0.1)) return false;
    await kvUpdate('readKept', (map) => ({ ...(map || {}), [paper.id]: Date.now() }));
    return true;
  } catch {
    return false; // offline, or arXiv has no page for it: the PDF is the offline copy
  }
}

async function clearReadingViews() {
  try {
    await kvSet('readKept', {});
    await globalThis.caches?.delete(READING_CACHE);
  } catch {}
}

/** Papers the user asked to keep on this device: sync downloads them without being opened. */
export const keepIds = async () => new Set((await kvGet('keepIds')) || []);
export async function setKeep(id, on) {
  await kvUpdate('keepIds', (list) => {
    const set = new Set(list || []);
    if (on) set.add(id); else set.delete(id);
    return [...set];
  });
}

async function drive() {
  return createDrive({ getToken: accessToken, base: { ...DRIVE_DEFAULTS, ...((await kvGet('driveBase')) || {}) } });
}

/** The paper's PDF: from this device if it is here, otherwise from Drive (and then kept). */
export async function readPdf(paper, { onProgress } = {}) {
  const local = await getCachedPdf(paper.id);
  if (local) return local;
  if (!paper.driveId) {
    throw new Error(paper.stub
      ? 'This paper was saved from a link. Its PDF arrives after Papershelf has been open on your Mac.'
      : 'This paper has no PDF in Google Drive yet. Open Papershelf on your Mac so it can upload it.');
  }
  if (navigator.onLine === false) throw new Error('You are offline, and this paper is not kept on this device.');
  if (!(await accessToken())) throw new NeedsSignInError();
  const bytes = await (await drive()).download(paper.driveId, { onProgress });
  try { await cachePdf(paper.id, bytes); } catch (e) { console.warn('Papershelf: could not keep the PDF on this device', e); }
  return bytes;
}

/** Asks the browser not to evict downloaded papers when the device runs low on space. */
export async function askToPersist() {
  try {
    if (await kvGet('persistAsked')) return;
    await kvSet('persistAsked', true);
    await navigator.storage?.persist?.();
  } catch {}
}
