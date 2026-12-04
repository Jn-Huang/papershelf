// IndexedDB is the working copy of the library. It is available in every
// extension context (service worker, popup, pages), so reads never depend on
// folder access. lib/files.js mirrors it to library.json in the papers folder,
// and lib/sync.js keeps it in step with the copy in Google Drive.

import { SPECIAL, stable } from './merge.js';

const DB_NAME = 'papershelf';
const DB_VERSION = 1;

let dbPromise = null;

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const name of ['papers', 'folders', 'fulltext']) {
        if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function wrap(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx(storeNames, mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(storeNames, mode);
    let result;
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('Transaction aborted'));
    Promise.resolve(fn(t)).then((r) => { result = r; }, (e) => { try { t.abort(); } catch {} reject(e); });
  });
}

// --- change notification ----------------------------------------------------

const channel = new BroadcastChannel('papershelf');
const listeners = new Set();
let writeHook = null;

channel.onmessage = (e) => { for (const cb of listeners) cb(e.data, false); };

/** Called with ({what, id}, isLocal) whenever library data changes in any context. */
export function onChange(cb) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** files.js registers the library.json mirror here. */
export function setWriteHook(fn) { writeHook = fn; }

function notify(what, id) {
  const msg = { what, id };
  channel.postMessage(msg);
  for (const cb of listeners) cb(msg, true);
  if (writeHook && what !== 'fulltext' && what !== 'storage' && what !== 'sync') writeHook();
}

export function announce(what, id) { notify(what, id); }

// --- papers -------------------------------------------------------------------

export function newId() { return crypto.randomUUID(); }

// Sync merges two copies of a paper field by field, so every change records when it
// happened: paper.mt[field] for ordinary fields, updatedAt on an edited highlight and
// paper.hlDeleted[id] for a removed one. Done here so no caller can forget it.

// A change made here is the newest there is, also when another device's clock ran ahead
// and stamped the same thing with a time that has not come yet: it is stamped just after.
const later = (now, previous) => Math.max(now, (Number(previous) || 0) + 1);

function stampChanges(prev, next, now) {
  if (!prev) return next; // a new paper has nothing to reconcile with yet
  for (const k of new Set([...Object.keys(prev), ...Object.keys(next)])) {
    if (SPECIAL.has(k)) continue;
    if (stable(prev[k]) !== stable(next[k])) (next.mt ||= {})[k] = later(now, prev.mt?.[k]);
  }
  const before = new Map((prev.highlights || []).map((hl) => [hl.id, hl]));
  const after = new Set();
  for (const hl of next.highlights || []) {
    after.add(hl.id);
    const old = before.get(hl.id);
    if (old && stable({ ...old, updatedAt: 0 }) !== stable({ ...hl, updatedAt: 0 })) hl.updatedAt = later(now, old.updatedAt || old.createdAt);
  }
  for (const [id, old] of before) if (!after.has(id)) (next.hlDeleted ||= {})[id] = later(now, old.updatedAt || old.createdAt);
  return next;
}

export async function listPapers() {
  return tx('papers', 'readonly', (t) => wrap(t.objectStore('papers').getAll()));
}

export async function getPaper(id) {
  return tx('papers', 'readonly', (t) => wrap(t.objectStore('papers').get(id)));
}

/** `raw` stores the record exactly as given: used when it comes from another copy of the library. */
export async function putPaper(paper, { touch = true, silent = false, raw = false } = {}) {
  const now = Date.now();
  if (touch) paper.updatedAt = now;
  await tx('papers', 'readwrite', async (t) => {
    const store = t.objectStore('papers');
    if (!raw) stampChanges(await wrap(store.get(paper.id)), paper, now);
    await wrap(store.put(paper));
  });
  if (!silent) notify('paper', paper.id);
  return paper;
}

/** Read-modify-write in one transaction so tabs don't overwrite each other. */
export async function updatePaper(id, mutate, { touch = true, silent = false } = {}) {
  const paper = await tx('papers', 'readwrite', async (t) => {
    const store = t.objectStore('papers');
    const current = await wrap(store.get(id));
    if (!current) return null;
    const prev = structuredClone(current);
    const next = mutate(current) || current;
    const now = Date.now();
    stampChanges(prev, next, now);
    if (touch) next.updatedAt = now;
    await wrap(store.put(next));
    return next;
  });
  // Bulk background work passes silent and announces once at the end.
  if (paper && !silent) notify('paper', id);
  return paper;
}

export async function deletePaper(id) {
  await tx(['papers', 'fulltext', 'kv'], 'readwrite', async (t) => {
    const papers = t.objectStore('papers');
    const paper = await wrap(papers.get(id));
    await wrap(papers.delete(id));
    await wrap(t.objectStore('fulltext').delete(id));
    const kv = t.objectStore('kv');
    const now = Date.now();
    // 'tombstones' guards the library.json mirror until it is rewritten; 'deleted' is
    // kept so the paper also disappears from the copy in Drive and from other devices.
    const tombs = (await wrap(kv.get('tombstones'))) || {};
    tombs[id] = now;
    await wrap(kv.put(tombs, 'tombstones'));
    const deleted = (await wrap(kv.get('deleted'))) || {};
    deleted[id] = paper?.driveId ? { at: now, driveId: paper.driveId } : { at: now };
    await wrap(kv.put(deleted, 'deleted'));
  });
  notify('paper', id);
}

// --- folders ------------------------------------------------------------------

export async function listFolders() {
  return tx('folders', 'readonly', (t) => wrap(t.objectStore('folders').getAll()));
}

export async function putFolder(folder) {
  folder.updatedAt = later(Date.now(), folder.updatedAt);
  await tx('folders', 'readwrite', (t) => wrap(t.objectStore('folders').put(folder)));
  notify('folder', folder.id);
  return folder;
}

/** Deletes a folder and its subfolders; papers keep existing, they just lose the membership. */
export async function deleteFolder(id) {
  const removed = new Set();
  await tx(['folders', 'papers', 'kv'], 'readwrite', async (t) => {
    const fs = t.objectStore('folders');
    const all = await wrap(fs.getAll());
    const collect = (fid) => {
      removed.add(fid);
      for (const f of all) if (f.parentId === fid && !removed.has(f.id)) collect(f.id);
    };
    collect(id);
    const now = Date.now();
    const kv = t.objectStore('kv');
    const gone = (await wrap(kv.get('deletedFolders'))) || {};
    for (const fid of removed) { await wrap(fs.delete(fid)); gone[fid] = { at: now }; }
    await wrap(kv.put(gone, 'deletedFolders'));
    const ps = t.objectStore('papers');
    for (const p of await wrap(ps.getAll())) {
      if (p.folderIds?.some((f) => removed.has(f))) {
        p.folderIds = p.folderIds.filter((f) => !removed.has(f));
        p.updatedAt = now;
        (p.mt ||= {}).folderIds = later(now, p.mt.folderIds);
        await wrap(ps.put(p));
      }
    }
  });
  notify('folder', id);
  return removed;
}

// --- sync ---------------------------------------------------------------------

/** Everything sync compares: papers, folders and the records of what was deleted. */
export async function getLibrary() {
  return tx(['papers', 'folders', 'kv'], 'readonly', async (t) => {
    const kv = t.objectStore('kv');
    return {
      papers: await wrap(t.objectStore('papers').getAll()),
      folders: await wrap(t.objectStore('folders').getAll()),
      deleted: (await wrap(kv.get('deleted'))) || {},
      deletedFolders: (await wrap(kv.get('deletedFolders'))) || {},
    };
  });
}

/**
 * Applies the outcome of a merge in one transaction, exactly as given and without
 * announcing each record; the caller announces once.
 */
export async function applyMerge(m) {
  await tx(['papers', 'folders', 'fulltext', 'kv'], 'readwrite', async (t) => {
    const papers = t.objectStore('papers');
    const folders = t.objectStore('folders');
    const fulltext = t.objectStore('fulltext');
    for (const p of m.putPapers) {
      // A paper edited here since the merge was computed keeps its edit; the next sync merges it.
      const cur = await wrap(papers.get(p.id));
      const base = m.basis?.get(p.id);
      if (cur && base !== undefined && stable(cur) !== base) continue;
      await wrap(papers.put(p));
    }
    for (const p of m.deletePapers) { await wrap(papers.delete(p.id)); await wrap(fulltext.delete(p.id)); }
    for (const f of m.putFolders) await wrap(folders.put(f));
    for (const f of m.deleteFolders) await wrap(folders.delete(f.id));
    // Anything deleted here while the merge was being computed is kept.
    const kv = t.objectStore('kv');
    await wrap(kv.put({ ...((await wrap(kv.get('deleted'))) || {}), ...m.deleted }, 'deleted'));
    await wrap(kv.put({ ...((await wrap(kv.get('deletedFolders'))) || {}), ...m.deletedFolders }, 'deletedFolders'));
  });
}

// --- full text ----------------------------------------------------------------

export async function putFulltext(id, text) {
  await tx('fulltext', 'readwrite', (t) => wrap(t.objectStore('fulltext').put({ id, text })));
  notify('fulltext', id);
}

export async function getFulltext(id) {
  return tx('fulltext', 'readonly', (t) => wrap(t.objectStore('fulltext').get(id)));
}

export async function allFulltext() {
  return tx('fulltext', 'readonly', (t) => wrap(t.objectStore('fulltext').getAll()));
}

// --- key/value ----------------------------------------------------------------

export async function kvGet(key) {
  return tx('kv', 'readonly', (t) => wrap(t.objectStore('kv').get(key)));
}

export async function kvSet(key, value) {
  await tx('kv', 'readwrite', (t) => wrap(t.objectStore('kv').put(value, key)));
}

export async function kvDel(key) {
  await tx('kv', 'readwrite', (t) => wrap(t.objectStore('kv').delete(key)));
}

/** Read-modify-write of one value in a single transaction. */
export async function kvUpdate(key, fn) {
  return tx('kv', 'readwrite', async (t) => {
    const store = t.objectStore('kv');
    const next = fn(await wrap(store.get(key)));
    await wrap(store.put(next, key));
    return next;
  });
}
