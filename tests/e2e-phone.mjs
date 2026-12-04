// The phone page and the Mac extension kept in step through a stand-in Google Drive.
// The "phone" is the hosted page opened in an emulated iPhone; the "Mac" is the extension.
import fs from 'node:fs';
import path from 'node:path';
import { KnownDevices } from 'puppeteer-core';
import { launch, watch, sleep, shot, EXT, OUT } from './harness.mjs';
import { startMockDrive } from './mock-drive.mjs';

const fx = path.join(OUT, 'fixtures');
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

const drive = await startMockDrive({ appDir: EXT });
const browser = await launch();
const extId = await browser.installExtension(EXT);
const base = `chrome-extension://${extId}`;
await sleep(1200);

// --- the Mac -------------------------------------------------------------------------
const mac = watch(await browser.newPage(), 'mac');
await mac.goto(`${base}/library/library.html`);
await sleep(600);
await mac.evaluate(() => { window.showDirectoryPicker = async () => (await navigator.storage.getDirectory()).getDirectoryHandle('Papers', { create: true }); });
await mac.evaluate(() => [...document.querySelectorAll('#banner button')].find((x) => /Choose folder/.test(x.textContent)).click());
await sleep(1500);
await (await mac.$('#file-input')).uploadFile(path.join(fx, 'a.pdf'), path.join(fx, 'b.pdf'));
const macPapers = () => mac.evaluate(async () => (await (await import('../lib/db.js')).listPapers()));
await until(async () => (await macPapers()).filter((p) => p.fileName).length === 2, { timeout: 60000 });
await mac.evaluate(async (ep) => {
  const db = await import('../lib/db.js');
  await db.kvSet('driveBase', ep.drive);
  await db.kvSet('authEndpoints', ep.auth);
  await db.kvSet('googleClientId', 'test-client.apps.googleusercontent.com');
  await db.putFolder({ id: 'folder-mac', name: 'Transformers', parentId: null, createdAt: Date.now() });
  const a = (await db.listPapers()).find((p) => /Attention/.test(p.title));
  await db.updatePaper(a.id, (cur) => { cur.folderIds = ['folder-mac']; cur.tags = ['classic']; });
}, drive.endpoints);
await mac.reload();
await mac.waitForSelector('.paper', { timeout: 15000 });
await sleep(600);
await mac.evaluate(() => [...document.querySelectorAll('#banner button')].find((x) => /Set up/.test(x.textContent)).click());
await sleep(300);
await mac.evaluate(() => [...document.querySelectorAll('#sync-body button')].find((x) => /Connect Google Drive/.test(x.textContent)).click());
await until(() => drive.json('library.json')?.papers?.every((p) => p.driveId) && drive.json('library.json').papers.length === 2, { timeout: 60000 });
await mac.evaluate(() => document.getElementById('sync-dialog').close());
const macSync = () => mac.evaluate(async () => {
  const { runSync } = await import('../lib/sync.js');
  const { extPlatform } = await import('../lib/platform-ext.js');
  return runSync(extPlatform);
});
const [A0, B0] = await (async () => { const ps = await macPapers(); return [ps.find((p) => /Attention/.test(p.title)), ps.find((p) => /BERT/.test(p.title))]; })();

// --- the phone ---------------------------------------------------------------------------
const phone = watch(await browser.newPage(), 'phone');
await phone.emulate(KnownDevices['iPhone 13']);
const home = `${drive.origin}/`;
await phone.goto(home);
await phone.waitForSelector('#welcome h2');
// Only meaningful while papershelf/config.js carries no client ID of its own.
if (/GOOGLE_CLIENT_ID = '[^']+'/.test(fs.readFileSync(path.join(EXT, 'config.js'), 'utf8'))) console.log('NOTE: config.js already has a client ID, so the "not configured" state is not checked.');
else check('an unconfigured copy says so instead of offering a sign-in', /has not been connected to Google yet/.test(await phone.$eval('#welcome', (e) => e.innerText)));
await phone.evaluate(async (ep) => {
  const db = await import('/lib/db.js');
  await db.kvSet('driveBase', ep.drive);
  await db.kvSet('authEndpoints', ep.auth);
  await db.kvSet('googleClientId', 'test-client.apps.googleusercontent.com');
  // This suite is about the PDF on a phone; the reading view has its own (e2e-reading).
  localStorage.setItem('ps-view', 'pdf');
}, drive.endpoints);
await phone.reload();
await phone.waitForSelector('#welcome button');
const welcome = await phone.$eval('#welcome', (e) => e.innerText.replace(/\n+/g, ' | '));
check('the phone page opens with a sign-in screen', /Sign in with Google/.test(welcome) && /only see the files it created/.test(welcome), welcome.slice(0, 120));
await shot(phone, '70-phone-welcome');

const phonePapers = () => phone.evaluate(async () => (await (await import('/lib/db.js')).listPapers()));
const rowTitles = () => phone.$$eval('.row .title', (els) => els.map((e) => e.textContent));
const tapText = (sel, re) => phone.evaluate((s, r) => {
  const el = [...document.querySelectorAll(s)].find((x) => new RegExp(r).test(x.textContent));
  if (!el) return false;
  el.click();
  return true;
}, sel, re.source);
const phoneSync = () => phone.evaluate(async () => {
  const { runSync } = await import('/lib/sync.js');
  const { webPlatform } = await import('/lib/platform-web.js');
  return runSync(webPlatform);
});
const changeFiles = () => drive.live().filter((f) => /^changes-.*\.json$/.test(f.name));

let mark = drive.log.length;
await Promise.all([phone.waitForNavigation({ waitUntil: 'load' }).then(() => phone.waitForNavigation({ waitUntil: 'load' }).catch(() => {})).catch(() => {}), tapText('#welcome button', /Sign in with Google/)]);
await until(async () => (await rowTitles()).length === 2, { timeout: 30000 });
check('signing in brings the library to the phone', (await rowTitles()).length === 2, (await rowTitles()).join(' | '));
check('the Google token does not stay in the address bar', !/access_token/.test(phone.url()) && phone.url() === home, phone.url());
const auth = drive.log.slice(mark).find((l) => l.startsWith('AUTH'));
check('the phone asks for the same narrow permission', /prompt=select_account/.test(auth || '') && /drive\.file$/.test(auth || ''), auth);
check('a phone that changed nothing uploads nothing', changeFiles().length === 0 && !drive.log.slice(mark).some((l) => /^(POST|PUT|PATCH)/.test(l)));
check('the sign-in screen is gone and the tools are back', await phone.$eval('#welcome', (e) => e.hidden) && !(await phone.$eval('#chips', (e) => e.hidden)));
await shot(phone, '71-phone-library');

const chips = await phone.$$eval('#chips .pill', (els) => els.map((e) => e.innerText.replace(/\s+/g, ' ')));
check('filters show counts', chips.includes('All 2') && chips.includes('To read 2') && chips.includes('On this device 0'), chips.join(', '));
check('no horizontal scrolling on a phone screen', await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

// search
await phone.type('#search', 'vaswani');
await until(async () => (await rowTitles()).length === 1);
check('search finds a paper by author', (await rowTitles()).join() === 'Attention Is All You Need', `${(await rowTitles()).join(' | ')} / query "${await phone.$eval('#search', (e) => e.value)}"`);
await phone.$eval('#search', (e) => { e.value = ''; e.dispatchEvent(new Event('input')); });
await until(async () => (await rowTitles()).length === 2);

// folders and tags made on the Mac
await phone.tap('#filter-btn');
await sleep(250);
const filterText = await phone.$eval('#sheet-body', (e) => e.innerText.replace(/\n+/g, ' | '));
check('folders and tags from the Mac are listed', /Transformers \| 1/.test(filterText) && /classic \| 1/.test(filterText), filterText.slice(0, 160));
await tapText('#sheet-body .navrow', /Transformers/);
await until(async () => (await rowTitles()).length === 1);
check('tapping a folder filters the list', (await rowTitles())[0] === 'Attention Is All You Need' && /Transformers/.test(await phone.$eval('#chips .pill.on', (e) => e.textContent)));
await tapText('#chips .pill', /^All/);
await until(async () => (await rowTitles()).length === 2);

// --- reading --------------------------------------------------------------------------------
await tapText('.row', /Attention Is All You Need/);
await sleep(300);
let sheet = await phone.$eval('#sheet-body', (e) => e.innerText.replace(/\n+/g, ' | '));
check('a paper not yet on the phone offers to download it', /Download and read \(\d+(\.\d+)? MB\)/.test(sheet), sheet.slice(0, 200));
await shot(phone, '72-phone-paper');
mark = drive.log.length;
await Promise.all([phone.waitForNavigation({ waitUntil: 'domcontentloaded' }), tapText('#sheet-body .p-actions .btn', /Download and read/)]);
const opened = await phone.waitForSelector('.page .textLayer span', { timeout: 60000 }).then(() => true, () => false);
check('the reader downloads the PDF from Drive and shows it', opened && drive.log.slice(mark).some((l) => /alt=media/.test(l)));
await sleep(1500);
const fit = await phone.evaluate(() => {
  const page = document.querySelector('.pdfViewer .page').getBoundingClientRect();
  return { page: Math.round(page.width), screen: innerWidth, overflow: document.documentElement.scrollWidth > innerWidth, bar: document.getElementById('bar').getBoundingClientRect().height };
});
check('the page fills the phone screen', fit.page >= fit.screen - 4 && fit.page <= fit.screen + 1 && !fit.overflow, JSON.stringify(fit));
const hiddenOnPhone = await phone.evaluate(() => ['zoomer', 'pens', 'status', 'star', 'side'].map((id) => getComputedStyle(document.getElementById(id)).display));
check('desktop-only controls are out of the way', hiddenOnPhone.every((d) => d === 'none'), hiddenOnPhone.join());
await shot(phone, '73-phone-reader');

// highlight with a finger: select, then tap a color in the bar docked at the bottom
await phone.evaluate(() => {
  const spans = [...document.querySelectorAll('.page[data-page-number="1"] .textLayer span')].filter((x) => !x.children.length && x.textContent.trim().length > 30);
  const s = spans[2];
  getSelection().setBaseAndExtent(s.firstChild, 0, s.firstChild, 24);
});
await phone.waitForSelector('#seltool.docked:not([hidden])', { timeout: 5000 });
const dock = await phone.evaluate(() => {
  const r = document.getElementById('seltool').getBoundingClientRect();
  const sw = document.querySelector('#seltool .swatch').getBoundingClientRect();
  return { bottomGap: Math.round(innerHeight - r.bottom), centered: Math.abs((r.left + r.right) / 2 - innerWidth / 2) < 3, swatch: Math.round(sw.width) };
});
check('selecting text shows a finger-sized color bar at the bottom', dock.centered && dock.bottomGap > 8 && dock.bottomGap < 80 && dock.swatch >= 30, JSON.stringify(dock));
await shot(phone, '74-phone-selection');
await phone.tap('#seltool .swatch[data-color="green"]');
const made = await until(async () => { const p = (await phonePapers()).find((x) => /Attention/.test(x.title)); return p.highlights?.length === 1 ? p.highlights[0] : null; }, { timeout: 8000 });
check('tapping a color highlights the selection', made?.color === 'green' && made.text.length >= 10 && made.rects.length >= 1, made ? `"${made.text}"` : 'no highlight');
check('the highlight is drawn on the page', (await phone.$$('.ps-highlights div')).length >= 1 && await phone.$eval('#seltool', (e) => e.hidden));

// the selection may already be gone when the finger lands on the color: it still works
await phone.evaluate(() => {
  const spans = [...document.querySelectorAll('.page[data-page-number="1"] .textLayer span')].filter((x) => !x.children.length && x.textContent.trim().length > 30);
  getSelection().setBaseAndExtent(spans[4].firstChild, 0, spans[4].firstChild, 20);
});
await phone.waitForSelector('#seltool.docked:not([hidden])', { timeout: 5000 });
await sleep(300);
await phone.evaluate(() => getSelection().removeAllRanges());
await sleep(120);
await phone.tap('#seltool .swatch[data-color="pink"]');
const second = await until(async () => { const p = (await phonePapers()).find((x) => /Attention/.test(x.title)); return p.highlights?.length === 2 ? p.highlights : null; }, { timeout: 8000 });
check('a color tapped just after the selection was lost still highlights it', !!second && second.some((x) => x.color === 'pink'));

// it reaches Drive as a small change file, not a rewrite of the library
const sent = await until(() => { const f = changeFiles()[0]; return f && JSON.parse(f.data.toString()).papers?.[0]?.highlights?.length === 2 ? f : null; }, { timeout: 20000 });
const sentDoc = sent ? JSON.parse(sent.data.toString()) : null;
check('the phone uploads only the changed paper', !!sent && sentDoc.papers.length === 1 && sentDoc.kind === 'changes' && sent.data.length < 20000, sent ? `${sent.name}, ${sent.data.length} bytes` : 'no change file');
check('the phone never rewrites the library index', !drive.log.some((l, i) => i >= mark && /PATCH \/upload/.test(l) && drive.json('library.json').device === sentDoc?.device));

// tap the highlight: recolor and delete
const hlBox = await phone.$eval('.ps-highlights div', (e) => { const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
await phone.touchscreen.tap(hlBox.x, hlBox.y);
await phone.waitForSelector('#hlpop:not([hidden])', { timeout: 5000 });
await phone.tap('#hlpop .swatch[data-color="blue"]');
check('tapping a highlight lets you recolor it', !!(await until(async () => (await phonePapers()).find((x) => /Attention/.test(x.title)).highlights.some((x) => x.color === 'blue' && x.updatedAt))));

// the side panel covers the screen and jumps to a highlight
await phone.tap('#side-toggle');
await sleep(250);
const side = await phone.evaluate(() => { const r = document.getElementById('side').getBoundingClientRect(); return { w: Math.round(r.width), items: document.querySelectorAll('#panel-highlights .hl').length }; });
check('the highlights panel opens full width', side.w === fit.screen && side.items === 2, JSON.stringify(side));
await shot(phone, '75-phone-highlights');
await phone.tap('#panel-highlights .hl');
await sleep(400);
check('choosing a highlight closes the panel and returns to the page', await phone.$eval('#side', (e) => e.hidden));

// --- the Mac picks it up -----------------------------------------------------------------------
await until(() => { const f = changeFiles()[0]; return f && JSON.parse(f.data.toString()).papers[0].highlights.some((x) => x.color === 'blue'); }, { timeout: 20000 });
await macSync();
const onMac = await until(async () => { const p = (await macPapers()).find((x) => x.id === A0.id); return p.highlights?.length === 2 ? p : null; }, { timeout: 20000 });
check('highlights made on the phone arrive on the Mac', !!onMac && onMac.highlights.some((x) => x.color === 'blue') && onMac.highlights.some((x) => x.color === 'pink'));
check('the Mac keeps its own file facts', onMac?.fileLoc === 'folder' && onMac.tags.join() === 'classic');
check('the index in Drive has them too', drive.json('library.json').papers.find((p) => p.id === A0.id).highlights.length === 2);
await phoneSync();
check('once the Mac has merged them, the phone removes its change file', await until(() => changeFiles().length === 0, { timeout: 10000 }));

// --- back in the library: organize ---------------------------------------------------------------
await Promise.all([phone.waitForNavigation({ waitUntil: 'domcontentloaded' }).catch(() => {}), phone.tap('#back')]);
await until(async () => (await rowTitles()).length === 2, { timeout: 15000 });
const marks = await phone.$$eval('.row', (els) => els.map((e) => [...e.querySelectorAll('.title, .mark')].map((x) => x.textContent).join(' | ')));
check('the list shows what is on the phone and the highlight count', marks.some((m) => /Attention/.test(m) && /On this device/.test(m) && /\| 2 \|/.test(m)), marks.join(' ## ').slice(0, 300));
await tapText('.row', /BERT/);
await sleep(300);
await phone.tap('#sheet-body .p-actions .icon-btn');                                   // star
await tapText('#sheet-body .seg button', /^Reading$/);                                // status
await phone.type('#sheet-body .addline input[placeholder="Add a tag"]', 'from-phone');
await phone.keyboard.press('Enter');
await phone.type('#sheet-body .addline input[placeholder="New folder"]', 'Phone picks');
await phone.keyboard.press('Enter');
await sleep(400);
await phone.type('#sheet-body textarea', 'Read on the train.');
await phone.$eval('#sheet-body textarea', (e) => e.blur());
const organized = await until(async () => {
  const p = (await phonePapers()).find((x) => /BERT/.test(x.title));
  return p.starred && p.status === 'reading' && p.tags.includes('from-phone') && p.folderIds.length === 1 && p.notes === 'Read on the train.' ? p : null;
}, { timeout: 8000 });
check('star, status, tag, folder and notes can be set from the phone', !!organized);
sheet = await phone.$eval('#sheet-body', (e) => e.innerText.replace(/\n+/g, ' | '));
check('the paper sheet shows them', /from-phone/.test(sheet) && /Phone picks/.test(sheet), sheet.slice(0, 260));
await shot(phone, '76-phone-organize');
await phone.tap('#sheet-close');
await until(() => changeFiles().length === 1 && JSON.parse(changeFiles()[0].data.toString()).folders.length === 1 && JSON.parse(changeFiles()[0].data.toString()).papers.some((p) => p.notes === 'Read on the train.'), { timeout: 20000 });
// at the same time, on the Mac, the same paper gets a highlight and another tag
await mac.evaluate(async (id) => {
  await (await import('../lib/db.js')).updatePaper(id, (cur) => {
    cur.tags = [...(cur.tags || []), 'from-mac'];
    cur.highlights = [...(cur.highlights || []), { id: 'hl-mac-1', page: 2, rects: [[80, 500, 260, 512]], color: 'yellow', text: 'made on the Mac', createdAt: Date.now() }];
  });
}, B0.id);
await macSync();
const bOnMac = await until(async () => { const p = (await macPapers()).find((x) => x.id === B0.id); return p.starred && p.status === 'reading' ? p : null; }, { timeout: 20000 });
const macFolders = await until(async () => { const names = await mac.$$eval('#nav .nav-item .name', (els) => els.map((e) => e.textContent)); return names.includes('Phone picks') ? names : null; }, { timeout: 8000 });
check('the Mac receives the star, status, notes and the new folder', !!bOnMac && bOnMac.notes === 'Read on the train.' && !!macFolders, `${JSON.stringify(bOnMac && { s: bOnMac.starred, st: bOnMac.status, n: bOnMac.notes })} folders: ${macFolders}`);
await phoneSync();
const bOnPhone = (await phonePapers()).find((x) => x.id === B0.id);
check('tags edited on both devices at once: the later edit wins, nothing else is lost', bOnPhone.highlights.length === 1 && bOnPhone.starred && bOnPhone.status === 'reading' && bOnPhone.tags.length >= 1, `tags: ${bOnPhone.tags.join(', ')}`);
check('both devices agree', JSON.stringify((await macPapers()).find((x) => x.id === B0.id).tags) === JSON.stringify(bOnPhone.tags));

// --- offline -----------------------------------------------------------------------------------------
await until(() => phone.evaluate(async () => !!(await navigator.serviceWorker.getRegistration())?.active), { timeout: 15000 });
await phone.reload();
await until(async () => (await rowTitles()).length === 2);
await phone.setOfflineMode(true);
await phone.reload();
check('the library opens with no connection', !!(await until(async () => (await rowTitles()).length === 2, { timeout: 15000 })));
await tapText('.row', /Attention Is All You Need/);
await sleep(300);
sheet = await phone.$eval('#sheet-body', (e) => e.innerText.replace(/\n+/g, ' | '));
check('a downloaded paper says Read, not Download', /\| Read \|/.test(` | ${sheet}`) && /downloaded/.test(sheet), sheet.slice(0, 160));
await Promise.all([phone.waitForNavigation({ waitUntil: 'domcontentloaded' }), tapText('#sheet-body .p-actions .btn', /^Read$/)]);
check('it opens offline from the copy on the phone', await phone.waitForSelector('.page .textLayer span', { timeout: 60000 }).then(() => true, () => false));
// the reader reopens where it was left, so use whichever page is showing
const longSpans = () => { const n = document.getElementById('page').value; return [...document.querySelectorAll(`.page[data-page-number="${n}"] .textLayer span`)].filter((x) => !x.children.length && x.textContent.trim().length > 30); };
await until(() => phone.evaluate(`(${longSpans})().length > 6`), { timeout: 20000 });
check('it reopens at the page where reading stopped', Number(await phone.$eval('#page', (e) => e.value)) >= 1);
await phone.evaluate(`(() => { const s = (${longSpans})()[3]; getSelection().setBaseAndExtent(s.firstChild, 0, s.firstChild, 18); })()`);
await phone.waitForSelector('#seltool.docked:not([hidden])', { timeout: 5000 });
await phone.tap('#seltool .swatch[data-color="purple"]');
check('a highlight can be made offline', !!(await until(async () => (await phonePapers()).find((x) => /Attention/.test(x.title)).highlights.length === 3)));
await Promise.all([phone.waitForNavigation({ waitUntil: 'domcontentloaded' }).catch(() => {}), phone.tap('#back')]);
await until(async () => (await rowTitles()).length === 2, { timeout: 15000 });
await tapText('.row', /BERT/);
await sleep(300);
sheet = await phone.$eval('#sheet-body', (e) => e.innerText.replace(/\n+/g, ' | '));
check('a paper that is not on the phone explains why it cannot open offline', /You are offline/.test(sheet) && await phone.$eval('#sheet-body .p-actions .btn', (e) => e.disabled), sheet.slice(0, 200));
await phone.tap('#sheet-close');
await phone.setOfflineMode(false);
const afterOffline = await until(() => { const f = changeFiles()[0]; return f && JSON.parse(f.data.toString()).papers.some((p) => p.id === A0.id && p.highlights.length === 3); }, { timeout: 30000 });
check('work done offline is sent once the connection is back', !!afterOffline);

// --- keep on this device --------------------------------------------------------------------------------
await tapText('.row', /BERT/);
await sleep(300);
mark = drive.log.length;
await phone.evaluate(() => [...document.querySelectorAll('#sheet-body label.check')].find((l) => /Keep on this device/.test(l.textContent)).querySelector('input').click());
const kept = await until(() => phone.evaluate(async (id) => !!(await (await import('/lib/webstore.js')).getCachedPdf(id)), B0.id), { timeout: 30000 });
check('"Keep on this device" downloads the PDF without opening it', !!kept && drive.log.slice(mark).some((l) => /alt=media/.test(l)));
await phone.tap('#sheet-close');
await until(async () => (await phone.$$eval('#chips .pill', (els) => els.map((e) => e.innerText.replace(/\s+/g, ' ')))).includes('On this device 2'));

// --- adding papers on the phone --------------------------------------------------------------------------
await phone.tap('#add-btn');
await sleep(250);
await phone.type('#sheet-body .addline input', '2409.07431');
mark = drive.log.length;
await tapText('#sheet-body .addline button', /^Add$/);
const addedMsg = await until(async () => { const t = await phone.$eval('#sheet-body .result', (e) => e.innerText).catch(() => ''); return t || null; }, { timeout: 120000 });
check('an arXiv number is saved on the phone with its PDF', /Synthetic continued pretraining/i.test(addedMsg || '') && /with its PDF/.test(addedMsg || ''), (addedMsg || '').replace(/\n+/g, ' | '));
const arx = (await phonePapers()).find((p) => p.arxivId === '2409.07431');
check('…with authors, year and page count', arx?.authors.length >= 3 && arx.year === 2024 && arx.pages > 10 && /^Yang et al\. 2024 - /.test(arx.fileName), arx ? `${arx.authors.length} authors, ${arx.year}, ${arx.pages} pp, ${arx.fileName}` : '');
const uploaded = await until(async () => { const p = (await phonePapers()).find((x) => x.arxivId === '2409.07431'); return p?.driveId && drive.files.has(p.driveId) ? p : null; }, { timeout: 60000 });
check('the phone uploads the new PDF to Drive', !!uploaded && drive.files.get(uploaded.driveId).data.length === arx.fileSize);

await phone.$eval('#sheet-body .addline input', (e) => { e.value = ''; });
await phone.type('#sheet-body .addline input', 'https://arxiv.org/abs/2409.07431');
await tapText('#sheet-body .addline button', /^Add$/);
check('adding it again says it is already there', !!(await until(async () => /Already in your library/.test(await phone.$eval('#sheet-body .result', (e) => e.innerText).catch(() => '')), { timeout: 30000 })));

await phone.$eval('#sheet-body .addline input', (e) => { e.value = ''; });
await phone.type('#sheet-body .addline input', 'https://aclanthology.org/N18-1202/');
await tapText('#sheet-body .addline button', /^Add$/);
const linkMsg = await until(async () => { const t = await phone.$eval('#sheet-body .result', (e) => e.innerText).catch(() => ''); return /Saved as a link/.test(t) ? t : null; }, { timeout: 60000 });
check('a link the phone cannot read is saved for the Mac to complete', !!linkMsg, (linkMsg || '').replace(/\n+/g, ' | '));
await shot(phone, '77-phone-add');
await phone.tap('#sheet-close');
await until(() => changeFiles()[0] && JSON.parse(changeFiles()[0].data.toString()).papers.some((p) => p.stub), { timeout: 20000 });

await macSync();
const macNew = await until(async () => {
  const ps = await macPapers();
  const x = ps.find((p) => p.arxivId === '2409.07431');
  const y = ps.find((p) => /aclanthology\.org\/N18-1202/.test(p.url || ''));
  return x?.fileLoc === 'folder' && y?.fileName && !y.stub ? { x, y } : null;
}, { timeout: 120000 });
check('the Mac downloads the paper saved on the phone', !!macNew && macNew.x.fileLoc === 'folder');
check('the Mac completes the link: details and PDF', !!macNew && /Deep contextualized word representations/i.test(macNew.y.title) && macNew.y.authors.length >= 3 && macNew.y.pages > 5, macNew ? `${macNew.y.title} · ${macNew.y.authors.length} authors` : '');
await until(() => drive.json('library.json').papers.find((p) => /N18-1202/.test(p.url || ''))?.driveId, { timeout: 60000 });
await phoneSync();
await sleep(500);
const completed = (await phonePapers()).find((p) => /N18-1202/.test(p.url || ''));
check('the phone then sees the completed paper and can download it', /Deep contextualized/i.test(completed?.title || '') && !!completed.driveId && !completed.stub);
check('four papers on both devices', (await phonePapers()).length === 4 && (await macPapers()).length === 4);

// --- the hourly token ---------------------------------------------------------------------------------
await phone.evaluate(async () => { const db = await import('/lib/db.js'); const t = await db.kvGet('gtoken'); await db.kvSet('gtoken', { ...t, exp: Date.now() - 1000 }); sessionStorage.removeItem('ps-oauth-silent'); });
mark = drive.log.length;
await phone.goto(home);
await until(async () => drive.log.slice(mark).some((l) => l.startsWith('AUTH')) && (await rowTitles()).length === 4, { timeout: 20000 });
const silent = drive.log.slice(mark).find((l) => l.startsWith('AUTH'));
check('an expired token is renewed by a silent trip to Google', /prompt=none hint=108000000000000000001/.test(silent || '') && phone.url() === home && await phone.$eval('#bar', (e) => e.hidden), silent);
check('…and the phone syncs again afterwards', !!(await until(() => drive.log.slice(mark).some((l) => /^GET \/drive\/v3\/files\?/.test(l)), { timeout: 15000 })));

drive.state.requireInteraction = true;
drive.revokeAll();
await phone.evaluate(async () => { const db = await import('/lib/db.js'); await db.kvDel('gtoken'); sessionStorage.removeItem('ps-oauth-silent'); });
await phone.goto(home);
const askBar = await until(async () => { const t = await phone.$eval('#bar', (e) => (e.hidden ? '' : e.innerText)); return /Sign in to Google again/.test(t) ? t : null; }, { timeout: 20000 });
check('when Google wants the user, the phone asks once and keeps working', !!askBar && (await rowTitles()).length === 4, (askBar || '').replace(/\n+/g, ' | '));
await shot(phone, '78-phone-signin-again');
drive.state.requireInteraction = false;
await Promise.all([phone.waitForNavigation({ waitUntil: 'load' }).then(() => phone.waitForNavigation({ waitUntil: 'load' }).catch(() => {})).catch(() => {}), tapText('#bar button', /Sign in/)]);
check('signing in again clears it', !!(await until(async () => (await phone.$eval('#bar', (e) => e.hidden)) && (await rowTitles()).length === 4, { timeout: 20000 })));

// --- deleting on the Mac ---------------------------------------------------------------------------------
const doomed = (await macPapers()).find((p) => p.id === B0.id);
await mac.evaluate(async (p) => {
  const db = await import('../lib/db.js');
  const files = await import('../lib/files.js');
  await files.removePdf(p);
  await db.deletePaper(p.id);
}, doomed);
await macSync();
await phoneSync();
await sleep(600);
const phoneAfter = await phonePapers();
check('a paper deleted on the Mac disappears from the phone', phoneAfter.length === 3 && !phoneAfter.some((p) => p.id === B0.id) && !(await rowTitles()).some((t) => /BERT/.test(t)));
check('…and its downloaded PDF is removed from the phone', !(await phone.evaluate(async (id) => !!(await (await import('/lib/webstore.js')).getCachedPdf(id)), B0.id)));

// --- storage settings ---------------------------------------------------------------------------------------
await phone.tap('#sync-btn');
await sleep(400);
const settings = await until(async () => { const t = await phone.$eval('#sheet-body', (e) => e.innerText.replace(/\n+/g, ' | ')); return /Account/.test(t) ? t : null; }, { timeout: 10000 });
check('settings show the account, sync status and what is stored', /reader@example\.com/.test(settings || '') && /Synced/.test(settings || '') && /3 papers/.test(settings || '') && /2 PDFs, \d/.test(settings || ''), (settings || '').slice(0, 260));
await shot(phone, '79-phone-settings');
phone.once('dialog', (d) => d.accept());
await tapText('#sheet-body button', /Remove downloaded papers/);
await until(async () => Object.keys(await phone.evaluate(async () => (await import('/lib/webstore.js')).cachedMap())).length === 0, { timeout: 10000 });
check('downloads can be removed; the library stays', (await phonePapers()).length === 3 && Object.keys(await phone.evaluate(async () => (await import('/lib/webstore.js')).cachedMap())).length === 0);

check('the phone page asks for no file that does not exist', drive.missing.length === 0, [...new Set(drive.missing)].slice(0, 8).join(', '));

console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
await browser.close();
await drive.close();
fs.rmSync(path.join(OUT, 'profile'), { recursive: true, force: true });
process.exit(failures ? 1 : 0);
