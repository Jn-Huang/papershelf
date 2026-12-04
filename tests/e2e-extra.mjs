// Stage 3: the real toolbar click, PDF tabs, file import, attach, folder and bulk
// operations, cross-page and two-column highlights, keyboard shortcuts.
import path from 'node:path';
import { launch, watch, sleep, shot, EXT, OUT } from './harness.mjs';

const browser = await launch();
const extId = await browser.installExtension(EXT);
const ext = (await browser.extensions()).get(extId);
const base = `chrome-extension://${extId}`;
await sleep(1200);

let failures = 0;
function check(name, cond, detail = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
  if (!cond) failures++;
}
const dbEval = (page, fn, ...args) => page.evaluate(fn, ...args);
const papers = (page) => page.evaluate(async () => (await import('../lib/db.js')).listPapers());

/** Clicks the extension's toolbar button on `page` and returns the popup's text once it settles. */
async function clickAction(page) {
  await page.bringToFront();
  const popupTarget = browser.waitForTarget((t) => t.url().includes('/popup/popup.html'), { timeout: 15000 });
  await page.triggerExtensionAction(ext);
  const target = await popupTarget;
  const popup = await target.asPage();
  watch(popup, 'popup');
  await popup.waitForFunction(() => !document.querySelector('#state .spinner'), { timeout: 60000 });
  const text = await popup.$eval('body', (b) => b.innerText);
  return { popup, text: text.replace(/\n+/g, ' | ') };
}

// --- one-click save through the real toolbar button -----------------------------------------
const arxiv = await browser.newPage();
await arxiv.goto('https://arxiv.org/abs/1706.03762', { waitUntil: 'domcontentloaded' });
let r = await clickAction(arxiv);
check('toolbar click saves an arXiv page', /Saved to your library/.test(r.text) && /Attention Is All You Need/.test(r.text), r.text.slice(0, 200));
check('popup says where the file is while no folder is set', /Kept inside Chrome for now/.test(r.text));
await shot(r.popup, '30-popup-saved');
await r.popup.close().catch(() => {});

r = await clickAction(arxiv);
check('second click reports it is already saved', /Already in your library/.test(r.text), r.text.slice(0, 120));
const readerOpened = browser.waitForTarget((t) => t.url().includes('/reader/reader.html'), { timeout: 15000 });
await r.popup.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.textContent === 'Read now').click());
const readerTarget = await readerOpened;
check('"Read now" opens the reader', !!readerTarget);
const firstReader = await readerTarget.asPage();
await firstReader.close();

const plain = await browser.newPage();
await plain.goto('https://example.com/', { waitUntil: 'domcontentloaded' });
r = await clickAction(plain);
check('non-paper page gives a clear message', /Not saved/.test(r.text) && /No paper found/.test(r.text), r.text.slice(0, 160));
await shot(r.popup, '31-popup-not-saved');
await r.popup.close().catch(() => {});
await plain.close();

// PDF open in Chrome's own viewer, on a site with no metadata: title comes from the PDF itself
const pdfTab = await browser.newPage();
await pdfTab.goto('https://www.cs.toronto.edu/~hinton/absps/JMLRdropout.pdf', { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
await sleep(1500);
r = await clickAction(pdfTab);
check('PDF tab on an unknown site is saved with a title read from the PDF', /Saved to your library/.test(r.text) && /Dropout/i.test(r.text), r.text.slice(0, 220));
await r.popup.close().catch(() => {});
await pdfTab.close();

// PDF tab on a known site: metadata from its landing page
const aclPdf = await browser.newPage();
await aclPdf.goto('https://aclanthology.org/P18-1238.pdf', { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
await sleep(1500);
r = await clickAction(aclPdf);
check('ACL PDF tab gets full metadata', /Saved to your library/.test(r.text) && /Conceptual Captions/.test(r.text) && /Piyush Sharma/.test(r.text), r.text.slice(0, 220));
await r.popup.close().catch(() => {});
await aclPdf.close();
await arxiv.close();

// --- library ------------------------------------------------------------------------------------
const lib = watch(await browser.newPage(), 'library');
await lib.goto(`${base}/library/library.html`);
await sleep(800);
check('library shows the 3 saved papers', (await lib.$$('.paper')).length === 3);

// import a PDF file: the arXiv stamp inside it identifies the paper
await (await lib.$('#file-input')).uploadFile(path.join(OUT, 'fixtures/b.pdf'));
await lib.waitForFunction(() => document.querySelectorAll('.paper').length === 4, { timeout: 60000 });
let all = await papers(lib);
const bert = all.find((p) => /^BERT/.test(p.title));
check('imported PDF file is identified from its contents', !!bert && bert.authors[0] === 'Jacob Devlin' && bert.arxivId === '1810.04805' && bert.year === 2018, JSON.stringify(all.map((p) => p.title.slice(0, 30))));
await (await lib.$('#file-input')).uploadFile(path.join(OUT, 'fixtures/b.pdf'));
await sleep(4000);
check('importing the same PDF again does not duplicate', (await papers(lib)).length === 4);

// metadata-only paper + Attach PDF
await dbEval(lib, async () => {
  const db = await import('../lib/db.js');
  await db.putPaper({ id: db.newId(), title: 'Zzz metadata only paper for the attach test', authors: ['Test Author'], year: 2024, venue: '', abstract: '', doi: '', arxivId: '', url: '', pdfUrl: '', fileName: null, fileLoc: null, fileSize: 0, pages: 0, addedAt: 1, folderIds: [], tags: [], status: 'unread', starred: false, highlights: [], indexed: false });
});
await sleep(500);
check('paper without a PDF is marked', (await lib.$$eval('.paper .chip.warn', (els) => els.map((e) => e.textContent))).includes('No PDF'));
await lib.evaluate(() => [...document.querySelectorAll('.paper')].find((x) => x.textContent.includes('Zzz metadata')).click());
await sleep(300);
check('Read is disabled without a PDF', await lib.$eval('#details .d-head .btn.primary', (b) => b.disabled));
{
  const [chooser] = await Promise.all([
    lib.waitForFileChooser(),
    lib.evaluate(() => [...document.querySelectorAll('#details button')].find((b) => b.textContent.includes('Attach PDF')).click()),
  ]);
  await chooser.accept([path.join(OUT, 'fixtures/a.pdf')]);
  await lib.waitForFunction(() => /PDF attached/.test(document.querySelector('#toast')?.textContent || ''), { timeout: 60000 });
  const z = (await papers(lib)).find((p) => p.title.startsWith('Zzz'));
  check('Attach PDF stores the file on the existing paper', !!z.fileName && z.pages === 15 && z.title.startsWith('Zzz'), `${z.fileName}`);
}

// nested folders, rename, delete
lib.on('dialog', (d) => d.accept());
await lib.click('.nav-title button[title="New folder"]');
await lib.keyboard.type('Reading group');
await lib.keyboard.press('Enter');
await sleep(300);
const folderRow = (name) => lib.evaluateHandle((n) => [...document.querySelectorAll('#nav .nav-item')].find((x) => x.querySelector('.name')?.textContent === n), name);
const menu = (label) => lib.evaluate((l) => [...document.querySelectorAll('.menu-item')].find((x) => x.textContent.includes(l)).click(), label);
await (await folderRow('Reading group')).hover();
await (await folderRow('Reading group')).evaluate((row) => row.querySelector('.more').click());
await menu('New subfolder');
await lib.keyboard.type('Fall 2026');
await lib.keyboard.press('Enter');
await sleep(300);
let folders = await lib.evaluate(async () => (await import('../lib/db.js')).listFolders());
const parent = folders.find((f) => f.name === 'Reading group');
const child = folders.find((f) => f.name === 'Fall 2026');
check('subfolder created under its parent', child?.parentId === parent?.id);
await (await folderRow('Reading group')).evaluate((row) => row.querySelector('.more').click());
await menu('Rename');
await lib.keyboard.down('Meta'); await lib.keyboard.press('a'); await lib.keyboard.up('Meta');
await lib.keyboard.type('NLP reading group');
await lib.keyboard.press('Enter');
await sleep(300);
folders = await lib.evaluate(async () => (await import('../lib/db.js')).listFolders());
check('folder renamed', folders.some((f) => f.name === 'NLP reading group') && !folders.some((f) => f.name === 'Reading group'));

// bulk: select all, file into the subfolder, tag, mark done
await lib.click('.paper');
await lib.focus('#list');
await lib.keyboard.down('Meta'); await lib.keyboard.press('a'); await lib.keyboard.up('Meta');
await sleep(200);
check('select all shows the bulk panel', /5 papers selected/.test(await lib.$eval('#details', (e) => e.innerText)));
await lib.select('#details select[aria-label="Add to folder"]', child.id);
await sleep(600);
await lib.type('#details input[aria-label="Add tag"]', 'bulk');
await lib.keyboard.press('Enter');
await sleep(600);
await lib.evaluate(() => document.activeElement?.blur());
await sleep(300);
await lib.evaluate(() => [...document.querySelectorAll('#details .seg button')].find((x) => x.textContent === 'Done').click());
await sleep(600);
all = await papers(lib);
check('bulk folder, tag and status applied to all', all.every((p) => p.folderIds.includes(child.id) && p.tags.includes('bulk') && p.status === 'done'));
await lib.keyboard.press('Escape');

// sidebar filters
const clickNav = (name) => lib.evaluate((n) => [...document.querySelectorAll('#nav .nav-item')].find((x) => x.querySelector('.name')?.textContent === n).click(), name);
await clickNav('NLP reading group');
await sleep(200);
check('parent folder shows papers of its subfolders', (await lib.$$('.paper')).length === 5);
await clickNav('To read');
await sleep(200);
check('status filter', (await lib.$$('.paper')).length === 0);
await clickNav('Done');
await sleep(200);
check('status filter (done)', (await lib.$$('.paper')).length === 5);
await clickNav('bulk');
await sleep(200);
check('tag filter', (await lib.$$('.paper')).length === 5 && (await lib.$eval('#heading h1', (e) => e.textContent)) === '#bulk');
await clickNav('Unsorted');
await sleep(200);
check('unsorted is empty once everything is filed', (await lib.$$('.paper')).length === 0);
await clickNav('All papers');
await lib.select('#sort', 'title');
await sleep(200);
const titles = await lib.$$eval('.paper .title', (els) => els.map((e) => e.textContent));
check('sort by title', titles.join('|') === [...titles].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' })).join('|'), titles.map((t) => t.slice(0, 12)).join(' | '));
await lib.select('#sort', 'year');
await sleep(200);
const years = await lib.$$eval('.paper .meta .by', (els) => els.map((e) => Number(e.textContent.match(/(19|20)\d{2}/)?.[0] || 0)));
check('sort by year', years.join() === [...years].sort((a, b) => b - a).join(), years.join());

// delete the parent folder: subfolder goes, papers stay
await (await folderRow('NLP reading group')).evaluate((row) => row.querySelector('.more').click());
await menu('Delete folder');
await sleep(600);
folders = await lib.evaluate(async () => (await import('../lib/db.js')).listFolders());
all = await papers(lib);
check('deleting a folder removes subfolders but keeps papers', folders.length === 0 && all.length === 5 && all.every((p) => p.folderIds.length === 0));

// keyboard navigation
await lib.select('#sort', 'added');
await lib.click('.paper');
await lib.focus('#list');
await lib.keyboard.press('ArrowDown');
await sleep(150);
const selIndex = await lib.$$eval('.paper', (els) => els.findIndex((e) => e.classList.contains('selected')));
check('arrow keys move the selection', selIndex === 1, String(selIndex));
const viaEnter = browser.waitForTarget((t) => t.url().includes('/reader/reader.html'), { timeout: 15000 });
await lib.keyboard.press('Enter');
const reader = watch(await (await viaEnter).asPage(), 'reader');
check('Enter opens the selected paper', true);
await reader.close();

// double-click opens
const viaDbl = browser.waitForTarget((t) => t.url().includes('/reader/reader.html'), { timeout: 15000 });
await lib.click('.paper:first-child .title', { count: 2 });
const r2 = await (await viaDbl).asPage();
check('double-click opens the paper', true);
await r2.close();
await shot(lib, '32-library-many');

// --- reader: two-column paper, cross-page selection, shortcuts ---------------------------------------
const rd = watch(await browser.newPage(), 'reader');
await rd.goto(`${base}/reader/reader.html?id=${bert.id}`);
await rd.waitForSelector('.page[data-page-number="1"] .textLayer span', { timeout: 30000 });
await sleep(1500);
const hls = () => rd.evaluate(async (id) => (await (await import('../lib/db.js')).getPaper(id)).highlights, bert.id);

// programmatic selection, then the same mouseup the user's drag would end with
async function selectBetween(startNeedle, endNeedle, pageA = 1, pageB = pageA) {
  return rd.evaluate((s, e, pa, pb) => {
    const leaf = (page, needle) => [...document.querySelectorAll(`.page[data-page-number="${page}"] .textLayer span`)]
      .find((x) => !x.children.length && x.textContent.includes(needle));
    const a = leaf(pa, s);
    const b = leaf(pb, e);
    if (!a || !b) return false;
    getSelection().setBaseAndExtent(a.firstChild, 0, b.firstChild, b.firstChild.length);
    document.getElementById('viewerContainer').dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
    return true;
  }, startNeedle, endNeedle, pageA, pageB);
}

// left column into right column on page 1
const twoCol = await selectBetween('There are two existing strategies', 'BERT alleviates the previously mentioned');
check('two-column selection made', twoCol);
await sleep(300);
await rd.keyboard.press('3'); // blue
await sleep(600);
let list = await hls();
const pageWidth = await rd.evaluate(() => {
  const pv = document.querySelector('.page[data-page-number="1"]');
  return pv.clientWidth;
});
const widest = await rd.evaluate(() => Math.max(...[...document.querySelectorAll('.page[data-page-number="1"] .ps-highlights div')].map((d) => d.getBoundingClientRect().width)));
check('number key highlights in that color', list.length === 1 && list[0].color === 'blue', `${list.length} ${list[0]?.color}`);
const firstText = list[0]?.text;
check('highlight boxes stay inside their column', widest < pageWidth * 0.5, `widest ${Math.round(widest)} of page ${pageWidth}`);
await rd.$eval('.ps-highlights div', (e) => e.scrollIntoView({ block: 'center' }));
await sleep(500);
await shot(rd, '33-reader-two-column');

// selection running from page 1 onto page 2
await rd.$eval('#page', (e) => { e.value = '2'; e.dispatchEvent(new Event('change')); });
await rd.waitForSelector('.page[data-page-number="2"] .textLayer span', { timeout: 20000 });
await sleep(800);
const cross = await rd.evaluate(() => {
  const leaves = (page) => [...document.querySelectorAll(`.page[data-page-number="${page}"] .textLayer span`)].filter((x) => !x.children.length && x.textContent.trim().length > 15);
  const a = leaves(1).at(-3);
  const b = leaves(2)[2];
  if (!a || !b) return false;
  getSelection().setBaseAndExtent(a.firstChild, 0, b.firstChild, b.firstChild.length);
  document.getElementById('viewerContainer').dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
  return true;
});
await sleep(300);
await rd.keyboard.press('h');
await sleep(700);
list = await hls();
check('cross-page selection becomes one highlight per page', cross && list.length === 3 && new Set(list.slice(1).map((x) => x.page)).size === 2, list.map((x) => `p${x.page}`).join(','));

// h with nothing selected toggles the highlighter
await rd.keyboard.press('h');
check('H toggles highlighter mode', await rd.$eval('#pen', (b) => b.getAttribute('aria-pressed') === 'true'));
await rd.keyboard.press('h');

// highlight popover: delete with the keyboard
await rd.$eval('#page', (e) => { e.value = '1'; e.dispatchEvent(new Event('change')); });
await sleep(800);
await rd.$eval('.page[data-page-number="1"] .ps-highlights div', (e) => e.scrollIntoView({ block: 'center' }));
await sleep(500);
const pt = await rd.$eval('.page[data-page-number="1"] .ps-highlights div', (e) => { const b = e.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; });
await rd.mouse.click(pt.x, pt.y);
await sleep(300);
await rd.keyboard.press('Backspace');
await sleep(600);
list = await hls();
check('Backspace deletes the highlight under the popover', list.length === 2 && list.every((x) => x.text !== firstText), list.map((x) => x.page).join());

// zoom controls and keyboard zoom
const scaleBefore = await rd.$eval('#zoom', (s) => s.selectedOptions[0].textContent);
await rd.select('#zoom', '1.5');
await sleep(1000);
check('zoom preset applies', (await rd.$eval('#zoom', (s) => s.value)) === '1.5', scaleBefore);
await rd.keyboard.down('Meta'); await rd.keyboard.press('0'); await rd.keyboard.up('Meta');
await sleep(800);
check('Cmd+0 returns to automatic zoom', (await rd.$eval('#zoom', (s) => s.value)) === 'auto');

// side panel toggle persists
await rd.click('#side-toggle');
check('side panel hides', await rd.$eval('#side', (e) => e.hidden));
await rd.reload();
await rd.waitForSelector('.page .textLayer span', { timeout: 30000 });
check('side panel choice is remembered', await rd.$eval('#side', (e) => e.hidden));
await rd.click('#side-toggle');

// status and star from the reader reach the library
await rd.select('#status', 'reading');
await rd.click('#star');
await sleep(500);
const b2 = (await papers(lib)).find((p) => p.id === bert.id);
check('status and star set in the reader are saved', b2.status === 'reading' && b2.starred === true);

// open a specific highlight from the library details
await lib.bringToFront();
await sleep(500);
await lib.evaluate(() => [...document.querySelectorAll('.paper')].find((x) => x.textContent.startsWith('BERT') || x.querySelector('.title').textContent.startsWith('BERT')).click());
await sleep(300);
const viaHl = browser.waitForTarget((t) => /reader\.html\?id=.*&hl=/.test(t.url()), { timeout: 15000 });
await lib.click('#details .hl-item');
const hlReader = watch(await (await viaHl).asPage(), 'reader-hl');
await hlReader.waitForSelector('.ps-highlights div', { timeout: 30000 });
await sleep(1200);
const onScreen = await hlReader.evaluate(() => {
  const id = new URLSearchParams(location.search).get('hl');
  const el = document.querySelector(`.ps-highlights div[data-id="${id}"]`);
  if (!el) return false;
  const b = el.getBoundingClientRect();
  return b.top > 40 && b.bottom < innerHeight;
});
check('opening a highlight from the library scrolls to it', onScreen);
await shot(hlReader, '34-reader-from-highlight');

// light theme renders
await lib.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
await lib.bringToFront();
await sleep(400);
await shot(lib, '35-library-light');
await hlReader.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
await hlReader.bringToFront();
await sleep(400);
await shot(hlReader, '36-reader-light');

// --- zoom keys act on the pane last used: the paper or the side panel -------------------------
{
  const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
  const press = async (key) => { await hlReader.keyboard.down(mod); await hlReader.keyboard.press(key); await hlReader.keyboard.up(mod); await sleep(400); };
  const look = () => hlReader.evaluate(() => {
    const side = document.getElementById('side');
    return {
      zoom: side.style.zoom || '1',
      width: Math.round(side.getBoundingClientRect().width),
      text: Math.round(document.querySelector('#side .tabs [role="tab"]').getBoundingClientRect().height * 10) / 10,
      paper: document.getElementById('zoom').value + document.getElementById('zoom').selectedOptions[0].textContent,
      toast: document.getElementById('toast').hidden ? '' : document.getElementById('toast').textContent,
    };
  });
  if (await hlReader.$eval('#side', (e) => e.hidden)) await hlReader.click('#side-toggle');
  await hlReader.evaluate(() => localStorage.removeItem('ps-side-zoom'));
  // A click on an empty spot of the side panel makes it the active pane.
  const clickSide = async () => {
    const at = await hlReader.evaluate(() => { const b = document.getElementById('side').getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.bottom - 14 }; });
    await hlReader.mouse.click(at.x, at.y);
  };
  const start = await look();
  await clickSide();
  await press('Equal');
  const bigger = await look();
  check('⌘+ after a click in the side panel enlarges the panel', bigger.zoom === '1.15' && bigger.width > start.width && bigger.text > start.text && /Side panel 115%/.test(bigger.toast), JSON.stringify({ start, bigger }));
  check('and leaves the paper’s zoom alone', bigger.paper === start.paper, `${start.paper} → ${bigger.paper}`);
  await press('Equal');
  await press('Equal');
  await press('Equal');
  await press('Equal');
  await press('Equal');
  await press('Equal');
  const most = await look();
  const share = await hlReader.evaluate(() => document.getElementById('side').getBoundingClientRect().width / innerWidth);
  check('it stops at 200% and never takes more than 60% of the window', most.zoom === '2' && share <= 0.61, `${most.zoom}, ${(share * 100).toFixed(0)}% of the window`);
  await press('Minus');
  check('⌘− makes it smaller again', (await look()).zoom === '1.75');
  await hlReader.reload();
  await hlReader.waitForSelector('#viewer .page canvas', { timeout: 30000 });
  await sleep(600);
  check('the size is remembered', (await look()).zoom === '1.75');
  await clickSide();
  await press('Digit0');
  const reset = await look();
  check('⌘0 puts it back', reset.zoom === '1' && Math.abs(reset.width - start.width) <= 1, JSON.stringify(reset));
  // Now the paper is the active pane.
  const box = await hlReader.$eval('#viewerContainer', (e) => { const b = e.getBoundingClientRect(); return { x: b.left + 12, y: b.top + 12 }; });
  await hlReader.mouse.click(box.x, box.y);
  await press('Equal');
  const paper = await look();
  check('after a click on the paper, ⌘+ zooms the paper and not the panel', paper.zoom === '1' && paper.paper !== reset.paper, `${reset.paper} → ${paper.paper}`);
  await press('Digit0');
}

console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
await browser.close();
process.exit(failures ? 1 : 0);
