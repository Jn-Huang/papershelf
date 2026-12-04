// The merge rules behind sync, checked without a browser.
import {
  mergePaper, mergeLibraries, foldLibraries, pendingChanges, isEmptyChanges, stripLocal, stable,
} from '../papershelf/lib/merge.js';

let failures = 0;
function check(name, cond, detail = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
  if (!cond) failures++;
}
const clone = (x) => JSON.parse(JSON.stringify(x));
const lib = (papers = [], folders = [], deleted = {}, deletedFolders = {}) => ({ papers, folders, deleted, deletedFolders });
const paper = (over = {}) => ({ id: 'p1', title: 'A paper', authors: ['Ada L'], tags: [], folderIds: [], status: 'unread', starred: false, highlights: [], updatedAt: 100, ...over });
const hl = (id, at, over = {}) => ({ id, page: 1, rects: [[1, 2, 3, 4]], color: 'yellow', text: id, createdAt: at, ...over });

// --- one paper ---------------------------------------------------------------------
{
  const mac = paper({ tags: ['nlp'], mt: { tags: 200 }, updatedAt: 200, fileLoc: 'folder', indexed: true });
  const phone = paper({ starred: true, status: 'reading', mt: { starred: 300, status: 300 }, updatedAt: 300 });
  const m = mergePaper(mac, phone).paper;
  check('edits to different fields on two devices both survive', m.starred === true && m.status === 'reading' && m.tags[0] === 'nlp');
  check('per-device fields come from this device only', m.fileLoc === 'folder' && m.indexed === true);
  const back = mergePaper(phone, m).paper;
  check('both devices end up with the same paper', stable(stripLocal(back)) === stable(stripLocal(m)));
  check('the phone does not inherit the Mac\'s file location', back.fileLoc === undefined);
}
{
  const a = paper({ notes: 'older', mt: { notes: 200 } });
  const b = paper({ notes: 'newer', mt: { notes: 300 } });
  check('the later edit of the same field wins, in either direction', mergePaper(a, b).paper.notes === 'newer' && mergePaper(b, a).paper.notes === 'newer');
  const r = mergePaper(b, b);
  check('identical copies need no write on either side', !r.localChanged && !r.remoteChanged);
}
{
  const a = paper({ highlights: [hl('h1', 10), hl('h2', 20)] });
  const b = paper({ highlights: [hl('h1', 10), hl('h3', 30)] });
  const m = mergePaper(a, b);
  check('highlights made on both devices are all kept', m.paper.highlights.map((x) => x.id).join() === 'h1,h2,h3');
  check('both sides are told to update', m.localChanged && m.remoteChanged);

  const deletedOnPhone = paper({ highlights: [hl('h3', 30)], hlDeleted: { h1: 500 } });
  const m2 = mergePaper(m.paper, deletedOnPhone).paper;
  check('a highlight deleted on one device does not come back', m2.highlights.map((x) => x.id).join() === 'h2,h3' && m2.hlDeleted.h1 === 500);

  const recolored = paper({ highlights: [hl('h1', 10, { color: 'green', updatedAt: 400 })] });
  check('recoloring wins over the older copy', mergePaper(a, recolored).paper.highlights.find((x) => x.id === 'h1').color === 'green');
  const recoloredLater = paper({ highlights: [hl('h1', 10, { color: 'pink', updatedAt: 900 })] });
  check('a highlight edited after it was deleted elsewhere is kept', mergePaper(deletedOnPhone, recoloredLater).paper.highlights.some((x) => x.id === 'h1'));
}

// --- whole libraries -----------------------------------------------------------------
{
  const mac = lib([paper({ id: 'a' }), paper({ id: 'b', fileLoc: 'folder' })], [{ id: 'f1', name: 'Reading', updatedAt: 5 }]);
  const drive = lib([paper({ id: 'b' }), paper({ id: 'c', title: 'From the phone' })], [{ id: 'f1', name: 'Reading list', updatedAt: 9 }, { id: 'f2', name: 'New', updatedAt: 3 }]);
  const m = mergeLibraries(mac, drive);
  check('papers from both sides are in the result', m.papers.map((p) => p.id).sort().join() === 'a,b,c');
  check('only what is new here is written here', m.putPapers.map((p) => p.id).join() === 'c' && m.deletePapers.length === 0);
  check('the other side is flagged as missing something', m.remoteChanged === true);
  check('the newer folder name wins and new folders arrive', m.folders.find((f) => f.id === 'f1').name === 'Reading list' && m.putFolders.length === 2);
  const again = mergeLibraries({ ...m }, { papers: m.papers.map(stripLocal), folders: m.folders, deleted: m.deleted, deletedFolders: m.deletedFolders });
  check('merging again changes nothing', !again.remoteChanged && !again.putPapers.length && !again.putFolders.length);
}
{
  const now = Date.now();
  const macDeleted = lib([paper({ id: 'a' })], [], { b: { at: now, driveId: 'D1' } });
  const drive = lib([paper({ id: 'a' }), paper({ id: 'b', starred: true, mt: { starred: now + 5 } })]);
  const m = mergeLibraries(macDeleted, drive);
  check('a paper deleted here is not brought back by the other copy', !m.papers.some((p) => p.id === 'b') && m.remoteChanged);
  check('the tombstone keeps the Drive file id for cleanup', m.deleted.b.driveId === 'D1');

  const phone = lib([paper({ id: 'a' }), paper({ id: 'b' })]);
  const m2 = mergeLibraries(phone, lib([paper({ id: 'a' })], [], { b: { at: now } }));
  check('a paper deleted elsewhere is removed here', m2.deletePapers.map((p) => p.id).join() === 'b' && m2.papers.length === 1);

  const absent = mergeLibraries(lib([paper({ id: 'a' }), paper({ id: 'z' })]), lib([paper({ id: 'a' })]));
  check('a paper merely absent from the other copy is never deleted', absent.papers.length === 2 && absent.deletePapers.length === 0);

  const old = mergeLibraries(lib([], [], { gone: { at: now - 500 * 86400000 } }), lib());
  check('very old tombstones are dropped', !('gone' in old.deleted));
}
{
  const gone = Date.now();
  const m = mergeLibraries(lib([], [{ id: 'f1', name: 'X', updatedAt: 1 }]), lib([], [], {}, { f1: { at: gone } }));
  check('a folder deleted elsewhere is removed here', m.deleteFolders.length === 1 && m.folders.length === 0);
}

// --- change files (what a phone uploads) -----------------------------------------------
{
  const index = lib([paper({ id: 'a' }), paper({ id: 'b' })]);
  const phone = clone(index);
  check('a phone in step with the index has nothing to send', isEmptyChanges(pendingChanges(phone, index)));
  phone.papers[1].highlights.push(hl('h9', 50));
  phone.papers.push(paper({ id: 'n', title: 'Saved on the phone', driveId: 'D9' }));
  const pending = pendingChanges(phone, index);
  check('only the changed and new papers are sent', pending.papers.map((p) => p.id).sort().join() === 'b,n');

  const tablet = lib([paper({ id: 'a', starred: true, mt: { starred: 700 } })]);
  const folded = foldLibraries([index, pending, tablet]);
  check('the hub folds every device\'s changes into one library',
    folded.papers.length === 3 && folded.papers.find((p) => p.id === 'b').highlights.length === 1 && folded.papers.find((p) => p.id === 'a').starred === true);
  check('once the index has absorbed them, the phone has nothing left to send', isEmptyChanges(pendingChanges(phone, foldLibraries([index, pending]))));
  check('a partial change file never removes papers it does not mention', foldLibraries([index, lib([paper({ id: 'b' })])]).papers.length === 2);
}
{
  const a = { b: 1, a: [1, { y: 2, x: 1 }], c: undefined };
  const b = { a: [1, { x: 1, y: 2 }], b: 1 };
  check('key order does not make two records look different', stable(a) === stable(b));
}

console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
process.exit(failures ? 1 : 0);
