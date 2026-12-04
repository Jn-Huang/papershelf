// Attacks on the merge rules (lib/merge.js), without a browser: random histories on
// several devices must converge whatever the order of merging, nothing may be lost
// without a tombstone, and records of the wrong shape must not stop a merge.
import * as merge from '../papershelf/lib/merge.js';
import { check, finish, rng } from './adv-lib.mjs';

const { mergePaper, mergeLibraries, foldLibraries, pendingChanges, stripLocal, stable } = merge;
const clone = (x) => JSON.parse(JSON.stringify(x));
const shared = (lib) => stable({
  // The order of a paper's highlights is not data: a paper only one device has is passed
  // through with the order it had, and put in order by the first merge that sees two copies.
  papers: [...lib.papers].map(stripLocal).map((p) => ({ ...p, highlights: [...(p.highlights || [])].sort((x, y) => (x.createdAt || 0) - (y.createdAt || 0) || (x.id < y.id ? -1 : 1)) })).sort((a, b) => (a.id < b.id ? -1 : 1)),
  folders: [...lib.folders].sort((a, b) => (a.id < b.id ? -1 : 1)),
  deleted: lib.deleted, deletedFolders: lib.deletedFolders,
});
const libOf = (m) => ({ papers: m.papers, folders: m.folders, deleted: m.deleted, deletedFolders: m.deletedFolders });

// --- devices that edit the way lib/db.js stamps edits ---------------------------------

const NOW = Date.now();
const FIELDS = { title: ['A', 'B', 'C'], notes: ['', 'n1', 'n2', 'n3'], starred: [true, false], status: ['unread', 'reading', 'done'], tags: [[], ['x'], ['x', 'y'], ['z']], folderIds: [[], ['f1'], ['f1', 'f2']] };

function history(r, { devices = 3, steps = 40, sameClock = false } = {}) {
  const base = { papers: [], folders: [], deleted: {}, deletedFolders: {} };
  for (let i = 0; i < 4; i++) base.papers.push({ id: `p${i}`, title: 'A', notes: '', starred: false, status: 'unread', tags: [], folderIds: [], highlights: [], updatedAt: NOW - 1e6 });
  for (let i = 0; i < 2; i++) base.folders.push({ id: `f${i + 1}`, name: `F${i}`, parentId: null, updatedAt: NOW - 1e6 });
  const libs = Array.from({ length: devices }, () => clone(base));
  const everHl = new Map(); // highlight id -> paper id
  let hlSeq = 0;
  for (let s = 0; s < steps; s++) {
    const d = r.int(devices);
    const lib = libs[d];
    // Clocks differ by up to an hour between devices, or (sameClock) collide on purpose.
    const t = sameClock ? NOW + r.int(3) : NOW + s * 1000 + (d - 1) * 3600e3;
    const p = lib.papers.length ? r.pick(lib.papers) : null;
    const act = r.int(10);
    if (act < 4 && p) {
      const k = r.pick(Object.keys(FIELDS));
      const v = clone(r.pick(FIELDS[k]));
      if (stable(p[k]) !== stable(v)) { p[k] = v; (p.mt ||= {})[k] = t; p.updatedAt = t; }
    } else if (act < 6 && p) {
      const id = `h${d}-${hlSeq++}`;
      p.highlights.push({ id, page: 1 + r.int(3), rects: [[1, 2, 3, 4]], color: 'yellow', text: id, createdAt: t });
      p.updatedAt = t;
      everHl.set(id, p.id);
    } else if (act === 6 && p?.highlights.length) {
      const hl = r.pick(p.highlights);
      hl.color = r.pick(['green', 'blue', 'pink']);
      hl.updatedAt = t;
      p.updatedAt = t;
    } else if (act === 7 && p?.highlights.length) {
      const hl = r.pick(p.highlights);
      p.highlights = p.highlights.filter((x) => x !== hl);
      (p.hlDeleted ||= {})[hl.id] = t;
      p.updatedAt = t;
    } else if (act === 8 && p && r.int(4) === 0) {
      lib.papers = lib.papers.filter((x) => x !== p);
      lib.deleted[p.id] = { at: t };
    } else if (act === 9) {
      const id = `n${d}-${s}`;
      lib.papers.push({ id, title: `new ${id}`, notes: '', starred: false, status: 'unread', tags: [], folderIds: [], highlights: [], updatedAt: t, fileLoc: 'folder', indexed: true });
    }
  }
  return { libs, everHl };
}

function converge(libs) {
  // Every device merges with every other, in turn, until nothing changes.
  const state = libs.map(clone);
  for (let round = 0; round < 4; round++) {
    for (let i = 0; i < state.length; i++) for (let j = 0; j < state.length; j++) if (i !== j) state[i] = libOf(mergeLibraries(state[i], state[j]));
  }
  return state;
}

{
  let commutes = 0; let idem = 0; let assoc = 0; let conv = 0; let kept = 0; let papersKept = 0; let pend = 0;
  const N = 400;
  const bad = {};
  const note = (what, seed, more = '') => { bad[what] ||= `seed ${seed}${more ? `: ${more}` : ''}`; };
  for (let seed = 1; seed <= N; seed++) {
    const r = rng(seed);
    const { libs, everHl } = history(r, { sameClock: seed % 4 === 0 });
    const [a, b, c] = libs;
    const ab = libOf(mergeLibraries(a, b));
    const ba = libOf(mergeLibraries(b, a));
    if (shared(ab) === shared(ba)) commutes++; else note('comm', seed);

    const settled = libOf(mergeLibraries(ab, ab));
    const again = mergeLibraries(settled, settled);
    const onceMore = mergeLibraries(a, ab);
    if (shared(libOf(again)) === shared(settled) && !again.putPapers.length && !again.remoteChanged && shared(libOf(onceMore)) === shared(ab)) idem++; else note('idem', seed);

    const orders = [[a, b, c], [c, a, b], [b, c, a], [c, b, a]].map((o) => shared(foldLibraries(o)));
    if (new Set(orders).size === 1) assoc++; else note('assoc', seed);

    const final = converge(libs);
    if (new Set(final.map(shared)).size === 1) conv++; else note('conv', seed);

    // Nothing is lost without a marker saying it was deleted.
    const all = foldLibraries(libs);
    const tomb = all.deleted;
    const removed = new Map(); // highlight id -> latest removal time on any device
    for (const lib of libs) for (const p of lib.papers) for (const [id, at] of Object.entries(p.hlDeleted || {})) removed.set(id, Math.max(removed.get(id) || 0, at));
    let ok = true;
    for (const [hid, pid] of everHl) {
      if (tomb[pid] || removed.has(hid)) continue;
      if (!all.papers.find((p) => p.id === pid)?.highlights.some((h) => h.id === hid)) { ok = false; note('hl', seed, hid); }
    }
    if (ok) kept++;
    const ids = new Set(libs.flatMap((l) => l.papers.map((p) => p.id)));
    if ([...ids].every((id) => tomb[id] || all.papers.some((p) => p.id === id))) papersKept++; else note('paper', seed);

    // What a phone would upload, folded into the index, gives the merged library.
    // (Only which papers are deleted is compared, not when: a tombstone the index
    // already has is not sent again, even if this device's copy carries a later time.)
    const p = pendingChanges(ab, a);
    const noTimes = (lib) => shared({ ...lib, deleted: Object.keys(lib.deleted).sort(), deletedFolders: Object.keys(lib.deletedFolders).sort() });
    if (noTimes(foldLibraries([a, p])) === noTimes(libOf(mergeLibraries(a, ab)))) pend++; else note('pend', seed);
  }
  check(`merge is commutative (${N} random histories)`, commutes === N, bad.comm);
  check('merge is idempotent', idem === N, bad.idem);
  check('folding three devices gives the same library in any order', assoc === N, bad.assoc);
  check('devices that keep merging pairwise end up identical', conv === N, bad.conv);
  check('no highlight disappears unless it or its paper was deleted', kept === N, bad.hl);
  check('no paper disappears without a tombstone', papersKept === N, bad.paper);
  check('a phone\'s change file carries everything the index lacks', pend === N, bad.pend);
}

// --- deletes against edits --------------------------------------------------------------
{
  const p = { id: 'p', title: 'T', highlights: [], updatedAt: 100 };
  const edited = { ...p, notes: 'written after the delete', mt: { notes: NOW }, updatedAt: NOW };
  const m = mergeLibraries({ papers: [edited] }, { papers: [], deleted: { p: { at: NOW - 5000 } } });
  // By design (lib/merge.js, "only a tombstone removes it"): a delete beats a later edit.
  check('a paper deleted on one device stays deleted although it was edited later elsewhere (documented rule)', m.papers.length === 0 && m.deletePapers.length === 1);

  const hl = { id: 'h', text: 'x', createdAt: 10 };
  const a = { ...p, highlights: [], hlDeleted: { h: 500 } };
  const b = { ...p, highlights: [{ ...hl, color: 'blue', updatedAt: 900 }] };
  check('a highlight recoloured after it was removed elsewhere comes back (the later change wins)', mergePaper(a, b).paper.highlights.length === 1 && mergePaper(b, a).paper.highlights.length === 1);
  const b2 = { ...p, highlights: [{ ...hl, color: 'blue', updatedAt: 400 }] };
  check('a highlight removed after its last edit stays removed', mergePaper(a, b2).paper.highlights.length === 0 && mergePaper(b2, a).paper.highlights.length === 0);
}

// --- tombstones ---------------------------------------------------------------------------
{
  const old = NOW - 401 * 86400e3;
  const m = mergeLibraries({ papers: [{ id: 'p', title: 'kept on a device that was away for a year', highlights: [] }] }, { deleted: { p: { at: old } } });
  check('a tombstone older than its keep time no longer deletes', m.papers.length === 1 && !m.deleted.p);
  const f = mergeLibraries({ papers: [{ id: 'p', highlights: [] }] }, { deleted: { p: { at: NOW + 5 * 365 * 86400e3 } } });
  check('a tombstone dated in the future still only deletes its own paper', f.deletePapers.length === 1 && f.papers.length === 0);
}

// --- records of the wrong shape -------------------------------------------------------------
//
// library.json and changes-<device>.json come from Google Drive (and library.json also from
// the papers folder). Whatever is in them, a merge must finish and what it produces must
// be safe to store and to show.
const sanitize = merge.sanitizeLibrary;
const hostile = () => ({
  papers: [
    null, 5, 'paper', [], { title: 'no id' },
    { id: 'ok', title: 'Fine', highlights: [] },
    { id: 'h-num', title: 'x', highlights: 5 },
    { id: 'h-obj', title: 'x', highlights: { length: 1, 0: { id: 'a' } } },
    { id: 'h-str', title: 'x', highlights: 'abc' },
    { id: 'h-mixed', title: 'x', highlights: [null, 7, 'x', { id: 'good', text: 'kept', createdAt: 1 }, { id: { toString: 1 } }, { id: 'no-text' }] },
    { id: 'mt-bad', title: 'x', mt: 'yesterday', hlDeleted: [1, 2], highlights: [] },
    { id: 'mt-str', title: 'x', mt: { title: '9999999999999999' }, highlights: [] },
    { id: 'types', title: { innerHTML: '<img src=x onerror=alert(1)>' }, authors: 'Solo Author', tags: { 0: 'a' }, folderIds: 'f1', year: { valueOf: 1 }, notes: ['a'], abstract: 7, url: 'javascript:alert(1)', doi: ['10.1/x'], arxivId: { a: 1 }, fileName: '../../etc/passwd', status: { toString: 'x' }, starred: 'yes', highlights: [] },
    { id: 7, title: 'numeric id', highlights: [] },
    { id: ['a'], title: 'array id', highlights: [] },
    { id: { x: 1 }, title: 'object id', highlights: [] },
    { id: 'dup', title: 'first', highlights: [] },
    { id: 'dup', title: 'second', highlights: [] },
    { id: '__proto__', title: 'proto', highlights: [] },
  ],
  folders: [null, 'f', { id: 'f1', name: { innerHTML: '<b>x</b>' }, parentId: { a: 1 } }, { id: 'loop-a', name: 'a', parentId: 'loop-b' }, { id: 'loop-b', name: 'b', parentId: 'loop-a' }, { id: 5, name: 'numeric' }],
  deleted: { gone: 'yesterday', gone2: null, gone3: { at: 'never' }, ok2: { at: NOW } },
  deletedFolders: [1, 2, 3],
});

{
  let threw = '';
  let m = null;
  const local = { papers: [{ id: 'h-num', title: 'local', highlights: [{ id: 'mine', text: 'my highlight', createdAt: 5 }], updatedAt: 5 }, { id: 'ok2', title: 'to be deleted', highlights: [] }] };
  try { m = mergeLibraries(local, sanitize ? sanitize(hostile()) : hostile()); } catch (e) { threw = e.message; }
  check('a library full of wrong-typed records can still be merged', !threw && !!m, threw);
  if (m) {
    const byId = new Map(m.papers.map((p) => [p.id, p]));
    check('every merged paper has a string id', m.papers.every((p) => typeof p.id === 'string' && p.id));
    check('this device\'s highlight survives a remote copy whose highlights are not a list', byId.get('h-num')?.highlights.some((h) => h.id === 'mine'));
    check('a well-formed highlight inside a damaged list is kept', byId.get('h-mixed')?.highlights.some((h) => h.id === 'good'));
    check('every highlight is an object with a string id and string text', m.papers.every((p) => Array.isArray(p.highlights) && p.highlights.every((h) => h && typeof h.id === 'string' && typeof (h.text ?? '') === 'string')));
    const t = byId.get('types');
    const texty = (v) => v == null || typeof v === 'string';
    check('text fields are text', !!t && ['title', 'notes', 'abstract', 'venue', 'doi', 'arxivId', 'status'].every((k) => texty(t[k])), JSON.stringify(t)?.slice(0, 200));
    check('list fields are lists of text', !!t && ['authors', 'tags', 'folderIds'].every((k) => t[k] == null || (Array.isArray(t[k]) && t[k].every((x) => typeof x === 'string'))));
    check('a paper\'s address can only be http(s)', !!t && !/^javascript:/i.test(t.url || ''));
    check('a file name cannot hold a path', !!t && !/[\\/]/.test(t.fileName || ''), t?.fileName);
    check('folders have string ids and names', m.folders.every((f) => typeof f.id === 'string' && typeof f.name === 'string' && (f.parentId == null || typeof f.parentId === 'string')), JSON.stringify(m.folders).slice(0, 200));
    check('a valid tombstone among broken ones still deletes', m.deletePapers.some((p) => p.id === 'ok2'));
    check('merging the result again changes nothing', (() => { const again = mergeLibraries(libOf(m), libOf(m)); return !again.putPapers.length && !again.remoteChanged; })());
  }
  check('nothing was added to Object.prototype', ({}).title === undefined && ({}).highlights === undefined);
}

// --- times that are not numbers --------------------------------------------------------------
{
  const a = { id: 'p', title: 'mine', mt: { title: NOW }, highlights: [] };
  const b = { id: 'p', title: 'theirs', mt: { title: '9999999999999999' }, highlights: [] };
  const clean = (p) => (sanitize ? sanitize({ papers: [p] }).papers[0] : p);
  const ab = mergePaper(a, clean(b)).paper.title;
  const ba = mergePaper(clean(b), a).paper.title;
  check('a change time written as text is not trusted over a real one, in either direction', ab === ba && ab === 'mine', `${ab} / ${ba}`);
}

// --- what one device can do to another's files ------------------------------------------------
{
  // This device deletes and uploads files by fileName. Whatever the copy in Drive says,
  // the name must stay a PDF directly in the folder.
  const local = { id: 'p', title: 'T', fileName: 'Real et al. 2020 - Paper.pdf', fileLoc: 'folder', highlights: [], updatedAt: 1 };
  const names = ['library.json', 'notes.txt', '../../etc/passwd', '..', '.', '.hidden.pdf', 'sub/dir.pdf', 'back\\slash.pdf', 'nul\u0000.pdf', '', 5, { toString: 'x' }, ['a.pdf']];
  const bad = names.filter((fileName) => {
    const remote = sanitize ? sanitize({ papers: [{ id: 'p', title: 'T', fileName, mt: { fileName: NOW }, updatedAt: NOW }] }).papers[0] : { id: 'p', fileName, mt: { fileName: NOW } };
    const m = mergePaper(local, remote).paper;
    return m.fileName != null && m.fileName !== local.fileName;
  });
  check('a record from outside cannot point a paper at a path, a hidden file or anything that is not a PDF', bad.length === 0, JSON.stringify(bad));
  // Nor can it name another PDF of the same folder, or clear the name (F-07).
  const remote = sanitize({ papers: [{ id: 'p', title: 'T', fileName: 'Somebody Else 2021 - Thesis draft.pdf', mt: { fileName: NOW }, updatedAt: NOW }] }).papers[0];
  const m = mergePaper(local, remote).paper;
  check('the copy in Drive cannot repoint a paper at another PDF of this device\'s papers folder (F-07)', !(m.fileLoc === 'folder' && m.fileName !== local.fileName), `fileName became "${m.fileName}" with fileLoc "${m.fileLoc}"`);
  const cleared = mergePaper(local, { id: 'p', title: 'T', fileName: null, mt: { fileName: NOW }, highlights: [], updatedAt: NOW }).paper;
  check('... nor clear its name (F-07)', cleared.fileName === local.fileName, `fileName became "${cleared.fileName}"`);
  // A name chosen here (a staged PDF moved into the folder under a free name) stays, while
  // a device without the file takes the name from the copy it is given.
  const renamed = mergePaper({ ...local, fileName: 'Real et al. 2020 - Paper (2).pdf', mt: { fileName: NOW - 5 } }, { ...local, fileLoc: undefined, mt: { fileName: NOW } }).paper;
  check('a name chosen on this device survives an older name in Drive stamped later', renamed.fileName === 'Real et al. 2020 - Paper (2).pdf', renamed.fileName);
  const phone = mergePaper({ id: 'p', title: 'T', fileName: 'Real et al. 2020 - Paper.pdf', highlights: [], updatedAt: 1 }, { id: 'p', title: 'T', fileName: 'Real et al. 2020 - Paper (2).pdf', mt: { fileName: NOW }, highlights: [], updatedAt: NOW }).paper;
  check('a device without the PDF takes the name the Mac gave it', phone.fileName === 'Real et al. 2020 - Paper (2).pdf', phone.fileName);
}

finish();
