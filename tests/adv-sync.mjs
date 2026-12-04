// Attacks on sync with Google Drive (lib/sync.js, lib/drive.js) from the Mac's side,
// against the stand-in Drive: every request of a sync refused in turn, a request that
// never answers, uploads that went through unnoticed, duplicate and unreadable files.
// After each, the library on this device must be intact and the next sync must leave
// Drive with exactly one index and one copy of each PDF.
import { launch, EXT } from './harness.mjs';
import { startMockDrive } from './mock-drive.mjs';
import { check, finding, finish, sleep, until, within } from './adv-lib.mjs';

const drive = await startMockDrive();
const browser = await launch();
const extId = await browser.installExtension(EXT);
const base = `chrome-extension://${extId}`;
await sleep(1200);

const pageErrors = [];
async function openLibrary() {
  const page = await browser.newPage();
  page.on('pageerror', (e) => pageErrors.push(e.message));
  await page.goto(`${base}/library/library.html`);
  await page.waitForSelector('#heading h1', { timeout: 15000 });
  await sleep(400);
  return page;
}
let lib = await openLibrary();

// A papers folder with three papers, and Drive configured but never synced. Nothing in
// this suite parses a PDF, so the "PDFs" are small files with the right first bytes.
const PAPERS = [1, 2, 3].map((n) => ({ id: `paper-${n}`, title: `Paper ${n}`, authors: ['A B'], year: 2020 + n, fileName: `B ${2020 + n} - Paper ${n}.pdf`, fileLoc: 'folder', fileSize: 2000 + n, pages: 1, addedAt: n, updatedAt: n, folderIds: [], tags: [], status: 'unread', starred: false, highlights: [{ id: `hl-${n}`, page: 1, rects: [[0, 0, 1, 1]], color: 'yellow', text: `highlight ${n}`, createdAt: n }], indexed: true }));
await lib.evaluate(async (papers, ep) => {
  const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('Papers', { create: true });
  window.showDirectoryPicker = async () => dir;
  await (await import('../lib/files.js')).pickFolder();
  const db = await import('../lib/db.js');
  for (const p of papers) {
    const w = await (await dir.getFileHandle(p.fileName, { create: true })).createWritable();
    await w.write(new Uint8Array(p.fileSize).fill(0x20).map((v, i) => '%PDF-1.4\n'.charCodeAt(i) || v));
    await w.close();
    await db.putPaper(p, { touch: false });
  }
  await db.kvSet('driveBase', ep.drive);
  await db.kvSet('authEndpoints', ep.auth);
  await db.kvSet('googleClientId', 'test-client.apps.googleusercontent.com');
  await db.kvSet('gtoken', { token: 'test-token', exp: Date.now() + 3600e3 });
  await db.kvSet('gconnected', true);
}, PAPERS, drive.endpoints);

const sync = (page = lib) => page.evaluate(async () => {
  const { runSync } = await import('../lib/sync.js');
  const { extPlatform } = await import('../lib/platform-ext.js');
  try { return await runSync(extPlatform); } catch (e) { return { threw: e.message }; }
}).catch((e) => ({ threw: `page gone: ${e.message}` }));
const local = () => lib.evaluate(async () => {
  const db = await import('../lib/db.js');
  const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('Papers');
  const names = [];
  for await (const [n] of dir.entries()) names.push(n);
  return { papers: await db.listPapers(), names: names.sort(), state: await (await import('../lib/sync.js')).getSyncState() };
});
/** Forgets everything about Drive on both sides, so each trial starts from "never synced". */
async function reset() {
  drive.state.fault = null;
  drive.files.clear();
  drive.tokens.add('test-token');
  await lib.evaluate(async (papers) => {
    const db = await import('../lib/db.js');
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('Papers');
    for (const p of await db.listPapers()) if (!papers.some((q) => q.id === p.id)) await db.deletePaper(p.id);
    for (const p of papers) await db.putPaper(p, { touch: false });
    const keep = new Set(papers.map((p) => p.fileName));
    const stray = [];
    for await (const [n] of dir.entries()) if (/\.pdf$/i.test(n) && !keep.has(n)) stray.push(n);
    for (const n of stray) await dir.removeEntry(n);
    for (const k of ['driveFolderId', 'indexCache', 'deleted', 'deletedFolders']) await db.kvDel(k);
    await db.kvSet('gtoken', { token: 'test-token', exp: Date.now() + 3600e3 });
  }, PAPERS);
}
const intact = (l) => l.papers.length === PAPERS.length && PAPERS.every((p) => { const q = l.papers.find((x) => x.id === p.id); return q && q.title === p.title && q.highlights.length === 1 && q.fileName === p.fileName && l.names.includes(p.fileName); });
function driveOk() {
  const live = drive.live();
  const pdfs = live.filter((f) => /\.pdf$/i.test(f.name));
  const indexes = live.filter((f) => f.name === 'library.json');
  const idx = indexes.length === 1 ? JSON.parse(indexes[0].data.toString()) : null;
  const problems = [];
  if (indexes.length !== 1) problems.push(`${indexes.length} library.json`);
  if (pdfs.length !== PAPERS.length) problems.push(`${pdfs.length} PDFs (${pdfs.map((f) => f.name).join(', ')})`);
  if (new Set(pdfs.map((f) => f.name)).size !== pdfs.length) problems.push('two PDFs with one name');
  if (idx && idx.papers.length !== PAPERS.length) problems.push(`${idx.papers.length} papers in the index`);
  if (idx && !idx.papers.every((p) => pdfs.some((f) => f.id === p.driveId && f.data.length === p.fileSize))) problems.push('a paper without its PDF in Drive');
  if (live.filter((f) => f.mimeType === 'application/vnd.google-apps.folder').length !== 1) problems.push('not exactly one Papershelf folder');
  return problems.join('; ');
}

// --- baseline, and how many requests one first sync makes --------------------------------------
await reset();
const mark = drive.log.length;
const first = await sync();
const steps = drive.log.slice(mark);
check(`baseline: a first sync of three papers works (${steps.length} requests)`, first.ok && first.uploaded === 3 && !driveOk(), `${JSON.stringify(first)} ${driveOk()}`);
const again = await sync();
check('a second sync right after it changes nothing', again.ok && !again.uploaded && drive.log.length - mark - steps.length <= 2 && !driveOk(), `${drive.log.length - mark - steps.length} more requests`);

// --- every request of a sync refused in turn ------------------------------------------------------
const FAULTS = {
  'refused with 403': () => ({ status: 403, message: 'The caller does not have permission', reason: 'forbidden' }),
  'answered with 404': () => ({ status: 404, message: 'File not found', reason: 'notFound' }),
  'answered with 500': () => ({ status: 500 }),
  'answered with 429': () => ({ status: 429, reason: 'rateLimitExceeded' }),
  'answered with 401': () => ({ status: 401, reason: 'authError' }),
};
for (const [what, make] of Object.entries(FAULTS)) {
  const bad = [];
  for (let k = 1; k <= steps.length; k++) {
    await reset();
    // A lasting refusal hits the k-th request only; a passing one hits it once.
    let count = 0;
    drive.state.fault = () => (++count === k ? make(1) : null);
    const res = await within(sync(), 40000);
    const l = await local();
    if (res === '__timeout__') { bad.push(`step ${k} (${steps[k - 1]}): no answer`); break; }
    if (res.threw) bad.push(`step ${k}: threw ${res.threw}`);
    if (!intact(l)) bad.push(`step ${k} (${steps[k - 1]}): the local library changed`);
    if (l.state.phase === 'syncing') bad.push(`step ${k}: still "syncing" afterwards`);
    drive.state.fault = null;
    let healed = '';
    for (let tries = 0; tries < 3; tries++) { const r = await sync(); healed = r.ok ? driveOk() : `sync: ${r.error || JSON.stringify(r)}`; if (!healed) break; }
    if (healed) bad.push(`step ${k} (${steps[k - 1]}): afterwards ${healed}`);
    if (!intact(await local())) bad.push(`step ${k}: the local library changed after recovery`);
  }
  check(`each of the ${steps.length} requests ${what}: library intact, and the next syncs leave Drive complete without duplicates`, bad.length === 0, bad.slice(0, 3).join(' | '));
}
check('no page error during all of that', pageErrors.length === 0, pageErrors[0]);

// --- an upload that arrived although this device never heard back ------------------------------------
{
  await reset();
  await sync();
  // Drive has the PDFs; this device forgets that it uploaded them (the answer was lost).
  await lib.evaluate(async () => { const db = await import('../lib/db.js'); for (const p of await db.listPapers()) await db.updatePaper(p.id, (cur) => { delete cur.driveId; }, { touch: false, silent: true }); });
  const r = await sync();
  const everMade = [...drive.files.values()].filter((f) => /\.pdf$/i.test(f.name)).length;
  check('PDFs already in Drive under the same name and size are adopted, not uploaded again', r.ok && !driveOk() && everMade === PAPERS.length, `${everMade} PDF files ever made; ${JSON.stringify(r)} ${driveOk()}`);
}

// --- a request that never answers ----------------------------------------------------------------------
{
  await reset();
  let n = 0;
  drive.state.fault = () => (++n === 3 ? { hang: true } : null);
  const res = await within(sync(), 30000); // Drive's answer is waited for 15 s, then asked again
  const other = await openLibrary();
  const second = await within(sync(other), 5000);
  check('a Drive request that never answers does not leave sync waiting forever (F-11)', res !== '__timeout__' && res.ok, res !== '__timeout__' ? JSON.stringify(res) : `no result after 30 s; a second tab's sync returns ${JSON.stringify(second)}; state "${(await local()).state.phase}"`);
  drive.state.fault = null;
  // Closing a tab mid-sync gives up its lock too.
  await lib.close();
  lib = other;
  const after = await within(sync(), 30000);
  check('after the stuck tab is closed, another tab syncs normally', after !== '__timeout__' && after.ok && !driveOk(), `${JSON.stringify(after)} ${driveOk()}`);
}

// --- files in Drive that are not what sync expects --------------------------------------------------------
{
  await reset();
  await sync();
  drive.add('changes-evil01.json', 'this is not JSON at all');
  drive.add('changes-evil02.json', JSON.stringify({ app: 'papershelf', papers: 'none' }));
  drive.add('changes-evil03.json', JSON.stringify({ app: 'papershelf', version: 1, papers: [null, 7, { id: 'paper-1', title: { innerHTML: '<img src=x>' }, tags: 'x', highlights: 9, mt: { title: 9e15, tags: 9e15 }, updatedAt: 9e15 }, { id: { a: 1 } }], folders: 'none', deleted: 'all', deletedFolders: [1] }));
  drive.add('changes-.json', JSON.stringify({ app: 'papershelf', papers: [] }));
  drive.add('changes-../x.json', JSON.stringify({ app: 'papershelf', papers: [] }));
  drive.add('Changes-UPPER.JSON', '{}');
  drive.add('library (1).json', JSON.stringify({ app: 'papershelf', papers: [], deleted: { 'paper-1': { at: Date.now() }, 'paper-2': { at: Date.now() }, 'paper-3': { at: Date.now() } } }));
  drive.add('unrelated.txt', 'hello');
  const r = await sync();
  const l = await local();
  check('unreadable and wrong-typed change files do not stop a sync', r.ok === true, JSON.stringify(r));
  check('... nor damage the library (a wrong-typed copy of a paper is brought to shape)', l.papers.length === 3 && l.papers.every((p) => typeof p.title === 'string' && Array.isArray(p.tags) && Array.isArray(p.highlights)), JSON.stringify(l.papers.map((p) => [p.id, typeof p.title, Array.isArray(p.tags)])));
  check('... and no PDF leaves the folder (a file that merely looks like the index, full of tombstones, is ignored)', PAPERS.every((p) => l.names.includes(p.fileName)), l.names.join(', '));
  // The far-future stamp on that copy made its missing fileName win too: the paper was
  // downloaded again under a new name and the first file stayed behind (F-07).
  check('a copy from Drive cannot detach a paper from its PDF in the folder (F-07)', l.papers.find((p) => p.id === 'paper-1').fileName === PAPERS[0].fileName && l.names.filter((n) => /\.pdf$/.test(n)).length === PAPERS.length, `paper-1 now points at "${l.papers.find((p) => p.id === 'paper-1').fileName}"; folder: ${l.names.filter((n) => /\.pdf$/.test(n)).join(', ')}`);
  // A title stamped far in the future by that file can still be changed here.
  await lib.evaluate(async () => { await (await import('../lib/db.js')).updatePaper('paper-1', (cur) => { cur.title = 'Renamed after the attack'; }); });
  await sync();
  await sync();
  check('a field stamped far in the future by such a file can still be edited afterwards', (await local()).papers.find((p) => p.id === 'paper-1').title === 'Renamed after the attack' && drive.json('library.json').papers.find((p) => p.id === 'paper-1').title === 'Renamed after the attack');
  check('no page error', pageErrors.length === 0, pageErrors[0]);
}

// --- the index in Drive is unreadable ------------------------------------------------------------------
{
  await reset();
  await sync();
  for (const [name, body] of Object.entries({ 'cut off': '{"app":"papershelf","papers":[{"id":"paper-1","ti', 'empty': '', 'another kind of file': '<html></html>' })) {
    drive.add('library.json', body);
    const r = await sync();
    const l = await local();
    check(`an index that is ${name} does not harm the library on this Mac`, intact(l), `${l.papers.length} papers`);
    check(`an index that is ${name} is replaced from this Mac's library (the Mac owns it) instead of failing every sync (F-14)`, r.ok === true && !driveOk(), `sync: ${r.error || JSON.stringify(r)} ${driveOk()}`);
    const kept = drive.live().filter((f) => /^library \(unreadable .*\)\.json$/.test(f.name));
    check(`... and the unreadable index is kept in Drive under another name (${name})`, kept.some((f) => f.data.toString() === body), kept.map((f) => f.name).join(', '));
  }
  drive.byName('library.json') && drive.files.delete(drive.byName('library.json').id);
  const r = await sync();
  check('once the index is removed by hand, sync writes a new one', r.ok && !driveOk(), `${JSON.stringify(r)} ${driveOk()}`);
}

// --- two index files ----------------------------------------------------------------------------------------
{
  await reset();
  await sync();
  // A second library.json appears (two Macs set up at the same moment, or a restored copy),
  // holding a paper the first one lacks.
  const folder = drive.folder();
  const other = { id: 'from-other-mac', title: 'Saved on the other Mac', authors: [], highlights: [], tags: [], folderIds: [], status: 'unread', starred: false, updatedAt: Date.now(), addedAt: Date.now() };
  const id = `dup_${Date.now()}`;
  drive.files.set(id, { id, name: 'library.json', mimeType: 'application/json', parents: [folder.id], trashed: false, data: Buffer.from(JSON.stringify({ app: 'papershelf', version: 1, papers: [other], folders: [], deleted: {}, deletedFolders: {} })), md5Checksum: 'x', modifiedTime: new Date().toISOString() });
  await sync();
  await sync();
  const l = await local();
  finding('F-15', 'a second library.json in the Drive folder is merged too, so nothing in it stays invisible', l.papers.some((p) => p.id === 'from-other-mac'), `${l.papers.length} papers here; ${drive.live().filter((f) => f.name === 'library.json').length} index files in Drive`);
}

await browser.close().catch(() => {});
await drive.close();
finish();
