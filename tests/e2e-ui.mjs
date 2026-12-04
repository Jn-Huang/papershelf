// Stage 2: library UI, reader, highlights, folder storage and restore.
import { launch, watch, sleep, shot, EXT } from './harness.mjs';

const browser = await launch();
const extId = await browser.installExtension(EXT);
const base = `chrome-extension://${extId}`;
await sleep(1200);

let failures = 0;
function check(name, cond, detail = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
  if (!cond) failures++;
}

const lib = watch(await browser.newPage(), 'library');
await lib.goto(`${base}/library/library.html`);
await sleep(600);

async function saveUrl(url) {
  const page = await browser.newPage();
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  await sleep(800);
  const res = await lib.evaluate(async (needle) => {
    const tab = (await chrome.tabs.query({})).find((t) => (t.url || '').includes(needle));
    return chrome.runtime.sendMessage({ target: 'background', type: 'save-tab', tabId: tab.id });
  }, new URL(url).pathname);
  await page.close();
  return res;
}

// --- save two papers ---------------------------------------------------------------
const a = await saveUrl('https://arxiv.org/abs/1706.03762');
const b = await saveUrl('https://aclanthology.org/2020.acl-main.703/');
check('saved arXiv paper', a.ok && a.status === 'saved', a.error);
check('saved ACL paper', b.ok && b.status === 'saved', b.error);
await lib.bringToFront();
await sleep(600);
check('library lists 2 papers', (await lib.$$('.paper')).length === 2);

// --- folders, tags, status -----------------------------------------------------------
await lib.click('.nav-title button[title="New folder"]');
await lib.keyboard.type('Transformers');
await lib.keyboard.press('Enter');
await sleep(300);
const folderNames = await lib.$$eval('#nav .nav-item .name', (els) => els.map((e) => e.textContent));
check('folder created', folderNames.includes('Transformers'), folderNames.join('|'));

const rowSel = '.paper';
await lib.click(`${rowSel}:nth-child(2)`);
await sleep(200);
check('details panel opens', !(await lib.$eval('#details', (e) => e.hidden)));
const titleInDetails = await lib.$eval('.d-title', (e) => e.value);
await lib.select('#details select[aria-label="Add to folder"]', await lib.$eval('#details select[aria-label="Add to folder"] option:nth-child(2)', (o) => o.value));
await sleep(300);
await lib.type('#details input[aria-label="Add tag"]', 'attention');
await lib.keyboard.press('Enter');
await sleep(300);
await lib.evaluate(() => [...document.querySelectorAll('#details .seg button')].find((x) => x.textContent === 'Reading').click());
await sleep(300);
await lib.evaluate(() => document.activeElement?.blur());
await sleep(300);
const p1 = await lib.evaluate(async (title) => {
  const db = await import('../lib/db.js');
  return (await db.listPapers()).find((p) => p.title === title);
}, titleInDetails);
check('paper filed in folder', p1.folderIds.length === 1);
check('paper tagged', p1.tags.includes('attention'));
check('status set', p1.status === 'reading');
await shot(lib, '03-library-details');

// --- drag a paper onto the folder --------------------------------------------------------
{
  const other = await lib.evaluateHandle((title) => [...document.querySelectorAll('.paper')].find((r) => !r.textContent.includes(title)), titleInDetails);
  const folder = await lib.evaluateHandle(() => [...document.querySelectorAll('#nav .nav-item')].find((r) => r.textContent.includes('Transformers')));
  const from = await other.boundingBox();
  const to = await folder.boundingBox();
  await lib.mouse.move(from.x + 200, from.y + 14);
  await lib.mouse.down();
  await lib.mouse.move(from.x + 180, from.y + 30, { steps: 4 });
  await lib.mouse.move(to.x + 60, to.y + 14, { steps: 12 });
  await sleep(200);
  await lib.mouse.up();
  await sleep(500);
  const inFolder = await lib.evaluate(async () => {
    const db = await import('../lib/db.js');
    return (await db.listPapers()).filter((p) => p.folderIds.length).length;
  });
  check('drag-and-drop files a paper', inFolder === 2, `in folder: ${inFolder}`);
}

// --- search ------------------------------------------------------------------------------
await lib.click('#search');
await lib.keyboard.type('denoising');
await sleep(500);
check('metadata search', (await lib.$$('.paper')).length === 1);
await lib.$eval('#search', (e) => { e.value = ''; });
await lib.keyboard.type('label smoothing');
await sleep(900);
const ftRows = await lib.$$eval('.paper', (els) => els.map((e) => ({ t: e.querySelector('.title').textContent, s: e.querySelector('.snippet')?.textContent || '' })));
check('full-text search finds text inside the PDF', ftRows.length >= 1 && ftRows.some((r) => /label smoothing/i.test(r.s)), JSON.stringify(ftRows).slice(0, 200));
await shot(lib, '04-library-fulltext');
await lib.$eval('#search', (e) => { e.value = ''; e.dispatchEvent(new Event('input')); });
await sleep(400);

// --- reader ------------------------------------------------------------------------------
const reader = watch(await browser.newPage(), 'reader');
await reader.goto(`${base}/reader/reader.html?id=${a.paper.id}`);
await reader.waitForSelector('.page[data-page-number="1"] .textLayer span', { timeout: 30000 });
await sleep(1500);
check('reader renders page 1', (await reader.$$('.page canvas')).length >= 1);
check('page count shown', (await reader.$eval('#pages', (e) => e.textContent)) === '/ 15');
await shot(reader, '05-reader');

async function dragSelect(page, needleStart, needleEnd) {
  const pts = await page.evaluate((s, e) => {
    const spans = [...document.querySelectorAll('.page .textLayer span')].filter((x) => !x.children.length && x.textContent.trim().length > 20);
    const first = spans.find((x) => x.textContent.includes(s));
    const last = spans.find((x) => x.textContent.includes(e));
    if (!first || !last) return null;
    const r1 = first.getBoundingClientRect();
    const r2 = last.getBoundingClientRect();
    return { x1: r1.left + 2, y1: r1.top + r1.height / 2, x2: r2.right - 2, y2: r2.top + r2.height / 2 };
  }, needleStart, needleEnd);
  if (!pts) return false;
  await page.mouse.move(pts.x1, pts.y1);
  await page.mouse.down();
  await page.mouse.move((pts.x1 + pts.x2) / 2, (pts.y1 + pts.y2) / 2, { steps: 6 });
  await page.mouse.move(pts.x2, pts.y2, { steps: 6 });
  await page.mouse.up();
  await sleep(300);
  return true;
}

const getHl = () => reader.evaluate(async (id) => {
  const db = await import('../lib/db.js');
  return (await db.getPaper(id)).highlights;
}, a.paper.id);

check('selected abstract text', await dragSelect(reader, 'The dominant sequence transduction', 'mechanism. We propose a new'));
check('selection toolbar appears', !(await reader.$eval('#seltool', (e) => e.hidden)));
await shot(reader, '06-reader-selection');
await reader.click('#seltool .swatch[data-color="yellow"]');
await sleep(500);
let hls = await getHl();
check('highlight stored', hls.length === 1, hls[0]?.text?.slice(0, 120));
check('highlight has one box per line', hls[0]?.rects.length >= 2 && hls[0].rects.length <= 6, `rects=${hls[0]?.rects.length}`);
check('highlight drawn on page', (await reader.$$('.ps-highlights div')).length === hls[0].rects.length);
check('highlight listed in side panel', (await reader.$$('#panel-highlights .hl')).length === 1);
await shot(reader, '07-reader-highlight');

// highlight boxes must sit on the text they came from
const aligned = await reader.evaluate(() => {
  const box = document.querySelector('.ps-highlights div').getBoundingClientRect();
  const span = [...document.querySelectorAll('.page .textLayer span')].find((x) => !x.children.length && x.textContent.includes('The dominant sequence transduction')).getBoundingClientRect();
  return { dy: Math.abs(box.top - span.top), dx: Math.abs(box.left - span.left), h: box.height, sh: span.height };
});
check('highlight aligned with text', aligned.dy < 3 && aligned.dx < 3, JSON.stringify(aligned));

// zoom and confirm it is still aligned
await reader.click('#zoom-in');
await reader.click('#zoom-in');
await sleep(1800);
const aligned2 = await reader.evaluate(() => {
  const box = document.querySelector('.ps-highlights div')?.getBoundingClientRect();
  const span = [...document.querySelectorAll('.page .textLayer span')].find((x) => !x.children.length && x.textContent.includes('The dominant sequence transduction')).getBoundingClientRect();
  return box ? { dy: Math.abs(box.top - span.top), dx: Math.abs(box.left - span.left) } : null;
});
check('highlight still aligned after zoom', aligned2 && aligned2.dy < 4 && aligned2.dx < 4, JSON.stringify(aligned2));
await shot(reader, '08-reader-zoomed');

// click the highlight -> popover -> recolor
{
  await reader.$eval('.ps-highlights div', (e) => e.scrollIntoView({ block: 'center' }));
  await sleep(600);
  const box = await reader.$eval('.ps-highlights div', (e) => { const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
  await reader.mouse.click(box.x, box.y);
  await sleep(300);
  check('popover opens on highlight click', !(await reader.$eval('#hlpop', (e) => e.hidden)));
  await reader.click('#hlpop .swatch[data-color="green"]');
  await sleep(400);
  hls = await getHl();
  check('highlight recolored', hls[0].color === 'green');
}

// highlighter mode: select -> highlighted immediately
await reader.click('#pen');
await sleep(200);
await dragSelect(reader, 'Experiments on two machine translation', 'Experiments on two machine translation');
await sleep(500);
hls = await getHl();
check('highlighter mode marks on select', hls.length === 2, hls[1]?.text?.slice(0, 80));
await reader.click('#pen');

// find
await reader.keyboard.down('Meta');
await reader.keyboard.press('f');
await reader.keyboard.up('Meta');
await sleep(200);
check('find bar opens', !(await reader.$eval('#findbar', (e) => e.hidden)));
await reader.type('#find-input', 'self-attention');
await sleep(2500);
const findCount = await reader.$eval('#find-count', (e) => e.textContent);
check('find counts matches', /^\d+ \/ \d+$/.test(findCount), findCount);
await shot(reader, '09-reader-find');
await reader.keyboard.press('Escape');

// jump from side panel after scrolling away
await reader.$eval('#page', (e) => { e.value = '9'; e.dispatchEvent(new Event('change')); });
await sleep(1200);
check('page jump works', (await reader.$eval('#page', (e) => e.value)) === '9');
await reader.click('#panel-highlights .hl');
await sleep(1500);
check('side panel jumps back to the highlight', (await reader.$eval('#page', (e) => e.value)) === '1');

// outline
await reader.click('#tab-outline');
await sleep(300);
const outlineItems = (await reader.$$('#panel-outline .outline-item')).length;
console.log(`info  outline items: ${outlineItems}`);
await shot(reader, '10-reader-outline');
await reader.click('#tab-highlights');

// delete from side panel
await reader.hover('#panel-highlights .hl:last-child');
await reader.click('#panel-highlights .hl:last-child .del');
await sleep(400);
hls = await getHl();
check('highlight deleted', hls.length === 1);

// markdown
const md = await reader.evaluate(async (id) => {
  const db = await import('../lib/db.js');
  const { highlightsMarkdown } = await import('../lib/md.js');
  return highlightsMarkdown(await db.getPaper(id));
}, a.paper.id);
check('markdown export', md.includes('# Attention Is All You Need') && md.includes('> The dominant sequence transduction'), md.split('\n').slice(0, 9).join(' ⏎ '));

// reading position restored
await reader.$eval('#page', (e) => { e.value = '5'; e.dispatchEvent(new Event('change')); });
await sleep(1200);
await reader.reload();
await reader.waitForSelector('.page .textLayer span', { timeout: 30000 });
await sleep(1500);
check('reading position restored', (await reader.$eval('#page', (e) => e.value)) === '5', await reader.$eval('#page', (e) => e.value));
check('highlights survive reload', (await getHl()).length === 1);

// --- folder storage (the directory picker is stubbed with a private directory) ---------------
await lib.bringToFront();
await sleep(500);
check('library shows highlight count', (await lib.$$('.paper .chip.hl')).length === 1);
const stub = () => { window.showDirectoryPicker = async () => (await navigator.storage.getDirectory()).getDirectoryHandle('Papers', { create: true }); };
await lib.evaluate(stub);
await lib.evaluate(() => [...document.querySelectorAll('#banner button')].find((x) => /Choose folder/.test(x.textContent)).click());
await sleep(2500);
const listFolder = () => lib.evaluate(async () => {
  const root = await navigator.storage.getDirectory();
  const out = { papers: [], staged: [] };
  for await (const [name] of (await root.getDirectoryHandle('Papers', { create: true })).entries()) out.papers.push(name);
  try { for await (const [name] of (await root.getDirectoryHandle('staged')).entries()) out.staged.push(name); } catch {}
  return out;
});
let dir = await listFolder();
check('staged PDFs moved into the folder', dir.papers.filter((n) => n.endsWith('.pdf')).length === 2 && dir.staged.length === 0, JSON.stringify(dir));
check('library.json written', dir.papers.includes('library.json'));
// With a Google client ID in config.js the banner goes on to offer phone sync; the
// folder prompt is what must be gone.
check('banner gone once folder is set', !/Choose folder|Reconnect/.test(await lib.$eval('#banner', (e) => e.innerText)));

const c = await saveUrl('https://arxiv.org/pdf/1810.04805');
await sleep(1500);
dir = await listFolder();
check('new save goes straight to the folder', c.ok && c.paper.fileLoc === 'folder' && dir.papers.filter((n) => n.endsWith('.pdf')).length === 3, `${c.status} ${c.paper?.fileLoc}`);
const mirror = await lib.evaluate(async () => {
  const root = await navigator.storage.getDirectory();
  const fh = await (await root.getDirectoryHandle('Papers')).getFileHandle('library.json');
  return JSON.parse(await (await fh.getFile()).text());
});
check('library.json has papers, folders and highlights', mirror.papers.length === 3 && mirror.folders.length === 1 && mirror.papers.some((p) => p.highlights.length === 1));

// reader opens a PDF that lives in the folder
await reader.bringToFront();
await reader.goto(`${base}/reader/reader.html?id=${c.paper.id}`);
await reader.waitForSelector('.page .textLayer span', { timeout: 30000 });
check('reader opens a PDF from the folder', true);

// --- simulate reinstall: wipe the database, reconnect the folder --------------------------------
await lib.bringToFront();
await lib.evaluate(async () => {
  const dbs = await new Promise((res, rej) => { const r = indexedDB.open('papershelf'); r.onsuccess = () => res(r.result); r.onerror = rej; });
  await new Promise((res) => { const t = dbs.transaction(['papers', 'folders', 'fulltext', 'kv'], 'readwrite'); for (const s of ['papers', 'folders', 'fulltext', 'kv']) t.objectStore(s).clear(); t.oncomplete = res; });
});
await lib.reload();
await sleep(800);
check('wiped library is empty', (await lib.$$('.paper')).length === 0);
await lib.evaluate(stub);
await lib.evaluate(() => [...document.querySelectorAll('#banner button')].find((x) => /Choose folder/.test(x.textContent)).click());
await sleep(6000);
const restored = await lib.evaluate(async () => {
  const db = await import('../lib/db.js');
  const papers = await db.listPapers();
  return { papers: papers.length, folders: (await db.listFolders()).length, hl: papers.reduce((n, p) => n + p.highlights.length, 0), indexed: papers.filter((p) => p.indexed).length, ft: (await db.allFulltext()).length };
});
check('library restored from the folder', restored.papers === 3 && restored.folders === 1 && restored.hl === 1, JSON.stringify(restored));
check('full text rebuilt after restore', restored.indexed === 3 && restored.ft === 3, JSON.stringify(restored));
await shot(lib, '11-library-restored');

// --- delete ----------------------------------------------------------------------------------
lib.on('dialog', (d) => d.accept());
await lib.click('.paper:last-child');
await sleep(200);
await lib.click('#details button[title="Delete paper"]');
await sleep(1000);
dir = await listFolder();
check('delete removes record and PDF', (await lib.$$('.paper')).length === 2 && dir.papers.filter((n) => n.endsWith('.pdf')).length === 2, JSON.stringify(dir.papers));

console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
await browser.close();
process.exit(failures ? 1 : 0);
