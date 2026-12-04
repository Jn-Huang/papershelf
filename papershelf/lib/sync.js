// Keeps this device's library in step with the copy in Google Drive.
//
// The Drive folder "Papershelf" holds:
//   library.json            the whole library: papers, folders, highlights
//   <paper>.pdf             one file per paper
//   changes-<device>.json   edits a phone or tablet has made that are not in library.json yet
//
// The Mac (the extension) is the hub: it owns library.json and every PDF, merges in the
// change files and rewrites library.json. A phone only ever uploads its small change
// file and the PDFs of papers saved on it, so a highlight costs a few kilobytes, not a
// rewrite of the library. Every device merges what it reads with lib/merge.js, where
// nothing is lost when two devices edited at the same time.
//
// What differs between the Mac and a phone (where PDFs live) comes in as `platform`:
//   hub                  true on the Mac
//   localPdfIds()        Set of paper ids whose PDF is on this device
//   readPdf(paper)       -> ArrayBuffer
//   savePdf(paper, bytes)   store a PDF fetched from Drive
//   wantsPdf(paper)      should this device fetch the PDF during sync?
//   forget(paper)        a paper was deleted elsewhere: remove what is kept for it here
//   beforeUploads(ctx)   optional extra step (the Mac completes papers saved on a phone)
//   busy(on)             optional: PDFs are about to move / have finished moving

import * as db from './db.js';
import { createDrive, DRIVE_DEFAULTS, DriveAuthError } from './drive.js';
import { accessToken, clientId, wasConnected } from './gauth.js';
import {
  mergeLibraries, foldLibraries, pendingChanges, isEmptyChanges, stripLocal, stable, sanitizeLibrary,
} from './merge.js';

const INDEX_NAME = 'library.json';
const CHANGES = /^changes-([\w-]+)\.json$/;
const LOCK = 'papershelf-drive-sync';
const PARALLEL = 3;
const REINDEX_EVERY = 25;       // during a long upload, publish progress to other devices this often
const REINDEX_MS = 45 * 1000;

// --- state shown in the UI -------------------------------------------------------

let state = { phase: 'idle', at: 0, error: '', upload: null, download: null };
let applying = false; // true while this module itself writes to the library

export async function getSyncState() {
  const saved = (await db.kvGet('syncState')) || {};
  return { ...saved, ...state, lastSync: saved.lastSync || 0, account: saved.account || '' };
}

async function setState(patch, { persist = false } = {}) {
  state = { ...state, ...patch, at: Date.now() };
  if (persist) {
    const saved = (await db.kvGet('syncState')) || {};
    await db.kvSet('syncState', { ...saved, ...persist });
  }
  db.announce('sync');
}

async function deviceId() {
  let id = await db.kvGet('deviceId');
  if (!id) {
    id = crypto.randomUUID().replace(/-/g, '').slice(0, 10);
    await db.kvSet('deviceId', id);
  }
  return id;
}

const parts = (lib) => ({
  papers: (lib.papers || []).map(stripLocal),
  folders: lib.folders || [],
  deleted: lib.deleted || {},
  deletedFolders: lib.deletedFolders || {},
});

function parseLibrary(text) {
  const data = JSON.parse(text);
  if (data?.app !== 'papershelf' || !Array.isArray(data.papers)) throw new Error('not a Papershelf library');
  return parts(sanitizeLibrary(data)); // whatever the file holds, only well-formed records go on
}

// --- one sync ---------------------------------------------------------------------

const openDrive = async () => createDrive({ getToken: accessToken, base: { ...DRIVE_DEFAULTS, ...((await db.kvGet('driveBase')) || {}) } });

async function openContext(platform) {
  const drive = await openDrive();
  let folderId = await db.kvGet('driveFolderId');
  let files = null;
  if (folderId) {
    try { files = await drive.list(folderId); } catch (e) { if (e?.status !== 404) throw e; folderId = null; }
  }
  if (!folderId) {
    folderId = await drive.ensureFolder();
    await db.kvSet('driveFolderId', folderId);
    files = await drive.list(folderId);
  }
  return { drive, folderId, files, platform, device: await deviceId() };
}

/** The index in Drive, parsed. Kept in local storage so an unchanged index is not downloaded again. */
async function readIndex(ctx) {
  const file = ctx.files.find((f) => f.name === INDEX_NAME);
  if (!file) return null;
  const cached = await db.kvGet('indexCache');
  if (cached?.id === file.id && cached.md5 && cached.md5 === file.md5Checksum) return cached.lib;
  const text = await ctx.drive.downloadText(file.id);
  let lib;
  try {
    lib = parseLibrary(text);
  } catch (e) {
    // The Mac owns the index: one it cannot read (cut off, planted) is set aside under
    // another name, not deleted, and a new one is written from this library and the change
    // files. A phone has not the whole library, so it waits for the Mac to do that.
    if (!ctx.platform.hub) throw e;
    const kept = `library (unreadable ${new Date().toISOString().replace(/:/g, '-')}).json`;
    console.warn(`Papershelf: library.json in Drive is unreadable, kept as "${kept}"`, e);
    await ctx.drive.rename(file.id, kept);
    ctx.files = ctx.files.map((f) => (f.id === file.id ? { ...f, name: kept } : f));
    return null;
  }
  await db.kvSet('indexCache', { id: file.id, md5: file.md5Checksum || '', lib });
  return lib;
}

async function readChangeFiles(ctx) {
  const out = [];
  for (const f of ctx.files) {
    const m = f.name.match(CHANGES);
    if (!m || m[1] === ctx.device) continue;
    try { out.push(parseLibrary(await ctx.drive.downloadText(f.id))); } catch (e) { console.warn('Papershelf: unreadable change file', f.name, e); }
  }
  return out;
}

const document_ = (lib, extra) => JSON.stringify({ app: 'papershelf', version: 1, savedAt: new Date().toISOString(), ...extra, ...lib });

async function putFile(ctx, name, text) {
  const existing = ctx.files.find((f) => f.name === name);
  const file = await ctx.drive.upload({
    id: existing?.id, folderId: ctx.folderId, name, data: new Blob([text], { type: 'application/json' }), mime: 'application/json',
  });
  ctx.files = [...ctx.files.filter((f) => f.id !== file.id), { ...file, name }];
  return file;
}

/** Reads what Drive has, merges it into this device, and publishes what this device has. */
async function syncIndex(ctx) {
  const index = await readIndex(ctx);
  const others = await readChangeFiles(ctx);
  const remote = foldLibraries([index, ...others]);
  const local = await db.getLibrary();
  const m = mergeLibraries(local, remote);
  m.basis = new Map(local.papers.map((p) => [p.id, stable(p)]));

  const changedHere = m.putPapers.length + m.deletePapers.length + m.putFolders.length + m.deleteFolders.length;
  if (changedHere || stable(local.deleted) !== stable(m.deleted) || stable(local.deletedFolders) !== stable(m.deletedFolders)) {
    await db.applyMerge(m);
  }
  for (const p of m.deletePapers) await ctx.platform.forget?.(p).catch(() => {});
  if (changedHere) {
    applying = true;
    try { db.announce('paper'); if (m.putFolders.length || m.deleteFolders.length) db.announce('folder'); } finally { applying = false; }
  }

  const merged = parts(m);
  if (ctx.platform.hub) {
    if (!index || stable(index) !== stable(merged)) {
      const file = await putFile(ctx, INDEX_NAME, document_(merged, { device: ctx.device }));
      await db.kvSet('indexCache', { id: file.id, md5: file.md5Checksum || '', lib: merged });
    }
  } else {
    const mine = `changes-${ctx.device}.json`;
    const pending = pendingChanges(merged, index || {});
    const existing = ctx.files.find((f) => f.name === mine);
    if (isEmptyChanges(pending)) {
      if (existing) { await ctx.drive.trash(existing.id); ctx.files = ctx.files.filter((f) => f.id !== existing.id); await db.kvDel('changesSent'); }
    } else {
      const text = stable(pending);
      if (!existing || (await db.kvGet('changesSent')) !== text) {
        await putFile(ctx, mine, document_(pending, { kind: 'changes', device: ctx.device }));
        await db.kvSet('changesSent', text);
      }
    }
  }
  return { merged: m, changedHere };
}

async function inParallel(items, worker) {
  const queue = [...items];
  let stop = null;
  const run = async () => {
    while (queue.length && !stop) {
      const item = queue.shift();
      try { await worker(item); } catch (e) { if (e?.fatal || e instanceof DriveAuthError || e?.name === 'NeedsAccessError') stop = e; else console.warn('Papershelf sync:', e); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, queue.length) }, run));
  if (stop) throw stop;
}

const isFull = (e) => e?.status === 403 && /storage|quota/i.test(e.message || '');
const explain = (e) => (isFull(e) ? 'Your Google Drive is full.' : (e?.message || String(e)));

/** Sends PDFs that are on this device but not in Drive. */
async function uploadPdfs(ctx) {
  const have = await ctx.platform.localPdfIds();
  const inDrive = new Map(ctx.files.map((f) => [f.id, f]));
  const byName = new Map(ctx.files.filter((f) => /\.pdf$/i.test(f.name)).map((f) => [f.name, f]));
  const todo = (await db.listPapers()).filter((p) => have.has(p.id) && p.fileName && !(p.driveId && inDrive.has(p.driveId)));
  if (!todo.length) return 0;
  let done = 0;
  let sinceIndex = 0;
  let lastIndex = Date.now();
  let failed = 0;
  await setState({ upload: { done, total: todo.length } });
  const setDriveId = (p, id) => db.updatePaper(p.id, (cur) => { cur.driveId = id; }, { touch: false, silent: true });
  await inParallel(todo, async (p) => {
    try {
      const twin = byName.get(p.fileName);
      if (twin && p.fileSize && twin.size === p.fileSize) {
        await setDriveId(p, twin.id); // already there, e.g. the previous run was interrupted right after the upload
      } else {
        const bytes = await ctx.platform.readPdf(p);
        const file = await ctx.drive.upload({ folderId: ctx.folderId, name: p.fileName, data: bytes, mime: 'application/pdf' });
        ctx.files.push({ ...file, name: p.fileName });
        await setDriveId(p, file.id);
      }
    } catch (e) {
      if (e instanceof DriveAuthError || e?.name === 'NeedsAccessError') throw e;
      if (isFull(e)) throw Object.assign(e, { fatal: true });
      failed++;
      console.warn('Papershelf: could not upload', p.fileName, e);
    }
    done++;
    await setState({ upload: { done, total: todo.length } });
    if (ctx.platform.hub && (++sinceIndex >= REINDEX_EVERY || Date.now() - lastIndex > REINDEX_MS)) {
      sinceIndex = 0;
      lastIndex = Date.now();
      await syncIndex(ctx).catch((e) => console.warn('Papershelf: interim index failed', e));
    }
  });
  await setState({ upload: null });
  return done - failed;
}

/** Fetches PDFs that are in Drive but not on this device (the Mac wants all of them). */
async function downloadPdfs(ctx) {
  const have = await ctx.platform.localPdfIds();
  const inDrive = new Set(ctx.files.map((f) => f.id));
  const todo = (await db.listPapers()).filter((p) => p.driveId && inDrive.has(p.driveId) && !have.has(p.id) && ctx.platform.wantsPdf(p));
  if (!todo.length) return 0;
  let done = 0;
  await setState({ download: { done, total: todo.length } });
  await inParallel(todo, async (p) => {
    const bytes = await ctx.drive.download(p.driveId);
    await ctx.platform.savePdf(p, bytes);
    await setState({ download: { done: ++done, total: todo.length } });
  });
  await setState({ download: null });
  return done;
}

/** PDFs of papers deleted from the library go to the Drive trash. */
async function trashDeleted(ctx, deleted) {
  const inDrive = new Set(ctx.files.map((f) => f.id));
  for (const t of Object.values(deleted)) {
    if (!t?.driveId || !inDrive.has(t.driveId)) continue;
    try { await ctx.drive.trash(t.driveId); ctx.files = ctx.files.filter((f) => f.id !== t.driveId); } catch (e) { console.warn('Papershelf: could not remove a PDF from Drive', e); }
  }
}

/**
 * Runs one sync. Safe to call from several tabs at once: only one runs, the others
 * return {skipped: true}. Never throws; the outcome is in the returned object and in
 * getSyncState().
 */
export async function runSync(platform) {
  if (!(await clientId()) || !(await wasConnected())) { await setState({ phase: 'off' }); return { ok: false, off: true }; }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) { await setState({ phase: 'offline' }); return { ok: false, offline: true }; }
  return navigator.locks.request(LOCK, { ifAvailable: true }, async (lock) => {
    if (!lock) return { skipped: true };
    if (!(await accessToken())) { await setState({ phase: 'signin', error: '' }); return { ok: false, signin: true }; }
    await setState({ phase: 'syncing', error: '' });
    try {
      const ctx = await openContext(platform);
      let { merged, changedHere } = await syncIndex(ctx);
      const added = (await platform.beforeUploads?.(ctx)) || 0;
      let up = 0;
      let down = 0;
      platform.busy?.(true); // the Mac stays awake while PDFs move
      try {
        up = await uploadPdfs(ctx);
        down = await downloadPdfs(ctx);
      } finally {
        platform.busy?.(false);
      }
      if (platform.hub) await trashDeleted(ctx, merged.deleted);
      if (added || up || down) {
        // PDFs moved: tell this device's UI and publish the new state.
        applying = true;
        try { db.announce('paper'); } finally { applying = false; }
        ({ merged } = await syncIndex(ctx));
      }
      await setState({ phase: 'idle', error: '', upload: null, download: null }, { persist: { lastSync: Date.now() } });
      return { ok: true, changedHere, uploaded: up, downloaded: down };
    } catch (e) {
      if (e instanceof DriveAuthError) { await setState({ phase: 'signin', error: '', upload: null, download: null }); return { ok: false, signin: true }; }
      const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
      await setState({ phase: offline ? 'offline' : 'error', error: explain(e), upload: null, download: null });
      if (!offline) console.warn('Papershelf: sync failed', e);
      return { ok: false, error: explain(e) };
    }
  });
}

/** Who is connected and how full their Drive is; null when not signed in. */
export async function driveAccount() {
  if (!(await accessToken())) return null;
  const about = await (await openDrive()).about();
  return {
    name: about.user?.displayName || '',
    email: about.user?.emailAddress || '',
    used: Number(about.storageQuota?.usage || 0),
    limit: Number(about.storageQuota?.limit || 0),
  };
}

// --- when to sync -------------------------------------------------------------------

let timer = null;
let lastRun = 0;

/**
 * Syncs when the page opens, shortly after every change to the library, when the page
 * comes back to the front, and every few minutes while it stays open.
 */
export function startAutoSync(platform, { changeDelay = 4000, every = 3 * 60 * 1000 } = {}) {
  const go = async () => { lastRun = Date.now(); return runSync(platform); };
  const soon = (ms) => { clearTimeout(timer); timer = setTimeout(go, ms); };
  db.onChange((msg) => {
    if (applying || (msg.what !== 'paper' && msg.what !== 'folder')) return;
    soon(changeDelay);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && Date.now() - lastRun > 30000) soon(300);
  });
  window.addEventListener('online', () => soon(500));
  setInterval(() => { if (document.visibilityState === 'visible' && Date.now() - lastRun > every) go(); }, 30000);
  soon(200);
  return { now: go };
}
