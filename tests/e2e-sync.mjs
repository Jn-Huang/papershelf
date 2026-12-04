// Sync between the Mac (the extension) and Google Drive, against a stand-in Drive.
// A "phone" is played by files written into the stand-in the way a phone would.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { launch, watch, sleep, shot, EXT, OUT } from './harness.mjs';
import { startMockDrive } from './mock-drive.mjs';

const fx = path.join(OUT, 'fixtures');
const bytesA = fs.readFileSync(path.join(fx, 'a.pdf'));
const bytesB = fs.readFileSync(path.join(fx, 'b.pdf'));
const md5 = (b) => crypto.createHash('md5').update(b).digest('hex');

let failures = 0;
function check(name, cond, detail = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
  if (!cond) failures++;
}
async function until(fn, { timeout = 30000, every = 250 } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    let v = null;
    try { v = await fn(); } catch {}
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(every);
  }
}

const drive = await startMockDrive();
const browser = await launch();
const extId = await browser.installExtension(EXT);
const base = `chrome-extension://${extId}`;
await sleep(1200);
const lib = watch(await browser.newPage(), 'library');
await lib.goto(`${base}/library/library.html`);
await sleep(600);
await lib.evaluate(() => { window.showDirectoryPicker = async () => (await navigator.storage.getDirectory()).getDirectoryHandle('Papers', { create: true }); });
await lib.evaluate(() => [...document.querySelectorAll('#banner button')].find((x) => /Choose folder/.test(x.textContent)).click());
await sleep(1500);

const bannerText = () => lib.$eval('#banner', (e) => e.innerText.replace(/\n+/g, ' | '));
const syncLine = () => lib.$eval('#sync', (e) => e.innerText.trim());
const papers = () => lib.evaluate(async () => (await (await import('../lib/db.js')).listPapers()));
const folderNames = () => lib.evaluate(async () => {
  const names = [];
  for await (const [n] of (await (await navigator.storage.getDirectory()).getDirectoryHandle('Papers')).entries()) names.push(n);
  return names.sort();
});
const index = () => drive.json('library.json');
const pdfsInDrive = () => drive.live().filter((f) => /\.pdf$/i.test(f.name));
const clickIn = (sel, re) => lib.evaluate((s, r) => [...document.querySelectorAll(`${s} button`)].find((x) => new RegExp(r).test(x.textContent)).click(), sel, re.source);

// two papers in the library before sync is ever set up
await (await lib.$('#file-input')).uploadFile(path.join(fx, 'a.pdf'), path.join(fx, 'b.pdf'));
await until(async () => (await papers()).filter((p) => p.fileName).length === 2, { timeout: 60000 });
// Only meaningful while papershelf/config.js carries no client ID of its own.
const preset = /GOOGLE_CLIENT_ID = '[^']+'/.test(fs.readFileSync(path.join(EXT, 'config.js'), 'utf8'));
if (preset) console.log('NOTE: config.js already has a client ID, so the "not configured" state is not checked.');
else check('nothing about sync is shown before it is configured', (await syncLine()) === '' && !/phone/i.test(await bannerText()));

// --- setting up -------------------------------------------------------------------------
await lib.evaluate(async (ep) => {
  const db = await import('../lib/db.js');
  await db.kvSet('driveBase', ep.drive);
  await db.kvSet('authEndpoints', ep.auth);
  await db.kvSet('googleClientId', 'test-client.apps.googleusercontent.com');
}, drive.endpoints);
await lib.reload();
await lib.waitForSelector('.paper', { timeout: 15000 });
await sleep(800);
check('once configured, the library offers to set up phone sync', /Read your papers on your phone/.test(await bannerText()), await bannerText());
check('nothing is sent to Drive before the user connects', drive.log.length === 0, `${drive.log.length} requests`);

await clickIn('#banner', /Set up/);
await sleep(300);
const dialogText = () => lib.$eval('#sync-body', (e) => e.innerText.replace(/\n+/g, ' | '));
check('the dialog says what will be uploaded and what the app can see', /2 PDFs/.test(await dialogText()) && /only see the files it puts there/.test(await dialogText()), (await dialogText()).slice(0, 160));
await shot(lib, '60-sync-setup');
await clickIn('#sync-body', /Connect Google Drive/);

const firstSync = await until(async () => pdfsInDrive().length === 2 && index()?.papers?.length === 2 && index().papers.every((p) => p.driveId), { timeout: 60000 });
check('connecting signs in and uploads the library', !!firstSync, `${pdfsInDrive().length} PDFs, index ${index()?.papers?.length}`);
const authCall = drive.log.find((l) => l.startsWith('AUTH'));
check('sign-in asks only for the per-file Drive permission', /scope=openid https:\/\/www\.googleapis\.com\/auth\/drive\.file$/.test(authCall || ''), authCall);
check('the PDFs in Drive are byte-identical to the originals', pdfsInDrive().map((f) => f.md5Checksum).sort().join() === [md5(bytesA), md5(bytesB)].sort().join());
check('a folder named Papershelf holds everything', drive.folder()?.name === 'Papershelf' && drive.live().filter((f) => f !== drive.folder()).every((f) => f.parents[0] === drive.folder().id));
let idx = index();
check('the index in Drive leaves out facts about this Mac', idx.papers.every((p) => !('fileLoc' in p) && !('indexed' in p)) && idx.app === 'papershelf');
check('papers remember their Drive file', (await papers()).every((p) => drive.files.has(p.driveId)));
await until(async () => /Synced/.test(await syncLine()));
check('the sidebar shows the sync status', /Synced just now/.test(await syncLine()), await syncLine());
// The status line follows the sync state at once; the PDF count follows the paper records,
// which the library reloads after a short debounce, so the two can differ for a moment.
const connected = await until(async () => { const t = await dialogText(); return /2 of 2 PDFs/.test(t) && /Account/.test(t) ? t : null; }, { timeout: 10000 });
check('the dialog shows account and progress', /reader@example\.com/.test(connected || ''), (await dialogText()).slice(0, 200));
await shot(lib, '61-sync-connected');
await clickIn('#sync-body', /Close/);

// --- a quiet sync costs nothing -----------------------------------------------------------
let mark = drive.log.length;
await lib.evaluate(async () => {
  const { runSync } = await import('../lib/sync.js');
  const { extPlatform } = await import('../lib/platform-ext.js');
  return runSync(extPlatform);
});
const quiet = drive.log.slice(mark);
check('a sync with nothing new uploads and downloads nothing', quiet.length > 0 && quiet.every((l) => /^GET \/drive\/v3\/files\?/.test(l)), quiet.join(' ; ').slice(0, 200));

// --- changes arriving from a phone --------------------------------------------------------
const all = await papers();
const A = all.find((p) => /Attention/i.test(p.title));
const B = all.find((p) => p.id !== A.id);
const now = Date.now();
const phonePdf = drive.add('Phone and Reader 2024 - Saved On The Phone.pdf', bytesB, 'application/pdf');
const strip = (p) => { const o = { ...p }; delete o.fileLoc; delete o.indexed; delete o.indexError; return o; };
drive.add('changes-phone000001.json', {
  app: 'papershelf', version: 1, kind: 'changes', device: 'phone000001',
  papers: [
    { ...strip(A), status: 'reading', mt: { ...(A.mt || {}), status: now }, updatedAt: now,
      highlights: [{ id: 'hl-phone-1', page: 1, rects: [[100, 600, 300, 612]], color: 'green', text: 'made on the phone', createdAt: now }] },
    { id: 'phone-paper-1', title: 'Saved On The Phone', authors: ['Pat Phone', 'Rae Reader'], year: 2024, venue: 'arXiv', abstract: '', doi: '', arxivId: '',
      url: '', pdfUrl: '', fileName: phonePdf.name, fileSize: bytesB.length, pages: 16, driveId: phonePdf.id, addedAt: now, updatedAt: now,
      folderIds: [], tags: ['from-phone'], status: 'unread', starred: true, highlights: [] },
  ],
  folders: [{ id: 'folder-phone', name: 'Made on phone', parentId: null, updatedAt: now }],
  deleted: {}, deletedFolders: {},
});
// meanwhile, on the Mac, the same paper gets a tag: both edits must survive
await lib.evaluate(async (id) => { await (await import('../lib/db.js')).updatePaper(id, (cur) => { cur.tags = ['tagged-on-mac']; }); }, A.id);
const merged = await until(async () => {
  const ps = await papers();
  const a = ps.find((p) => p.id === A.id);
  const n = ps.find((p) => p.id === 'phone-paper-1');
  return a?.highlights?.length === 1 && n?.fileLoc === 'folder' ? { a, n } : null;
}, { timeout: 40000 });
check('a highlight made on the phone arrives on the Mac', merged?.a.highlights[0].text === 'made on the phone');
check('edits to the same paper on both devices are combined', merged?.a.status === 'reading' && merged?.a.tags.join() === 'tagged-on-mac', `${merged?.a.status} / ${merged?.a.tags}`);
check('a paper saved on the phone arrives with its PDF', (await folderNames()).includes(phonePdf.name) && merged?.n.fileSize === bytesB.length);
const stored = await lib.evaluate(async () => {
  const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('Papers');
  const f = await (await dir.getFileHandle('Phone and Reader 2024 - Saved On The Phone.pdf')).getFile();
  const hash = await crypto.subtle.digest('SHA-256', await f.arrayBuffer());
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
});
check('the PDF fetched from Drive is intact', stored === crypto.createHash('sha256').update(bytesB).digest('hex'));
check('the folder made on the phone appears in the sidebar', await until(async () => (await lib.$$eval('#nav .nav-item .name', (els) => els.map((e) => e.textContent))).includes('Made on phone')));
check('the list shows the new paper', await until(async () => (await lib.$$eval('.paper .title', (els) => els.map((e) => e.textContent))).includes('Saved On The Phone')));
await until(() => { const i = index(); return i?.papers?.length === 3 && i.papers.find((p) => p.id === A.id)?.tags?.[0] === 'tagged-on-mac'; }, { timeout: 30000 });
idx = index();
check('the index in Drive now holds the combined library', idx.papers.length === 3 && idx.papers.find((p) => p.id === A.id).highlights.length === 1 && idx.papers.find((p) => p.id === A.id).tags[0] === 'tagged-on-mac' && idx.folders.some((f) => f.id === 'folder-phone'));
check('the new PDF is not uploaded a second time', pdfsInDrive().length === 3, `${pdfsInDrive().length} PDFs`);
// full text of the fetched PDF gets indexed like any other paper
await lib.reload();
await lib.waitForSelector('.paper', { timeout: 15000 });
check('the fetched PDF is indexed for search', !!(await until(async () => (await papers()).find((p) => p.id === 'phone-paper-1')?.indexed, { timeout: 60000 })));

// --- changes made on the Mac reach Drive on their own ---------------------------------------
await lib.evaluate(async (id) => { await (await import('../lib/db.js')).updatePaper(id, (cur) => { cur.starred = true; cur.notes = 'note from the Mac'; }); }, B.id);
const pushed = await until(() => { const p = index()?.papers?.find((x) => x.id === B.id); return p?.starred && p.notes === 'note from the Mac' ? p : null; }, { timeout: 30000 });
check('an edit on the Mac is sent to Drive without asking', !!pushed && pushed.mt?.starred > 0);

// --- a link saved on the phone is completed by the Mac --------------------------------------
drive.add('changes-phone000001.json', {
  app: 'papershelf', version: 1, kind: 'changes', device: 'phone000001',
  papers: [{ id: 'stub-1', title: 'arxiv.org/abs/2206.10139', authors: [], year: null, venue: '', abstract: '', doi: '', arxivId: '', url: 'https://arxiv.org/abs/2206.10139', pdfUrl: '',
    fileName: null, fileSize: 0, pages: 0, addedAt: now + 1, updatedAt: now + 1, folderIds: [], tags: [], status: 'unread', starred: false, highlights: [],
    stub: { url: 'https://arxiv.org/abs/2206.10139', at: now + 1 } }],
  folders: [], deleted: {}, deletedFolders: {},
});
// arXiv turns requests away when it is busy; the Mac tries again on later syncs, and so does this test.
let done = null;
for (let attempt = 0; attempt < 3 && !done; attempt++) {
  await lib.evaluate(async () => {
    const { runSync } = await import('../lib/sync.js');
    const { extPlatform } = await import('../lib/platform-ext.js');
    return runSync(extPlatform);
  });
  done = await until(async () => { const p = (await papers()).find((x) => x.id === 'stub-1'); return p?.fileName && !p.stub ? p : null; }, { timeout: 20000 });
}
check('a link saved on the phone gets its details and PDF from the Mac', !!done && /Synthetic Tasks/i.test(done.title) && done.authors.length >= 2 && done.pages > 5, done ? `${done.title} · ${done.authors.length} authors · ${done.pages} pp` : 'not completed');
const stubInDrive = await until(() => { const p = index()?.papers?.find((x) => x.id === 'stub-1'); return p?.driveId && drive.files.has(p.driveId) ? p : null; }, { timeout: 60000 });
check('…and the PDF is uploaded so the phone can read it', !!stubInDrive);

// --- deleting -------------------------------------------------------------------------------
const victim = (await papers()).find((p) => p.id === 'phone-paper-1');
await lib.evaluate(async (p) => {
  const db = await import('../lib/db.js');
  const files = await import('../lib/files.js');
  await files.removePdf(p);
  await db.deletePaper(p.id);
}, victim);
const gone = await until(() => { const i = index(); return i && !i.papers.some((p) => p.id === victim.id) && i.deleted?.[victim.id] ? i : null; }, { timeout: 30000 });
check('deleting a paper removes it from the index in Drive and leaves a marker', !!gone);
check('its PDF in Drive goes to the trash', await until(() => drive.files.get(victim.driveId)?.trashed === true, { timeout: 15000 }));
// a stale phone still listing the paper must not resurrect it
drive.add('changes-phone000001.json', { app: 'papershelf', version: 1, kind: 'changes', device: 'phone000001', papers: [{ ...strip(victim), starred: false, mt: { starred: Date.now() + 1000 } }], folders: [], deleted: {}, deletedFolders: {} });
await lib.evaluate(async () => {
  const { runSync } = await import('../lib/sync.js');
  const { extPlatform } = await import('../lib/platform-ext.js');
  return runSync(extPlatform);
});
check('a deleted paper is not brought back by a phone that still has it', !(await papers()).some((p) => p.id === victim.id) && !index().papers.some((p) => p.id === victim.id));

// --- the hourly token ---------------------------------------------------------------------
mark = drive.log.length;
await lib.evaluate(async () => { const db = await import('../lib/db.js'); const t = await db.kvGet('gtoken'); await db.kvSet('gtoken', { ...t, exp: Date.now() - 1000 }); });
const renewed = await lib.evaluate(async () => {
  const { runSync } = await import('../lib/sync.js');
  const { extPlatform } = await import('../lib/platform-ext.js');
  return runSync(extPlatform);
});
const silent = drive.log.slice(mark).find((l) => l.startsWith('AUTH'));
check('an expired token is renewed without showing anything', renewed.ok === true && /prompt=none hint=108000000000000000001/.test(silent || ''), `${JSON.stringify(renewed)} ${silent}`);

drive.revokeAll();
drive.state.requireInteraction = true;
const refused = await lib.evaluate(async () => {
  const { runSync } = await import('../lib/sync.js');
  const { extPlatform } = await import('../lib/platform-ext.js');
  return runSync(extPlatform);
});
await sleep(500);
check('when Google wants the user back, the library says so', refused.signin === true && /Sign in to Google again/.test(await bannerText()) && /Sign in to Google again/.test(await syncLine()), `${JSON.stringify(refused)} | ${await bannerText()}`);
await shot(lib, '62-sync-signin');
await lib.evaluate(async (id) => { await (await import('../lib/db.js')).updatePaper(id, (cur) => { cur.status = 'done'; }); }, B.id);
drive.state.requireInteraction = false;
await clickIn('#banner', /^Sign in$/);
const resumed = await until(() => index()?.papers?.find((p) => p.id === B.id)?.status === 'done', { timeout: 40000 });
check('after signing in again, changes made meanwhile are sent', !!resumed);

// --- a full Drive -------------------------------------------------------------------------
drive.state.full = true;
await (await lib.$('#file-input')).uploadFile(path.join(fx, 'a.pdf')); // a duplicate: nothing new to upload
await sleep(1500);
const full = await lib.evaluate(async () => {
  const db = await import('../lib/db.js');
  const { runSync } = await import('../lib/sync.js');
  const { extPlatform } = await import('../lib/platform-ext.js');
  await db.updatePaper((await db.listPapers()).find((p) => p.fileName && p.driveId).id, (cur) => { cur.driveId = 'no-longer-in-drive'; });
  return runSync(extPlatform);
});
check('a full Drive is reported in plain words', full.ok === false && /Drive is full/.test(full.error || ''), JSON.stringify(full));
drive.state.full = false;
const healed = await lib.evaluate(async () => {
  const { runSync } = await import('../lib/sync.js');
  const { extPlatform } = await import('../lib/platform-ext.js');
  return runSync(extPlatform);
});
check('a PDF missing from Drive is uploaded again', healed.ok && healed.uploaded === 1 && (await papers()).filter((p) => p.fileName).every((p) => drive.files.has(p.driveId) && !drive.files.get(p.driveId).trashed), JSON.stringify(healed));

// --- disconnecting ------------------------------------------------------------------------
await lib.click('#sync');
await sleep(300);
lib.once('dialog', (d) => d.accept());
await clickIn('#sync-body', /Disconnect/);
await sleep(800);
mark = drive.log.length;
await lib.evaluate(async (id) => { await (await import('../lib/db.js')).updatePaper(id, (cur) => { cur.notes = 'after disconnect'; }); }, B.id);
await sleep(6000);
check('after disconnecting nothing more is sent, and the papers stay', drive.log.length === mark && (await papers()).length >= 3 && /Sync with your phone/.test(await syncLine()), `${drive.log.length - mark} requests, "${await syncLine()}"`);

// --- "Finish update": the extension restarts itself and brings the library back ------------------
await lib.evaluate(async () => {
  await (await import('../lib/db.js')).kvSet('reopenLibrary', Date.now());
  chrome.runtime.reload();
}).catch(() => {});
const oldTarget = lib.target();
const reopened = await until(async () => {
  const t = browser.targets().find((x) => x.type() === 'page' && x !== oldTarget && x.url().startsWith(`${base}/library/library.html`));
  return t ? t.page() : null;
}, { timeout: 20000 });
check('after the extension restarts for an update, the library opens again by itself', !!reopened, browser.targets().map((t) => `${t.type()}:${t.url().slice(0, 50)}`).join(' ; '));
// Nothing more can be checked here: an extension loaded by the test harness does not
// stay loaded after it restarts itself, unlike one loaded from chrome://extensions.

console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
await browser.close().catch(() => {});
await drive.close();
fs.rmSync(path.join(OUT, 'profile'), { recursive: true, force: true });
process.exit(failures ? 1 : 0);
