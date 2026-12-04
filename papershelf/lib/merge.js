// Combining two copies of the library (this device's and the one in Google Drive).
// Pure functions, no storage: the same code runs on the Mac, on the phone and in tests.
//
// Rules:
//  - A paper is merged field by field. Each field carries the time it was last changed
//    (paper.mt[field], stamped by lib/db.js); the later change wins. So starring a paper
//    on the phone and tagging it on the Mac both survive.
//  - Highlights are merged one by one, by id. A removed highlight leaves a marker in
//    paper.hlDeleted so it does not come back from the other device.
//  - Nothing is ever deleted because it is merely absent from one side. Deleting a paper
//    or folder leaves a tombstone, and only a tombstone removes it elsewhere.

/** Per-device facts about a paper; never sent to Drive and never taken from it. */
const LOCAL_FIELDS = ['fileLoc', 'indexed', 'indexError'];

/** Fields not merged by their paper.mt time (lib/db.js does not stamp them either). */
export const SPECIAL = new Set(['id', 'updatedAt', 'mt', 'highlights', 'hlDeleted', ...LOCAL_FIELDS]);
const TOMBSTONE_KEEP_MS = 400 * 24 * 3600 * 1000;

/** JSON with sorted keys, so equal values always give equal strings. */
export function stable(value) {
  if (value === undefined) return '';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => stable(v) || 'null').join(',')}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`;
}

const same = (a, b) => stable(a) === stable(b);

/** The paper's PDF is on this device. Its name is then a fact about this device's folder. */
const hasFileHere = (p) => !!p.fileName && (p.fileLoc === 'folder' || p.fileLoc === 'staged');

/** The paper as other devices should see it. */
export function stripLocal(paper) {
  const out = { ...paper };
  for (const k of LOCAL_FIELDS) delete out[k];
  return out;
}

const hlTime = (hl) => hl.updatedAt || hl.createdAt || 0;
const byCreation = (x, y) => (x.createdAt || 0) - (y.createdAt || 0) || (x.id < y.id ? -1 : 1);

function mergeHighlights(a, b) {
  const deleted = { ...(a.hlDeleted || {}) };
  for (const [id, at] of Object.entries(b.hlDeleted || {})) deleted[id] = Math.max(deleted[id] || 0, at);
  const byId = new Map();
  for (const hl of [...(a.highlights || []), ...(b.highlights || [])]) {
    if (!hl?.id) continue;
    const cur = byId.get(hl.id);
    if (!cur || hlTime(hl) > hlTime(cur) || (hlTime(hl) === hlTime(cur) && stable(hl) > stable(cur))) byId.set(hl.id, hl);
  }
  const highlights = [...byId.values()]
    .filter((hl) => !(deleted[hl.id] >= hlTime(hl)))
    .sort(byCreation);
  return { highlights, hlDeleted: deleted };
}

/**
 * Merges two versions of the same paper. `local` supplies the per-device fields, and
 * the file name when it has the file.
 * Returns {paper, localChanged, remoteChanged}: whether each side differs from the result.
 */
export function mergePaper(local, remote) {
  const out = { id: local.id };
  const mt = {};
  const keys = new Set([...Object.keys(local), ...Object.keys(remote)]);
  for (const k of keys) {
    if (SPECIAL.has(k)) continue;
    const ta = local.mt?.[k] || 0;
    const tb = remote.mt?.[k] || 0;
    let pick;
    if (same(local[k], remote[k])) pick = local;
    // Another device's name for the PDF is taken only when this device has no file for the
    // paper: otherwise a copy from Drive could point it at another PDF here, or clear it.
    else if (k === 'fileName' && hasFileHere(local)) pick = local;
    else if (ta !== tb) pick = ta > tb ? local : remote;
    else pick = stable(local[k]) >= stable(remote[k]) ? local : remote; // same on every device
    if (pick[k] !== undefined) out[k] = pick[k];
    if (ta || tb) mt[k] = Math.max(ta, tb);
  }
  const { highlights, hlDeleted } = mergeHighlights(local, remote);
  out.highlights = highlights;
  if (Object.keys(hlDeleted).length) out.hlDeleted = hlDeleted;
  if (Object.keys(mt).length) out.mt = mt;
  out.updatedAt = Math.max(local.updatedAt || 0, remote.updatedAt || 0);
  for (const k of LOCAL_FIELDS) if (local[k] !== undefined) out[k] = local[k];

  const shared = stable(stripLocal(out));
  return {
    paper: out,
    localChanged: shared !== stable(stripLocal(local)),
    remoteChanged: shared !== stable(stripLocal(remote)),
  };
}

const tombTime = (t) => (typeof t === 'number' ? t : t?.at || 0);

function mergeTombs(a = {}, b = {}) {
  const out = {};
  const cutoff = Date.now() - TOMBSTONE_KEEP_MS;
  for (const src of [a, b]) {
    for (const [id, t] of Object.entries(src || {})) {
      if (tombTime(t) < cutoff) continue;
      if (!out[id] || tombTime(t) > tombTime(out[id])) out[id] = t;
      else if (typeof t === 'object' && t.driveId && typeof out[id] === 'object' && !out[id].driveId) out[id] = { ...out[id], driveId: t.driveId };
    }
  }
  return out;
}

const emptyLib = () => ({ papers: [], folders: [], deleted: {}, deletedFolders: {} });

// --- records that come from outside ----------------------------------------------------
//
// library.json (in the papers folder and in Drive) and the change files of other devices
// are text somebody else may have written or damaged. The pages show a record's fields
// as they are, so before such a record is merged or stored every field this app uses is
// brought to the type it must have. Fields this version does not know are kept untouched
// (a newer version may have written them); they are never shown.

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : '');
const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
const strList = (v) => (Array.isArray(v) ? [...new Set(v.filter((x) => typeof x === 'string' && x.trim()))] : []);
const webUrl = (v) => (typeof v === 'string' && /^https?:\/\//i.test(v) ? v : '');
const times = (v) => (isObj(v) ? Object.fromEntries(Object.entries(v).filter(([, t]) => typeof t === 'number' && Number.isFinite(t))) : {});
/** A PDF's name inside the papers folder: never a path, a hidden file or another kind of file. */
const pdfName = (v) => (typeof v === 'string' && /\.pdf$/i.test(v) && !/[\\/\u0000]/.test(v) && !v.startsWith('.') ? v : null);

function cleanHighlight(hl) {
  if (!isObj(hl) || typeof hl.id !== 'string' || !hl.id) return null;
  const out = { ...hl, text: str(hl.text), color: str(hl.color) || 'yellow', page: num(hl.page), createdAt: num(hl.createdAt) };
  out.rects = Array.isArray(hl.rects) ? hl.rects.filter((r) => Array.isArray(r) && r.length >= 4 && r.every((n) => typeof n === 'number' && Number.isFinite(n))) : [];
  if ('updatedAt' in hl) out.updatedAt = num(hl.updatedAt);
  if ('at' in hl && !(typeof hl.at === 'number' && Number.isFinite(hl.at))) delete out.at;
  return out;
}

function cleanPaper(p) {
  if (!isObj(p) || typeof p.id !== 'string' || !p.id) return null;
  const out = { ...p };
  out.title = str(p.title) || 'Untitled';
  for (const k of ['venue', 'abstract', 'doi', 'arxivId', 'notes']) if (k in p) out[k] = str(p[k]);
  for (const k of ['url', 'pdfUrl']) if (k in p) out[k] = webUrl(p[k]);
  for (const k of ['authors', 'tags', 'folderIds']) out[k] = strList(p[k]);
  for (const k of ['addedAt', 'fileSize', 'pages']) if (k in p) out[k] = num(p[k]);
  out.updatedAt = num(p.updatedAt);
  out.year = Number.isFinite(Number(p.year)) && Number(p.year) > 0 && typeof p.year !== 'boolean' && !Array.isArray(p.year) ? Number(p.year) : null;
  out.status = ['unread', 'reading', 'done'].includes(p.status) ? p.status : 'unread';
  out.starred = p.starred === true;
  out.fileName = pdfName(p.fileName);
  if (!out.fileName) delete out.fileLoc;
  else if ('fileLoc' in p && p.fileLoc !== 'folder' && p.fileLoc !== 'staged') delete out.fileLoc;
  if ('driveId' in p && (typeof p.driveId !== 'string' || !p.driveId)) delete out.driveId;
  if ('stub' in p) { if (isObj(p.stub) && webUrl(p.stub.url)) out.stub = { ...p.stub, tries: num(p.stub.tries) }; else out.stub = null; }
  const seen = new Set();
  out.highlights = (Array.isArray(p.highlights) ? p.highlights : []).map(cleanHighlight).filter((hl) => hl && !seen.has(hl.id) && seen.add(hl.id)).sort(byCreation);
  for (const k of ['mt', 'hlDeleted']) {
    if (!(k in p)) continue;
    out[k] = times(p[k]);
    if (!Object.keys(out[k]).length) delete out[k];
  }
  return out;
}

function cleanFolder(f) {
  if (!isObj(f) || typeof f.id !== 'string' || !f.id) return null;
  return { ...f, name: str(f.name) || 'Untitled', parentId: typeof f.parentId === 'string' && f.parentId && f.parentId !== f.id ? f.parentId : null, updatedAt: num(f.updatedAt) };
}

function cleanTombs(tombs) {
  const out = {};
  for (const [id, t] of Object.entries(isObj(tombs) ? tombs : {})) {
    if (typeof t === 'number' && Number.isFinite(t)) out[id] = { at: t };
    else if (isObj(t) && typeof t.at === 'number' && Number.isFinite(t.at)) out[id] = typeof t.driveId === 'string' && t.driveId ? { at: t.at, driveId: t.driveId } : { at: t.at };
  }
  return out;
}

/**
 * A library read from a file, made safe to merge, store and show: what is not a record
 * is dropped, and each record's fields get the types the app relies on. Of two records
 * with one id the one changed last is kept.
 */
export function sanitizeLibrary(data) {
  const byId = new Map();
  for (const p of (Array.isArray(data?.papers) ? data.papers : []).map(cleanPaper)) {
    if (p && !(byId.get(p.id)?.updatedAt > p.updatedAt)) byId.set(p.id, p);
  }
  const folders = new Map();
  for (const f of (Array.isArray(data?.folders) ? data.folders : []).map(cleanFolder)) if (f) folders.set(f.id, f);
  return { papers: [...byId.values()], folders: [...folders.values()], deleted: cleanTombs(data?.deleted), deletedFolders: cleanTombs(data?.deletedFolders) };
}

/**
 * Merges this device's library with another copy.
 *
 * Returns the merged library plus what has to happen on this device
 * (putPapers, deletePapers, putFolders, deleteFolders) and `remoteChanged`,
 * true when the other copy is missing something the merged library has.
 */
export function mergeLibraries(local, remote) {
  local = { ...emptyLib(), ...local };
  remote = { ...emptyLib(), ...remote };
  const deleted = mergeTombs(local.deleted, remote.deleted);
  const deletedFolders = mergeTombs(local.deletedFolders, remote.deletedFolders);
  const result = {
    papers: [], folders: [], deleted, deletedFolders,
    putPapers: [], deletePapers: [], putFolders: [], deleteFolders: [],
    remoteChanged: !same(deleted, remote.deleted || {}) || !same(deletedFolders, remote.deletedFolders || {}),
  };

  const remotePapers = new Map(remote.papers.filter((p) => p?.id).map((p) => [p.id, p]));
  const seen = new Set();
  for (const lp of local.papers) {
    if (!lp?.id) continue;
    seen.add(lp.id);
    const rp = remotePapers.get(lp.id);
    if (deleted[lp.id]) {            // deleted on another device
      result.deletePapers.push(lp);
      if (rp) result.remoteChanged = true;
      continue;
    }
    if (!rp) { result.papers.push(lp); result.remoteChanged = true; continue; }
    const m = mergePaper(lp, rp);
    result.papers.push(m.paper);
    if (m.localChanged) result.putPapers.push(m.paper);
    if (m.remoteChanged) result.remoteChanged = true;
  }
  for (const rp of remotePapers.values()) {
    if (seen.has(rp.id)) continue;
    if (deleted[rp.id]) { result.remoteChanged = true; continue; } // deleted here
    const paper = stripLocal(rp);
    result.papers.push(paper);
    result.putPapers.push(paper);
  }

  const remoteFolders = new Map(remote.folders.filter((f) => f?.id).map((f) => [f.id, f]));
  const seenFolders = new Set();
  for (const lf of local.folders) {
    if (!lf?.id) continue;
    seenFolders.add(lf.id);
    const rf = remoteFolders.get(lf.id);
    if (deletedFolders[lf.id]) { result.deleteFolders.push(lf); if (rf) result.remoteChanged = true; continue; }
    if (!rf) { result.folders.push(lf); result.remoteChanged = true; continue; }
    if (same(lf, rf)) { result.folders.push(lf); continue; }
    const la = lf.updatedAt || 0;
    const ra = rf.updatedAt || 0;
    const localWins = la !== ra ? la > ra : stable(lf) >= stable(rf);
    result.folders.push(localWins ? lf : rf);
    if (localWins) result.remoteChanged = true; else result.putFolders.push(rf);
  }
  for (const rf of remoteFolders.values()) {
    if (seenFolders.has(rf.id)) continue;
    if (deletedFolders[rf.id]) { result.remoteChanged = true; continue; }
    result.folders.push(rf);
    result.putFolders.push(rf);
  }
  return result;
}

/** Folds several copies (the index plus each device's pending changes) into one. */
export function foldLibraries(copies) {
  let acc = emptyLib();
  for (const copy of copies) {
    if (!copy) continue;
    const m = mergeLibraries(acc, copy);
    acc = { papers: m.papers, folders: m.folders, deleted: m.deleted, deletedFolders: m.deletedFolders };
  }
  return acc;
}

/**
 * What this device has that `base` (the index in Drive) lacks: the papers and folders
 * that differ, and tombstones. A phone uploads only this, not the whole library.
 */
export function pendingChanges(local, base) {
  local = { ...emptyLib(), ...local };
  base = { ...emptyLib(), ...base };
  const basePapers = new Map(base.papers.map((p) => [p.id, stable(stripLocal(p))]));
  const baseFolders = new Map(base.folders.map((f) => [f.id, stable(f)]));
  const papers = local.papers.map(stripLocal).filter((p) => basePapers.get(p.id) !== stable(p));
  const folders = local.folders.filter((f) => baseFolders.get(f.id) !== stable(f));
  const pick = (tombs, known) => Object.fromEntries(Object.entries(tombs || {}).filter(([id]) => !(id in (known || {}))));
  return {
    papers, folders,
    deleted: pick(local.deleted, base.deleted),
    deletedFolders: pick(local.deletedFolders, base.deletedFolders),
  };
}

export const isEmptyChanges = (c) => !c.papers.length && !c.folders.length
  && !Object.keys(c.deleted).length && !Object.keys(c.deletedFolders).length;
