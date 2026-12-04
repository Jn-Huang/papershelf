// Attacks on the library's data in the extension: a library.json in the papers folder
// that is damaged or written by someone else, files that are not what their name says,
// names the file system refuses, the folder disappearing, two tabs writing at once.
//
// The papers folder is played by a folder in the browser's private file system, as in
// the other suites, so nothing here touches the user's real folders.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { launch, EXT, OUT } from './harness.mjs';
import { check, finding, finish, sleep, until, within } from './adv-lib.mjs';

const fx = path.join(OUT, 'fixtures');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'papershelf-adv-data-'));
process.on('exit', () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });

const browser = await launch();
const extId = await browser.installExtension(EXT);
const base = `chrome-extension://${extId}`;
await sleep(1200);

const pageErrors = [];
async function openLibrary() {
  const page = await browser.newPage();
  page.on('pageerror', (e) => pageErrors.push(e.message));
  page.on('dialog', (d) => d.accept().catch(() => {}));
  await page.goto(`${base}/library/library.html`);
  await page.waitForSelector('#heading h1', { timeout: 15000 });
  await sleep(400);
  return page;
}
let lib = await openLibrary();

/** Connects a fresh folder that already holds `files` ({name: text}). → error message or '' */
let folderSeq = 0;
async function connectFolder(page, files = {}) {
  const name = `Papers${++folderSeq}`;
  return page.evaluate(async (dirName, entries) => {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle(dirName, { create: true });
    for (const [n, text] of Object.entries(entries)) {
      const w = await (await dir.getFileHandle(n, { create: true })).createWritable();
      await w.write(text);
      await w.close();
    }
    window.showDirectoryPicker = async () => dir;
    const filesMod = await import('../lib/files.js');
    try { await filesMod.pickFolder(); return ''; } catch (e) { return `${e.name}: ${e.message}`; }
  }, name, files).then((err) => ({ err, name }));
}
const wipe = (page) => page.evaluate(async () => {
  const db = await import('../lib/db.js');
  for (const p of await db.listPapers()) await db.deletePaper(p.id);
  for (const f of await db.listFolders()) await db.deleteFolder(f.id).catch(() => {});
  for (const k of ['tombstones', 'deleted', 'deletedFolders']) await db.kvDel(k);
});
const papers = (page) => page.evaluate(async () => (await import('../lib/db.js')).listPapers());
const folderNames = (page, dirName) => page.evaluate(async (d) => {
  const out = [];
  for await (const [n] of (await (await navigator.storage.getDirectory()).getDirectoryHandle(d)).entries()) out.push(n);
  return out.sort();
}, dirName);

/** Reloads the library and clicks through every paper. → { rows, errors, planted } */
async function renderAll(page) {
  const before = pageErrors.length;
  await page.reload();
  const up = await within(page.waitForSelector('#heading h1', { timeout: 15000 }).then(() => true, () => false), 16000, false);
  await sleep(500);
  const rows = await page.$$eval('.paper', (els) => els.length).catch(() => -1);
  for (let i = 0; i < Math.min(rows, 30); i++) {
    await page.evaluate((n) => document.querySelectorAll('.paper')[n]?.click(), i);
    await sleep(60);
  }
  const planted = await page.evaluate(() => ({
    marked: document.querySelectorAll('[data-pwn], .pwn, #pwn, img[src="x"], iframe, form[action], link[href*="evil"], style').length,
    xss: window.__xss || 0,
    text: document.body.innerText.includes('PWN-MARK'),
  }));
  return { up, rows, errors: pageErrors.slice(before), planted };
}

const record = (over = {}) => ({ id: `id-${Math.random().toString(36).slice(2)}`, title: 'A normal paper', authors: ['Ada Lovelace'], year: 2020, venue: 'V', abstract: '', doi: '', arxivId: '', url: 'https://example.org/p', pdfUrl: '', fileName: null, fileLoc: null, fileSize: 0, pages: 0, addedAt: 1, updatedAt: 1, folderIds: [], tags: [], status: 'unread', starred: false, highlights: [], ...over });
const index = (papersList, folders = [], extra = {}) => JSON.stringify({ app: 'papershelf', version: 1, savedAt: new Date().toISOString(), folders, papers: papersList, ...extra });

// --- 1. a library.json that is damaged ------------------------------------------------------
{
  const good = index([record({ id: 'keep', title: 'Kept paper' })]);
  await connectFolder(lib, { 'library.json': good });
  check('baseline: a well-formed library.json is restored', (await papers(lib)).some((p) => p.id === 'keep'));

  const damaged = {
    'empty file': '',
    'cut off in the middle': good.slice(0, Math.floor(good.length / 2)),
    'not JSON': '<!doctype html><title>404</title>',
    'the word null': 'null',
    'a number': '42',
    'a list': '[1,2,3]',
    'another app\'s file': JSON.stringify({ app: 'something-else', papers: [record()] }),
    'papers is a string': JSON.stringify({ app: 'papershelf', papers: 'all of them' }),
    'papers is an object': JSON.stringify({ app: 'papershelf', papers: { 0: record() } }),
    'a byte order mark and binary': `﻿\u0000\u0001${good}`,
    'folders is not a list': JSON.stringify({ app: 'papershelf', version: 1, papers: [record({ id: 'with-bad-folders', title: 'Still imported' })], folders: { a: 1 } }),
    'folders holds junk': JSON.stringify({ app: 'papershelf', version: 1, papers: [record({ id: 'with-junk-folders', title: 'Still imported 2' })], folders: [null, 5, 'x', { name: 'no id' }] }),
  };
  for (const [name, text] of Object.entries(damaged)) {
    const { err } = await connectFolder(lib, { 'library.json': text });
    const now = await papers(lib);
    check(`library.json, ${name}: the folder still connects and the library is kept`, !err && now.some((p) => p.id === 'keep'), err || `${now.length} papers`);
  }
  const after = await papers(lib);
  check('papers next to a damaged folder list are still restored', after.some((p) => p.id === 'with-bad-folders') && after.some((p) => p.id === 'with-junk-folders'));
  const r = await renderAll(lib);
  check('the library still shows after all of these', r.up && r.rows >= 1 && !r.errors.length, r.errors[0] || `${r.rows} rows`);
}

// --- 2. a library.json written by someone else ------------------------------------------------
//
// "Here is my papers folder" is how a library travels between people. Its library.json
// is then somebody else's text, restored into pages that hold extension privileges.
await wipe(lib);
{
  const html = '<img src="x" data-pwn="1"><iframe src="https://evil.example/"></iframe><link rel="stylesheet" href="https://evil.example/x.css"><b class="pwn">PWN-MARK</b>';
  const asAttrs = { innerHTML: html, outerHTML: html, className: 'pwn', id: 'pwn', hidden: true, style: { position: 'fixed', inset: '0' }, dataset: { pwn: '1' }, textContent: 'PWN-MARK', contentEditable: 'true', title: 'PWN-MARK' };
  const hostile = [
    record({ id: 'obj-title', title: asAttrs }),
    record({ id: 'obj-venue', title: 'Venue as object', venue: asAttrs, year: asAttrs }),
    record({ id: 'obj-tags', title: 'Tags as objects', tags: [asAttrs, 'ok', 5, null, ['x']] }),
    record({ id: 'obj-authors', title: 'Authors as objects', authors: [asAttrs, null, 7] }),
    record({ id: 'obj-notes', title: 'Notes and abstract as objects', notes: asAttrs, abstract: asAttrs }),
    record({ id: 'obj-hl', title: 'Highlight text as object', highlights: [{ id: 'h1', page: 1, rects: [[1, 2, 3, 4]], color: asAttrs, text: asAttrs, createdAt: 1 }, null, 5, { id: 'h2', text: 'fine', page: 'x', rects: 'none' }] }),
    record({ id: 'obj-ids', title: 'Identifiers as objects', doi: asAttrs, arxivId: asAttrs, url: asAttrs }),
  ];
  const { err } = await connectFolder(lib, { 'library.json': index(hostile, [{ id: 'f-obj', name: asAttrs, parentId: null }]) });
  check('a library.json with objects where text belongs still connects', !err, err);
  const r = await renderAll(lib);
  check('the library shows every one of those records without an error', r.up && r.rows === hostile.length && !r.errors.length, r.errors[0] || `${r.rows} of ${hostile.length} rows`);
  check('no field of a restored record reaches the page as markup or as element properties (F-01)', r.planted.marked === 0 && !r.planted.text, JSON.stringify(r.planted));
  const stored = await papers(lib);
  check('what was stored holds text where text belongs', stored.every((p) => typeof p.title === 'string' && typeof (p.venue ?? '') === 'string' && p.tags.every((t) => typeof t === 'string') && p.authors.every((a) => typeof a === 'string') && p.highlights.every((h) => typeof h.text === 'string')));
}

await wipe(lib);
{
  const shapes = [
    record({ id: 'status-unknown', title: 'Status from the future', status: 'archived' }),
    record({ id: 'status-odd', title: 'Status with a dot', status: 'x.pwn y' }),
    record({ id: 'no-arrays', title: 'Lists missing', authors: null, tags: null, folderIds: null, highlights: null }),
    record({ id: 'strings-for-arrays', title: 'Text where lists belong', authors: 'Solo Author', tags: 'one-tag', folderIds: 'f1', highlights: 'none' }),
    record({ id: 'numbers', title: 12345, year: 'two thousand', addedAt: 'yesterday', updatedAt: 'now', pages: 'many', fileSize: -5 }),
    record({ id: 'title-missing', title: undefined }),
    record({ id: 'title-null', title: null }),
    record({ id: 'bad-times', title: 'Times out of range', addedAt: 8.64e15 + 1, updatedAt: -1e300 }),
    record({ id: 'bad-urls', title: 'Addresses', url: 'javascript:document.body.dataset.pwn=1', pdfUrl: 'data:text/html,x', doi: '10.1/x"><img src=x data-pwn=1>', arxivId: '../../../etc/passwd' }),
    record({ id: 'bidi', title: '‮gnp.exe ⁦evil⁩ \u0000 😀 \ud800 lone surrogate ​​', authors: ['‮', ''], tags: ['‮#', ' ', ''] }),
    record({ id: 'long', title: 'T'.repeat(200000), authors: Array.from({ length: 5000 }, (_, i) => `Author ${i}`), tags: Array.from({ length: 2000 }, (_, i) => `t${i}`), abstract: 'a '.repeat(500000), notes: 'n'.repeat(1000000) }),
    record({ id: 'unknown-fields', title: 'Fields this version does not know', futureField: { a: [1, 2, { b: 3 }] }, mt: { futureField: 5 }, __proto__x: 1 }),
    record({ id: 'path-file', title: 'A file name that is a path', fileName: '../../Library/Preferences/x.plist', fileLoc: 'folder' }),
    record({ id: 'dot-file', title: 'A file name that is the folder', fileName: '.', fileLoc: 'folder' }),
    record({ id: 'index-file', title: 'A file name that is the index', fileName: 'library.json', fileLoc: 'folder' }),
    record({ id: 'dup', title: 'Duplicate id, first', updatedAt: 5 }),
    record({ id: 'dup', title: 'Duplicate id, second', updatedAt: 9 }),
    record({ id: 'hl-shapes', title: 'Highlights of odd shapes', highlights: [{ id: 'a', page: -1, rects: [[NaN, 'x']], text: 'a', color: 'no-such-colour' }, { id: 'a', page: 1e9, rects: [], text: 'dup id' }, { id: 'b', at: 'x', text: '' }, { page: 1, text: 'no id' }] }),
  ];
  const folders = [{ id: 'loop-a', name: 'A', parentId: 'loop-b' }, { id: 'loop-b', name: 'B', parentId: 'loop-a' }, { id: 'self', name: 'Self', parentId: 'self' }, { id: 'orphan', name: 'Orphan', parentId: 'gone' }, { id: 'deep0', name: 'd0', parentId: null }, ...Array.from({ length: 300 }, (_, i) => ({ id: `deep${i + 1}`, name: `d${i + 1}`, parentId: `deep${i}` })), { id: 'bidi', name: '‮\u0000/..\\', parentId: null }, { id: 'empty-name', name: '', parentId: null }];
  const { err } = await connectFolder(lib, { 'library.json': index(shapes, folders) });
  check('a library.json with every field in the wrong shape still connects', !err, err);
  const now = await papers(lib);
  const r = await renderAll(lib);
  check('the library shows after restoring it (unknown status, missing lists, odd types, folder loops)', r.up && r.rows >= 10 && !r.errors.length, r.errors[0] || `${r.rows} rows`);
  check('nothing in it reached the page as markup', r.planted.marked === 0, JSON.stringify(r.planted));
  check('a restored address can only be http(s)', now.every((p) => !p.url || /^https?:\/\//i.test(p.url)), now.find((p) => p.url && !/^https?:/i.test(p.url))?.url);
  check('a restored file name cannot be a path, the folder itself or the index', now.every((p) => !p.fileName || (!/[\\/]/.test(p.fileName) && !/^\.+$/.test(p.fileName) && p.fileName !== 'library.json')), now.filter((p) => p.fileName).map((p) => p.fileName).join(' | '));

  // The reader with such a record.
  const before = pageErrors.length;
  const reader = await browser.newPage();
  reader.on('pageerror', (e) => pageErrors.push(e.message));
  await reader.goto(`${base}/reader/reader.html?id=hl-shapes`);
  await sleep(1500);
  const alive = await within(reader.evaluate(() => document.body.innerText.length), 5000);
  check('the reader opens a record with malformed highlights without an error', alive !== '__timeout__' && pageErrors.length === before, pageErrors[before] || 'no answer');
  await reader.close();
}

// --- 3. deleting a paper whose file name was planted ---------------------------------------
await wipe(lib);
{
  const { name, err } = await connectFolder(lib, {
    'notes-of-mine.txt': 'not a paper',
    'library.json': index([
      record({ id: 'thief', title: 'Points at a file that is not its own', fileName: 'notes-of-mine.txt', fileLoc: 'folder' }),
      record({ id: 'thief2', title: 'Points at the index', fileName: 'library.json', fileLoc: 'folder' }),
    ]),
  });
  await lib.evaluate(async () => {
    const files = await import('../lib/files.js');
    const db = await import('../lib/db.js');
    for (const p of await db.listPapers()) { await files.removePdf(p); await db.deletePaper(p.id); }
  });
  const left = await folderNames(lib, name);
  check('deleting a restored paper cannot remove a file that is not a PDF of the library', !err && left.includes('notes-of-mine.txt'), left.join(' | '));
}

// --- 4. files that are not what they claim ---------------------------------------------------
await wipe(lib);
{
  const { name } = await connectFolder(lib, {});
  // A structurally valid PDF whose trailer says it is encrypted.
  const encrypted = '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]>>endobj\n4 0 obj<</Filter/Standard/V 1/R 2/O(' + 'a'.repeat(32) + ')/U(' + 'b'.repeat(32) + ')/P -44>>endobj\ntrailer<</Root 1 0 R/Encrypt 4 0 R/ID[<00><00>]/Size 5>>\n%%EOF\n';
  // A PDF that inflates: one page whose content stream is 300 MB of spaces, 300 KB on disk.
  const bomb = zlib.deflateSync(Buffer.alloc(300 * 1024 * 1024, 0x20), { level: 9 });
  const bombPdf = Buffer.concat([Buffer.from(`%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Contents 4 0 R>>endobj\n4 0 obj<</Length ${bomb.length}/Filter/FlateDecode>>stream\n`), bomb, Buffer.from('\nendstream endobj\ntrailer<</Root 1 0 R/Size 5>>\n%%EOF\n')]);
  const cases = {
    'zero.pdf': Buffer.alloc(0),
    'only-header.pdf': Buffer.from('%PDF-'),
    'webpage.pdf': Buffer.from('<!doctype html><html><body>Please log in. %PDF- is mentioned here.</body></html>'),
    'png.pdf': Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(2000, 7)]),
    'cut.pdf': fs.readFileSync(path.join(fx, 'a.pdf')).subarray(0, 40000),
    'tail-only.pdf': Buffer.concat([Buffer.from('%PDF-1.7\n'), fs.readFileSync(path.join(fx, 'a.pdf')).subarray(-3000)]),
    'encrypted.pdf': Buffer.from(encrypted),
    'garbage-after-header.pdf': Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.from(Array.from({ length: 200000 }, (_, i) => (i * 7919) % 256))]),
    'bomb.pdf': bombPdf,
  };
  const paths = [];
  for (const [n, data] of Object.entries(cases)) { const f = path.join(tmp, n); fs.writeFileSync(f, data); paths.push(f); }
  const before = pageErrors.length;
  await (await lib.$('#file-input')).uploadFile(...paths);
  // Every file is refused or saved; the page must come back and answer.
  const settled = await until(async () => {
    const toast = await within(lib.$eval('#toast', (e) => (e.hidden ? '' : e.textContent)).catch(() => ''), 4000, '');
    return /could not|not a PDF|Added|added|saved|Nothing/i.test(toast) ? toast : null;
  }, { timeout: 120000, every: 500 });
  const answered = await within(lib.evaluate(() => 1), 10000);
  const got = answered === '__timeout__' ? [] : await papers(lib);
  check('importing nine files that are not usable PDFs leaves the page working', answered !== '__timeout__' && pageErrors.length === before, pageErrors[before] || `toast: ${settled}`);
  check('none of them became a paper with unreadable contents', got.every((p) => p.pages > 0), got.map((p) => `${p.fileName}:${p.pages}`).join(' | '));
  const names = answered === '__timeout__' ? [] : await folderNames(lib, name);
  check('no refused file was left in the papers folder', names.filter((n) => /\.pdf$/.test(n)).length === got.filter((p) => p.fileName).length, names.join(' | '));
}

// --- 5. the same paper saved twice at the same moment ------------------------------------------
await wipe(lib);
{
  const b64 = fs.readFileSync(path.join(fx, 'a.pdf')).toString('base64');
  const res = await lib.evaluate(async (data) => {
    const { ingestFile } = await import('../lib/ingest.js');
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    const file = () => new File([bytes], 'attention.pdf', { type: 'application/pdf' });
    return (await Promise.all([ingestFile(file()), ingestFile(file()), ingestFile(file())])).map((r) => r.status || r.error);
  }, b64);
  const now = await papers(lib);
  check('the same PDF saved three times at the same moment gives one paper', now.length === 1, `${now.length} papers (${res.join(', ')})`);
}

// --- 6. two tabs writing to one paper ------------------------------------------------------------
await wipe(lib);
{
  await lib.evaluate(async (p) => { await (await import('../lib/db.js')).putPaper(p); }, record({ id: 'shared', title: 'Edited from two tabs' }));
  const other = await openLibrary();
  const hammer = (page, who) => page.evaluate(async (tag) => {
    const db = await import('../lib/db.js');
    for (let i = 0; i < 60; i++) {
      await db.updatePaper('shared', (cur) => {
        cur.tags = [...(cur.tags || []), `${tag}${i}`];
        cur.highlights = [...(cur.highlights || []), { id: `${tag}-h${i}`, page: 1, rects: [[0, 0, 1, 1]], color: 'yellow', text: `${tag}${i}`, createdAt: Date.now() }];
        cur[`field_${tag}`] = i;
      });
    }
  }, who);
  await Promise.all([hammer(lib, 'a'), hammer(other, 'b')]);
  const p = (await papers(lib)).find((x) => x.id === 'shared');
  check('120 interleaved edits from two tabs all survive', p.tags.length === 120 && p.highlights.length === 120 && p.field_a === 59 && p.field_b === 59, `${p.tags.length} tags, ${p.highlights.length} highlights`);
  // One tab deletes while the other keeps editing: the delete must win and stay.
  await Promise.all([hammer(other, 'c'), lib.evaluate(async () => { const db = await import('../lib/db.js'); await new Promise((r) => setTimeout(r, 30)); await db.deletePaper('shared'); })]);
  check('a paper deleted in one tab is not brought back by edits still running in another', !(await papers(lib)).some((x) => x.id === 'shared'));
  await other.close();
}

// --- 7. a clock that was wrong ------------------------------------------------------------------
//
// A field last changed by a device whose clock ran ahead carries a time in the future.
// An edit made here afterwards has to win over it, or the edit silently reverts at the
// next sync.
await wipe(lib);
{
  const future = Date.now() + 400 * 86400e3;
  const out = await lib.evaluate(async (p, future_) => {
    const db = await import('../lib/db.js');
    const { mergePaper } = await import('../lib/merge.js');
    await db.putPaper(p, { touch: false, raw: true });
    const remote = structuredClone(p);
    const mine = await db.updatePaper(p.id, (cur) => {
      cur.notes = 'what I typed today';
      cur.highlights[0].color = 'green';
      cur.highlights = cur.highlights.filter((h) => h.id !== 'gone');
    });
    const merged = mergePaper(mine, remote).paper;
    return { notes: merged.notes, color: merged.highlights.find((h) => h.id === 'kept')?.color, back: merged.highlights.some((h) => h.id === 'gone'), stamp: mine.mt?.notes > future_ };
  }, record({ id: 'skew', title: 'Clock skew', notes: 'from the device with the wrong clock', mt: { notes: future }, highlights: [{ id: 'kept', text: 'k', page: 1, rects: [], color: 'yellow', createdAt: 1, updatedAt: future }, { id: 'gone', text: 'g', page: 1, rects: [], color: 'yellow', createdAt: future }] }), future);
  check('an edit made after a change stamped in the future survives the next merge', out.notes === 'what I typed today', `notes: ${out.notes}`);
  check('so does a highlight\'s new colour', out.color === 'green', out.color);
  check('and a highlight removed here does not come back', !out.back);

  const folder = await lib.evaluate(async (future_) => {
    const db = await import('../lib/db.js');
    const { mergeLibraries } = await import('../lib/merge.js');
    const theirs = { id: 'skew-f', name: 'Named by the device with the wrong clock', parentId: null, updatedAt: future_ };
    const mine = await db.putFolder({ ...theirs, name: 'Renamed here today' });
    await db.putPaper({ id: 'skew-p', title: 'In a folder', folderIds: ['skew-f2'], mt: { folderIds: future_ }, highlights: [] }, { touch: false, raw: true });
    await db.putFolder({ id: 'skew-f2', name: 'To be deleted', parentId: null });
    await db.deleteFolder('skew-f2');
    const p = await db.getPaper('skew-p');
    return { name: mergeLibraries({ folders: [mine] }, { folders: [theirs] }).folders[0].name, unfiled: p.folderIds.length === 0 && p.mt.folderIds > future_ };
  }, future);
  check('a folder renamed here after a rename stamped in the future keeps its new name', folder.name === 'Renamed here today', folder.name);
  check('a paper taken out of a deleted folder stays out of it', folder.unfiled);
}

// --- 8. names the file system refuses ------------------------------------------------------------
{
  const names = await lib.evaluate(async () => {
    const { fileNameFor } = await import('../lib/meta.js');
    const metas = {
      cjk: { authors: ['王 小明', '李 雷', '韩 梅梅'], year: 2024, title: '基于大规模预训练语言模型的多模态检索增强生成方法在开放域问答任务中的系统性实证研究与理论分析：以中文语料为例并兼论其在低资源场景下的迁移能力与鲁棒性评估框架的构建与验证以及未来方向' },
      emoji: { authors: ['A B'], year: 2024, title: '😀'.repeat(140) },
      cutPair: { authors: [], title: `${'a'.repeat(139)}😀 tail words here` },
      slashes: { authors: ['../../etc/passwd'], year: '../..', title: '..\\..\\x/../y:z*?"<>|\u0000\u001f' },
      dots: { authors: [], title: '...' },
      dotdot: { authors: [], title: '..' },
      trailing: { authors: [], title: 'Ends with dots and spaces. . . ' },
      bidi: { authors: ['A'], year: 2020, title: 'annual report ‮fdp.exe' },
      nulls: { authors: [null, undefined, 5], year: {}, title: ['a'] },
      long: { authors: ['X'.repeat(5000)], year: 2020, title: 'word '.repeat(5000) },
      newline: { authors: ['A\nB'], title: 'line one\r\nline two\tend x\u0085y' },
    };
    const out = {};
    for (const [k, m] of Object.entries(metas)) { try { out[k] = fileNameFor(m); } catch (e) { out[k] = `THREW ${e.message}`; } }
    return out;
  });
  const bytes = (s) => Buffer.byteLength(s, 'utf8');
  const usable = (n) => { try { fs.writeFileSync(path.join(tmp, n), 'x'); fs.rmSync(path.join(tmp, n)); return ''; } catch (e) { return e.code || e.message; } };
  const structural = Object.entries(names).filter(([k]) => !['nulls'].includes(k));
  check('a generated file name never holds a path separator, a control character or a leading dot', structural.every(([, n]) => !/[\\/\u0000-\u001f]/.test(n) && !n.startsWith('.') && /\.pdf$/.test(n)), JSON.stringify(names).slice(0, 300));
  check('a title of dots gives a usable name', !/^\.*\.pdf$/.test(names.dots) && !/^\.*\.pdf$/.test(names.dotdot), `${names.dots} / ${names.dotdot}`);
  // (APFS counts characters, not bytes: a 140-character Chinese name of about 300 bytes is accepted.)
  check('a long title in Chinese gives a file name this Mac accepts', !usable(names.cjk), `${bytes(names.cjk)} bytes: ${usable(names.cjk)}`);
  check('a title of emoji gives a file name this Mac accepts', !usable(names.emoji), `${bytes(names.emoji)} bytes: ${usable(names.emoji)}`);
  finding('F-08', 'shortening a name never cuts a character in half', !/[\ud800-\udbff](?![\udc00-\udfff])/.test(names.cutPair), JSON.stringify(names.cutPair.slice(130)));
  finding('F-12', 'a generated file name holds no character that reverses the reading direction', !/[‪-‮⁦-⁩]/.test(names.bidi), JSON.stringify(names.bidi));
  check('metadata of the wrong type does not stop a save', !/^THREW/.test(names.nulls), names.nulls);
}

// --- 9. the papers folder goes away ----------------------------------------------------------------
await wipe(lib);
{
  const { name } = await connectFolder(lib, {});
  const b64 = fs.readFileSync(path.join(fx, 'b.pdf')).toString('base64');
  const add = (fileName) => lib.evaluate(async (data, n) => {
    const { ingestFile } = await import('../lib/ingest.js');
    const r = await ingestFile(new File([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], n, { type: 'application/pdf' }));
    return { status: r.status || r.error, loc: r.paper?.fileLoc, id: r.paper?.id };
  }, b64, fileName);
  const first = await add('bert.pdf');
  check('baseline: a paper is saved into the folder', first.status === 'saved' && first.loc === 'folder', JSON.stringify(first));
  // The folder is deleted behind the app's back (moved to the trash, an unplugged disk).
  await lib.evaluate(async (d) => { await (await navigator.storage.getDirectory()).removeEntry(d, { recursive: true }); }, name);
  const edit = await lib.evaluate(async (id) => {
    const db = await import('../lib/db.js');
    try { await db.updatePaper(id, (cur) => { cur.notes = 'written while the folder was gone'; }); return ''; } catch (e) { return e.message; }
  }, first.id);
  await sleep(1200); // the mirror tries to write and fails
  check('edits still succeed while the folder is gone', !edit, edit);
  const read = await lib.evaluate(async (id) => {
    const db = await import('../lib/db.js');
    const files = await import('../lib/files.js');
    try { await files.readPdf(await db.getPaper(id)); return 'read'; } catch (e) { return e.name; }
  }, first.id);
  check('opening a paper whose folder is gone says the file is missing, not a crash', read === 'MissingFileError', read);
  const r = await renderAll(lib);
  check('the library still shows its papers', r.up && r.rows === 1, `${r.rows} rows`);
  const says = await lib.evaluate(() => `${document.getElementById('banner').innerText} | ${document.getElementById('storage').innerText}`);
  check('the library notices that the folder is gone (it starts without an error and says so) (F-06)', !r.errors.length && /missing|gone|not found|no longer|cannot be found|reconnect|choose/i.test(says), `${r.errors[0] || 'no error'} | shown: "${says.replace(/\s+/g, ' ').trim()}"`);
  // Choosing a new folder brings the library back to a consistent state.
  const again = await connectFolder(lib, {});
  await sleep(1000);
  const mirror = await lib.evaluate(async (d) => {
    try { return JSON.parse(await (await (await (await (await navigator.storage.getDirectory()).getDirectoryHandle(d)).getFileHandle('library.json')).getFile()).text()); } catch (e) { return { error: e.message }; }
  }, again.name);
  check('a newly chosen folder gets the whole library, including what was written meanwhile', !again.err && mirror.papers?.[0]?.notes === 'written while the folder was gone', again.err || JSON.stringify(mirror).slice(0, 200));
}

// --- 10. a very large library ------------------------------------------------------------------------
await wipe(lib);
{
  const many = Array.from({ length: 5000 }, (_, i) => record({ id: `big-${i}`, title: `Paper number ${i} about a subject`, authors: [`Author ${i % 97}`, 'Second Author'], year: 1990 + (i % 35), tags: [`t${i % 50}`], addedAt: i, updatedAt: i, highlights: i % 10 ? [] : Array.from({ length: 20 }, (_, h) => ({ id: `h-${i}-${h}`, page: 1, rects: [[0, 0, 1, 1]], color: 'yellow', text: 'highlighted text '.repeat(5), createdAt: h })) }));
  const t0 = Date.now();
  const { err } = await within(connectFolder(lib, { 'library.json': index(many) }), 170000, { err: 'no answer within 170 s' });
  const took = Date.now() - t0;
  const count = err ? 0 : (await papers(lib)).length;
  check('a library.json of 5000 papers is restored', !err && count === 5000, err || `${count} papers`);
  check('restoring 5000 papers takes under a minute', took < 60000, `${Math.round(took / 1000)} s`);
  const t1 = Date.now();
  const r = await renderAll(lib);
  check('and the library opens with them within 10 seconds', r.up && r.rows > 0 && !r.errors.length && Date.now() - t1 < 10000 + 30 * 60 + 1000, r.errors[0] || `${r.rows} rows in ${Date.now() - t1} ms`);
}

await browser.close().catch(() => {});
finish();
