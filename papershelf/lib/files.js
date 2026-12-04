// PDF files and the library.json mirror.
//
// PDFs live in a folder the user picks (File System Access API). Chrome can
// drop that grant between sessions, so anything saved while the folder is not
// writable is staged in the extension's private file system and moved into the
// folder the next time access is confirmed. Both expose the same handle API.

import {
  kvGet, kvSet, kvDel, listPapers, listFolders, putPaper, putFolder, getPaper,
  updatePaper, setWriteHook, announce,
} from './db.js';
import { sanitizeLibrary } from './merge.js';

const HANDLE_KEY = 'dirHandle';
const INDEX_FILE = 'library.json';

export class NeedsAccessError extends Error {
  constructor(message = 'Papershelf needs access to your papers folder.') {
    super(message);
    this.name = 'NeedsAccessError';
  }
}

export class MissingFileError extends Error {
  constructor(name) {
    super(`"${name}" is no longer in the papers folder.`);
    this.name = 'MissingFileError';
  }
}

// --- handles ------------------------------------------------------------------

async function getFolderHandle() {
  return (await kvGet(HANDLE_KEY)) || null;
}

/** {state: 'none' | 'granted' | 'prompt' | 'denied' | 'missing', name} */
export async function folderStatus() {
  const handle = await getFolderHandle();
  if (!handle) return { state: 'none', name: null };
  let state = 'prompt';
  try { state = await handle.queryPermission({ mode: 'readwrite' }); } catch {}
  // Chrome keeps the permission for a folder that was deleted or moved: only reading it tells.
  if (state === 'granted') {
    try { await handle.keys().next(); } catch (e) { if (e?.name === 'NotFoundError') state = 'missing'; }
  }
  return { state, name: handle.name };
}

async function writableFolder() {
  const handle = await getFolderHandle();
  if (!handle) return null;
  try {
    return (await handle.queryPermission({ mode: 'readwrite' })) === 'granted' ? handle : null;
  } catch {
    return null;
  }
}

async function stagingDir() {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle('staged', { create: true });
}

async function exists(dir, name) {
  try { await dir.getFileHandle(name); return true; } catch { return false; }
}

async function uniqueName(dir, name) {
  if (!(await exists(dir, name))) return name;
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let i = 2; i < 1000; i++) {
    const candidate = `${stem} (${i})${ext}`;
    if (!(await exists(dir, candidate))) return candidate;
  }
  return `${stem} ${Date.now()}${ext}`;
}

async function writeFile(dir, name, data) {
  const fh = await dir.getFileHandle(name, { create: true });
  const w = await fh.createWritable();
  try {
    await w.write(data);
  } catch (e) {
    try { await w.abort(); } catch {}
    throw e;
  }
  await w.close();
}

// --- PDFs ---------------------------------------------------------------------

/** Writes a PDF and returns where it went: {fileName, fileLoc: 'folder' | 'staged'}. */
export async function storePdf(desiredName, bytes) {
  const folder = await writableFolder();
  if (folder) {
    try {
      const fileName = await uniqueName(folder, desiredName);
      await writeFile(folder, fileName, bytes);
      return { fileName, fileLoc: 'folder' };
    } catch (e) {
      console.warn('Papershelf: folder write failed, staging instead', e);
    }
  }
  const dir = await stagingDir();
  const fileName = await uniqueName(dir, desiredName);
  await writeFile(dir, fileName, bytes);
  return { fileName, fileLoc: 'staged' };
}

export async function readPdf(paper) {
  if (!paper?.fileName) throw new Error('This paper has no PDF attached.');
  let dir;
  if (paper.fileLoc === 'staged') {
    dir = await stagingDir();
  } else {
    dir = await writableFolder();
    if (!dir) throw new NeedsAccessError();
  }
  let fh;
  try {
    fh = await dir.getFileHandle(paper.fileName);
  } catch {
    throw new MissingFileError(paper.fileName);
  }
  return (await fh.getFile()).arrayBuffer();
}

/** PDFs currently in the papers folder: [{name, handle}]. Empty when the folder is not connected. */
export async function listFolderPdfs() {
  const folder = await writableFolder();
  if (!folder) return [];
  const out = [];
  for await (const [name, handle] of folder.entries()) {
    if (handle.kind === 'file' && /\.pdf$/i.test(name) && !name.startsWith('.')) out.push({ name, handle });
  }
  return out;
}

/** Best effort: returns false if the file could not be removed (e.g. no folder access). */
export async function removePdf(paper) {
  if (!paper?.fileName) return true;
  try {
    const dir = paper.fileLoc === 'staged' ? await stagingDir() : await writableFolder();
    if (!dir) return false;
    await dir.removeEntry(paper.fileName);
    return true;
  } catch {
    return false;
  }
}

/** Moves PDFs saved while the folder was unavailable into the folder. */
export async function flushStaged() {
  const folder = await writableFolder();
  if (!folder) return 0;
  return navigator.locks.request('papershelf-flush', async () => {
    const staged = (await listPapers()).filter((p) => p.fileName && p.fileLoc === 'staged');
    if (!staged.length) return 0;
    const dir = await stagingDir();
    let moved = 0;
    for (const p of staged) {
      try {
        const bytes = await (await (await dir.getFileHandle(p.fileName)).getFile()).arrayBuffer();
        const fileName = await uniqueName(folder, p.fileName);
        await writeFile(folder, fileName, bytes);
        await updatePaper(p.id, (cur) => { cur.fileName = fileName; cur.fileLoc = 'folder'; }, { touch: false });
        await dir.removeEntry(p.fileName).catch(() => {});
        moved++;
      } catch (e) {
        console.warn('Papershelf: could not move staged file', p.fileName, e);
      }
    }
    return moved;
  });
}

// --- library.json mirror ----------------------------------------------------------

let mirrorTimer = null;

/** Writes the whole library next to the PDFs. Returns false when the folder is not writable. */
async function mirrorNow() {
  clearTimeout(mirrorTimer);
  mirrorTimer = null;
  const folder = await writableFolder();
  if (!folder) return false;
  return navigator.locks.request('papershelf-mirror', async () => {
    const [papers, folders] = await Promise.all([listPapers(), listFolders()]);
    const data = {
      app: 'papershelf',
      version: 1,
      savedAt: new Date().toISOString(),
      folders,
      papers,
    };
    await writeFile(folder, INDEX_FILE, JSON.stringify(data, null, 1));
    await kvSet('dirty', false);
    await kvDel('tombstones');
    return true;
  });
}

function scheduleMirror() {
  kvSet('dirty', true).catch(() => {});
  clearTimeout(mirrorTimer);
  mirrorTimer = setTimeout(() => { mirrorNow().catch((e) => console.warn('Papershelf: mirror failed', e)); }, 700);
}

setWriteHook(scheduleMirror);

/** Merges library.json from the folder into the local database (newer record wins). */
async function importIndex(folder) {
  let data;
  try {
    const text = await (await (await folder.getFileHandle(INDEX_FILE)).getFile()).text();
    data = JSON.parse(text);
  } catch {
    return 0;
  }
  if (data?.app !== 'papershelf' || !Array.isArray(data.papers)) return 0;
  data = sanitizeLibrary(data); // the file may be damaged or somebody else's
  const tombs = (await kvGet('tombstones')) || {};
  const localFolders = new Map((await listFolders()).map((f) => [f.id, f]));
  for (const f of data.folders) {
    const cur = localFolders.get(f.id);
    if (!cur || (f.updatedAt || 0) > (cur.updatedAt || 0)) await putFolder(f);
  }
  let imported = 0;
  for (const p of data.papers) {
    if (!p?.id || tombs[p.id]) continue;
    const cur = await getPaper(p.id);
    if (cur && (cur.updatedAt || 0) >= (p.updatedAt || 0)) continue;
    if (p.fileLoc === 'staged') { p.fileName = null; p.fileLoc = null; }
    p.indexed = false; // full text is a local cache; the library page rebuilds it
    await putPaper(p, { touch: false, silent: true, raw: true });
    imported++;
  }
  return imported;
}

async function copyFromOldFolder(oldHandle, folder) {
  try {
    if (!oldHandle || (await oldHandle.isSameEntry(folder))) return;
    if ((await oldHandle.queryPermission({ mode: 'read' })) !== 'granted') return;
  } catch {
    return;
  }
  for (const p of await listPapers()) {
    if (!p.fileName || p.fileLoc !== 'folder' || (await exists(folder, p.fileName))) continue;
    try {
      const bytes = await (await (await oldHandle.getFileHandle(p.fileName)).getFile()).arrayBuffer();
      await writeFile(folder, p.fileName, bytes);
    } catch (e) {
      console.warn('Papershelf: could not copy', p.fileName, e);
    }
  }
}

async function afterConnect({ merge, oldHandle = null }) {
  const folder = await writableFolder();
  if (!folder) return;
  if (merge) {
    await importIndex(folder);
    await copyFromOldFolder(oldHandle, folder);
  }
  await flushStaged();
  await mirrorNow();
  announce('storage');
  announce('paper');
}

/** Must be called from a click handler in a tab (not the popup). */
export async function pickFolder() {
  const oldHandle = await getFolderHandle();
  const handle = await window.showDirectoryPicker({ id: 'papershelf', mode: 'readwrite', startIn: 'documents' });
  await kvSet(HANDLE_KEY, handle);
  await afterConnect({ merge: true, oldHandle });
  return handle.name;
}

/** Must be called from a click handler. Returns the resulting permission state. */
export async function requestAccess() {
  const handle = await getFolderHandle();
  if (!handle) return 'none';
  const state = await handle.requestPermission({ mode: 'readwrite' });
  if (state === 'granted') await afterConnect({ merge: false });
  return state;
}

/** Run on page load: moves staged PDFs and writes a pending mirror if access is already there. */
export async function syncIfPossible() {
  if (!(await writableFolder())) return false;
  await flushStaged();
  if (await kvGet('dirty')) await mirrorNow();
  return true;
}
