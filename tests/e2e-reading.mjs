// Page colors (white / sepia / dark) and the reading view of arXiv papers, on the phone
// page in an emulated iPhone. A second local server plays arXiv and serves a made-up
// paper (tests/fixtures/arxiv-sample.html), so nothing here depends on arxiv.org.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { KnownDevices } from 'puppeteer-core';
import { launch, watch, sleep, shot, EXT, OUT } from './harness.mjs';
import { startMockDrive } from './mock-drive.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fx = path.join(OUT, 'fixtures');
const only = process.env.ONLY || ''; // "theme" runs just the first part
let failures = 0;
function check(name, cond, detail = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
  if (!cond) failures++;
}
async function until(fn, { timeout = 20000, every = 200 } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    let v = null;
    try { v = await fn(); } catch {}
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(every);
  }
}

const sample = path.join(here, 'fixtures', 'arxiv-sample.html');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'); // 1×1
const arxiv = await startMockDrive({
  pages: {
    ...(fs.existsSync(sample) ? { '/html/1706.03762': fs.readFileSync(sample, 'utf8') } : {}),
    // The sample paper's figures.
    '/html/1706.03762v7/figures/shelf-flow.png': { type: 'image/png', body: PNG },
    '/html/1706.03762v7/figures/panel-a.png': { type: 'image/png', body: PNG },
    '/html/1706.03762v7/figures/panel-b.svg': { type: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="6"><rect width="10" height="6"/></svg>' },
  },
});
const app = await startMockDrive({
  appDir: EXT,
  pages: {
    '/fx/a.pdf': { type: 'application/pdf', body: fs.readFileSync(path.join(fx, 'a.pdf')) },
    '/fx/b.pdf': { type: 'application/pdf', body: fs.readFileSync(path.join(fx, 'b.pdf')) },
  },
});

const browser = await launch();
const phone = watch(await browser.newPage(), 'phone');
await phone.emulate(KnownDevices['iPhone 13']);
// Any page of the app will do to reach its storage.
await phone.goto(`${app.origin}/reader/reader.html`);
await phone.evaluate(async (arxivBase) => {
  const db = await import('/lib/db.js');
  const store = await import('/lib/webstore.js');
  localStorage.setItem('ps-arxiv-html-base', arxivBase);
  const now = Date.now();
  const paper = (over) => ({
    abstract: '', doi: '', pdfUrl: '', venue: 'arXiv', folderIds: [], tags: [], status: 'unread', starred: false,
    highlights: [], addedAt: now, updatedAt: now, ...over,
  });
  for (const [id, file, over] of [
    ['seed-a', 'a.pdf', { title: 'Attention Is All You Need', authors: ['Ashish Vaswani', 'Noam Shazeer'], year: 2017, arxivId: '1706.03762', pages: 15 }],
    ['seed-b', 'b.pdf', { title: 'BERT: Pre-training of Deep Bidirectional Transformers', authors: ['Jacob Devlin'], year: 2018, arxivId: '1810.04805', pages: 16 }],
    ['seed-c', 'b.pdf', { title: 'A paper that is not from arXiv', authors: ['Some Author'], year: 2020, pages: 16 }],
  ]) {
    const bytes = await (await fetch(`/fx/${file}`)).arrayBuffer();
    await db.putPaper(paper({ id, fileName: file, fileSize: bytes.byteLength, ...over }), { raw: true });
    await store.cachePdf(id, bytes);
  }
}, `${arxiv.origin}/html`);

const reader = (id, extra = '') => `${app.origin}/reader/reader.html?id=${id}${extra}`;
const theme = () => phone.evaluate(() => document.documentElement.dataset.theme);
const tap = async (sel) => { await phone.waitForSelector(sel, { visible: true, timeout: 8000 }); await phone.tap(sel); await sleep(150); };
const paperOf = (id) => phone.evaluate(async (pid) => (await import('/lib/db.js')).getPaper(pid), id);

/** Average brightness (0 = black, 255 = white) of a region of what is on screen. */
async function brightness(clip) {
  const b64 = await phone.screenshot({ encoding: 'base64', clip });
  return phone.evaluate(async (data) => {
    const img = new Image();
    img.src = `data:image/png;base64,${data}`;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.width; c.height = img.height;
    const g = c.getContext('2d');
    g.drawImage(img, 0, 0);
    const px = g.getImageData(0, 0, c.width, c.height).data;
    let sum = 0;
    for (let i = 0; i < px.length; i += 4) sum += 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2];
    return sum / (px.length / 4);
  }, b64);
}
const pageClip = { x: 20, y: 140, width: 350, height: 500 };

// --- page colors on the PDF ---------------------------------------------------------------
await phone.goto(reader('seed-c'));
await phone.waitForSelector('#viewer .page canvas', { timeout: 30000 });
await sleep(1200);
check('a paper opens on white pages by default', await theme() === 'light');
const white = await brightness(pageClip);
check('the PDF page is light', white > 200, `brightness ${white.toFixed(0)}`);

await tap('#look');
const pop = await phone.evaluate(() => {
  const el = document.getElementById('lookpop');
  const box = el.getBoundingClientRect();
  return {
    hidden: el.hidden, inside: box.left >= 0 && box.right <= innerWidth && box.top > 40 && box.bottom <= innerHeight,
    themes: [...document.querySelectorAll('#look-theme button')].map((b) => b.textContent),
    viewRow: !document.getElementById('look-view').hidden, sizeRow: !document.getElementById('look-size').hidden,
  };
});
check('“Aa” opens the appearance menu inside the screen', !pop.hidden && pop.inside, JSON.stringify(pop));
check('it offers white, sepia, dark and auto', pop.themes.join() === 'White,Sepia,Dark,Auto', pop.themes.join());
check('a paper that is not from arXiv offers no reading view', !pop.viewRow && !pop.sizeRow);
await shot(phone, '90-look-menu');

await tap('#look-theme [data-theme="dark"]');
const darkState = await phone.evaluate(() => ({
  theme: document.documentElement.dataset.theme,
  filter: getComputedStyle(document.querySelector('#viewer .page')).filter,
  bar: getComputedStyle(document.getElementById('bar')).backgroundColor,
  on: document.querySelector('#look-theme .on')?.dataset.theme,
}));
check('choosing Dark darkens the page and the toolbar', darkState.theme === 'dark' && /invert/.test(darkState.filter) && darkState.bar === 'rgb(36, 34, 32)' && darkState.on === 'dark', JSON.stringify(darkState));
await phone.touchscreen.tap(195, 600); // outside the menu
await sleep(300);
check('tapping outside closes the menu', await phone.$eval('#lookpop', (e) => e.hidden));
const dark = await brightness(pageClip);
check('the PDF page is dark with light text', dark < 70, `brightness ${dark.toFixed(0)}`);
await shot(phone, '91-pdf-dark');

// A highlight stays visible on a dark page.
await phone.evaluate(async () => {
  const db = await import('/lib/db.js');
  await db.updatePaper('seed-c', (cur) => { cur.highlights = [{ id: 'hl-dark', page: 1, rects: [[100, 600, 500, 640]], color: 'yellow', text: 'x', createdAt: Date.now() }]; });
});
await phone.reload();
await phone.waitForSelector('#viewer .page .ps-highlights div', { timeout: 30000 });
await sleep(1000);
check('the page color is remembered', await theme() === 'dark');
const band = await phone.evaluate(() => { const b = document.querySelector('.ps-highlights div').getBoundingClientRect(); return { x: b.x + 4, y: b.y + 2, width: b.width - 8, height: b.height - 4 }; });
const bandLight = await brightness(band);
const around = await brightness({ x: band.x, y: band.y + band.height + 14, width: band.width, height: band.height });
check('a highlight shows on a dark page', bandLight > 30 && Math.abs(bandLight - around) > 8, `band ${bandLight.toFixed(0)} vs page ${around.toFixed(0)}`);
await shot(phone, '92-pdf-dark-highlight');

await tap('#look');
await tap('#look-theme [data-theme="sepia"]');
const sepiaState = await phone.evaluate(() => ({
  theme: document.documentElement.dataset.theme,
  blend: getComputedStyle(document.querySelector('#viewer .page .canvasWrapper')).mixBlendMode,
  sheet: getComputedStyle(document.querySelector('#viewer .page')).backgroundColor,
  filter: getComputedStyle(document.querySelector('#viewer .page')).filter,
}));
check('Sepia tints the paper', sepiaState.theme === 'sepia' && sepiaState.blend === 'multiply' && sepiaState.sheet === 'rgb(244, 236, 216)' && sepiaState.filter === 'none', JSON.stringify(sepiaState));
await phone.touchscreen.tap(195, 700);
await sleep(300);
const sepia = await brightness(pageClip);
check('a sepia page is a little darker than white, far from dark', sepia < white - 5 && sepia > 170, `brightness ${sepia.toFixed(0)} (white ${white.toFixed(0)})`);
await shot(phone, '93-pdf-sepia');

await tap('#look');
await tap('#look-theme [data-theme="dark"]');
await phone.goto(`${app.origin}/`);
await sleep(600);
const lib = await phone.evaluate(() => ({ theme: document.documentElement.dataset.theme, bg: getComputedStyle(document.body).backgroundColor }));
check('the library follows the dark choice', lib.theme === 'dark' && lib.bg === 'rgb(27, 26, 24)', JSON.stringify(lib));

if (only === 'theme') {
  await browser.close();
  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
  process.exit(failures ? 1 : 0);
}

// --- the reading view ---------------------------------------------------------------------
// White pages again, so the checks below start from the default.
await phone.evaluate(() => localStorage.setItem('ps-theme', 'light'));

const state = () => phone.evaluate(() => ({
  read: document.body.classList.contains('view-read'),
  article: !!document.querySelector('#reading .ps-article'),
  pages: document.getElementById('pages').textContent,
  canvas: !!document.querySelector('#viewer .page canvas'),
  toast: document.getElementById('toast').hidden ? '' : document.getElementById('toast').textContent,
}));
const marks = () => phone.$$eval('mark.ps-hl', (els) => els.map((m) => ({ id: m.dataset.id, text: m.textContent })));
const closeMenu = async () => { if (!(await phone.$eval('#lookshade', (e) => e.hidden))) { await phone.tap('#lookshade'); await sleep(200); } };

let mark = arxiv.log.length;
await phone.goto(reader('seed-a'));
await phone.waitForSelector('#reading .ps-article', { timeout: 30000 });
await sleep(800);
let st = await state();
check('on a phone an arXiv paper opens in the reading view', st.read && st.article, JSON.stringify(st));
check('the PDF is not loaded for it', st.pages === '/ –' && !st.canvas);
check('the page came from the address for that paper', arxiv.log.slice(mark).includes('PAGE /html/1706.03762'), arxiv.log.slice(mark).join(', '));
check('the first time, a note says where the PDF is', /under “Aa”/.test(st.toast), st.toast);
const fit = await phone.evaluate(() => ({ doc: document.documentElement.scrollWidth, box: document.getElementById('reading').scrollWidth, w: innerWidth }));
check('the page fits the phone screen: no sideways scrolling', fit.doc <= fit.w && fit.box <= fit.w, JSON.stringify(fit));
const safe = await phone.evaluate(() => ({
  ran: !!(window.__pwned || window.pwned || window.__xss || window.xss),
  bad: document.querySelectorAll('.ps-article script, .ps-article iframe, .ps-article form, .ps-article [onclick], .ps-article [onerror], .ps-article [onload], .ps-article a[href^="javascript"]').length,
}));
check('nothing in the fetched page can run', !safe.ran && safe.bad === 0, JSON.stringify(safe));
await shot(phone, '94-reading');

// Text size and menu
await tap('#look');
const menu = await phone.evaluate(() => ({
  view: !document.getElementById('look-view').hidden, size: !document.getElementById('look-size').hidden,
  on: document.querySelector('#look-view .on')?.dataset.view,
}));
check('“Aa” offers the view and the text size', menu.view && menu.size && menu.on === 'read', JSON.stringify(menu));
const size0 = await phone.evaluate(() => parseFloat(getComputedStyle(document.querySelector('.ps-article p')).fontSize));
await tap('#size-up');
await tap('#size-up');
const size1 = await phone.evaluate(() => parseFloat(getComputedStyle(document.querySelector('.ps-article p')).fontSize));
check('the text size buttons change the text', size1 > size0, `${size0}px → ${size1}px`);
await closeMenu();
check('a tap outside the menu only closes it', await phone.$eval('#lookpop', (e) => e.hidden) && !(await phone.$('#figbox')) && (await phone.$eval('#jumpback', (e) => e.hidden)));
check('the bigger text still fits the screen', await phone.evaluate(() => document.getElementById('reading').scrollWidth <= innerWidth));

// Sections in the side panel
await tap('#side-toggle');
await tap('#tab-outline');
const outline = await phone.$$eval('#panel-outline .outline-item', (els) => els.map((e) => e.textContent));
check('the side panel lists the sections', outline.length >= 4, outline.join(' | '));
const lastTitle = outline[outline.length - 2] || outline[0];
await phone.evaluate((t) => [...document.querySelectorAll('#panel-outline .outline-item')].find((e) => e.textContent === t).click(), lastTitle);
await sleep(400);
const went = await phone.evaluate(() => ({ side: document.getElementById('side').hidden, top: document.getElementById('reading').scrollTop }));
check('tapping a section goes there and closes the panel', went.side && went.top > 100, JSON.stringify(went));

// --- highlighting in the reading view --------------------------------------------------------
// A sentence that occurs twice in the paper: the second one is highlighted, and it must be
// the second one that gets marked.
const picked = await phone.evaluate(() => {
  const nodes = [];
  const walker = document.createTreeWalker(document.querySelector('.ps-article'), NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) if (!n.parentElement.closest('math, svg, .ltx_note_outer, .ltx_bibliography') && n.data.trim().length > 30) nodes.push(n);
  const seen = new Map();
  for (const [i, n] of nodes.entries()) {
    for (const sentence of n.data.split(/(?<=[.!?])\s+/)) {
      const s = sentence.trim();
      if (s.length < 25) continue;
      if (seen.has(s) && seen.get(s) !== i) {
        const at = n.data.indexOf(s);
        const r = document.createRange();
        r.setStart(n, at);
        r.setEnd(n, at + s.length);
        n.parentElement.scrollIntoView({ block: 'center' });
        getSelection().removeAllRanges();
        getSelection().addRange(r);
        const before = (node) => { let c = 0; const w = document.createTreeWalker(document.querySelector('.ps-article'), NodeFilter.SHOW_TEXT); for (let x = w.nextNode(); x && x !== node; x = w.nextNode()) c += x.data.length; return c; };
        return { text: s, first: before(nodes[seen.get(s)]) + nodes[seen.get(s)].data.indexOf(s), second: before(n) + at };
      }
      seen.set(s, i);
    }
  }
  return null;
});
check('the sample paper has a sentence that occurs twice', !!picked, picked ? picked.text : 'none found');
await sleep(700);
check('selecting text brings up the colors at the bottom', await phone.$eval('#seltool', (e) => !e.hidden && e.classList.contains('docked')));
await shot(phone, '95-reading-select');
await phone.tap('#seltool .swatch[data-color="pink"]');
await until(async () => (await marks()).length > 0);
const made = (await paperOf('seed-a')).highlights;
check('tapping a color saves a highlight with its words and its place in the paper',
  made.length === 1 && made[0].text === picked?.text && made[0].page === 0 && made[0].rects.length === 0 && made[0].color === 'pink' && made[0].at > 0 && made[0].at < 1, JSON.stringify(made));
const where = await phone.evaluate(() => {
  const m = document.querySelector('mark.ps-hl');
  let c = 0;
  const w = document.createTreeWalker(document.querySelector('.ps-article'), NodeFilter.SHOW_TEXT);
  for (let x = w.nextNode(); x && !m.contains(x); x = w.nextNode()) c += x.data.length;
  return { offset: c, text: [...document.querySelectorAll('mark.ps-hl')].map((x) => x.textContent).join('') };
});
check('the second occurrence is the one marked', where.text === picked?.text && where.offset === picked?.second && where.offset !== picked?.first, JSON.stringify({ where, picked }));
check('the selection is cleared and the colors are gone', await phone.evaluate(() => getSelection().isCollapsed) && await phone.$eval('#seltool', (e) => e.hidden));
await shot(phone, '96-reading-highlight');

// It is listed in the side panel, without a page.
await tap('#side-toggle');
await tap('#tab-highlights');
const listed = await phone.evaluate(() => ({ labels: [...document.querySelectorAll('#panel-highlights .page-label')].map((e) => e.textContent), items: [...document.querySelectorAll('#panel-highlights .hl .txt')].map((e) => e.textContent) }));
check('the highlight is listed under “Reading view”', listed.labels.join() === 'Reading view' && listed.items[0] === picked?.text, JSON.stringify(listed));
await phone.evaluate(() => { document.getElementById('reading').scrollTop = 0; });
await phone.tap('#panel-highlights .hl');
await sleep(500);
const jumped = await phone.evaluate(() => { const b = document.querySelector('mark.ps-hl').getBoundingClientRect(); return { side: document.getElementById('side').hidden, y: b.top, h: innerHeight }; });
check('tapping it in the list scrolls to it', jumped.side && jumped.y > 60 && jumped.y < jumped.h - 60, JSON.stringify(jumped));

// Tap the highlight: recolor and delete.
const mk = await phone.evaluate(() => { const b = document.querySelector('mark.ps-hl').getBoundingClientRect(); return { x: b.left + 12, y: b.top + b.height / 2 }; });
await phone.touchscreen.tap(mk.x, mk.y);
await sleep(300);
check('tapping a highlight opens its menu', await phone.$eval('#hlpop', (e) => !e.hidden));
await phone.tap('#hlpop .swatch[data-color="blue"]');
await until(async () => (await paperOf('seed-a')).highlights[0].color === 'blue');
check('it can be recolored', (await paperOf('seed-a')).highlights[0].color === 'blue' && /140, 200, 255|8cc8ff/i.test(await phone.$eval('mark.ps-hl', (e) => e.style.getPropertyValue('--c') + getComputedStyle(e).backgroundColor)));

// It survives a reload, at the same place.
const scrolled = await phone.evaluate(() => document.getElementById('reading').scrollTop);
await sleep(800);
await phone.reload();
await phone.waitForSelector('#reading .ps-article mark.ps-hl', { timeout: 30000 });
await sleep(800);
const again = await phone.evaluate(() => ({ top: document.getElementById('reading').scrollTop, text: [...document.querySelectorAll('mark.ps-hl')].map((x) => x.textContent).join('') }));
check('after a reload the highlight and the place in the paper are back', again.text === picked?.text && Math.abs(again.top - scrolled) < 40, JSON.stringify({ again, scrolled }));

// --- links inside the paper ---------------------------------------------------------------------
const link = await phone.evaluate(() => {
  // A link to a section, figure or equation of the paper.
  const a = [...document.querySelectorAll('.ps-article a[href^="#ax-"]')].find((x) => !x.closest('.ltx_cite') && !/bib/.test(x.getAttribute('href')) && document.getElementById(decodeURIComponent(x.getAttribute('href').slice(1))));
  if (!a) return null;
  a.scrollIntoView({ block: 'center' });
  const b = a.getBoundingClientRect();
  return { href: a.getAttribute('href'), x: b.left + b.width / 2, y: b.top + b.height / 2, top: document.getElementById('reading').scrollTop };
});
if (link) {
  await sleep(200);
  const at = await phone.evaluate((href) => { const b = [...document.querySelectorAll('.ps-article a')].find((x) => x.getAttribute('href') === href).getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2, top: document.getElementById('reading').scrollTop }; }, link.href);
  await phone.touchscreen.tap(at.x, at.y);
  await sleep(500);
  const after = await phone.evaluate(() => ({ top: document.getElementById('reading').scrollTop, back: !document.getElementById('jumpback').hidden, url: location.href }));
  check('a link inside the paper scrolls to its target and offers the way back', after.back && !/#ax-/.test(after.url), JSON.stringify({ link: link.href, at, after }));
  await phone.tap('#jumpback');
  await sleep(400);
  const back = await phone.evaluate(() => ({ top: document.getElementById('reading').scrollTop, back: !document.getElementById('jumpback').hidden }));
  check('“Back” returns to the place', Math.abs(back.top - at.top) < 3 && !back.back, JSON.stringify(back));
} else {
  check('the sample paper has a link to a section, figure or equation', false);
}

// --- find --------------------------------------------------------------------------------------
if (await phone.evaluate(() => !!globalThis.CSS?.highlights)) {
  await tap('#find-toggle');
  const word = (picked?.text || 'the').split(/\s+/).slice(0, 3).join(' ');
  await phone.type('#find-input', word);
  await sleep(500);
  const count = await phone.$eval('#find-count', (e) => e.textContent);
  check('find works in the reading view', /^\d+ \/ [2-9]\d*$/.test(count) && await phone.evaluate(() => CSS.highlights.has('ps-find')), `${word}: ${count}`);
  await tap('#find-close');
  check('closing find clears the matches', await phone.evaluate(() => !CSS.highlights.has('ps-find')));
}

// --- one set of highlights for both views --------------------------------------------------------
// A highlight made in the reading view whose words are in the PDF gets its page there;
// one made on the PDF shows in the reading view where the same words stand.
const sentence = await phone.evaluate(() => {
  const p = [...document.querySelectorAll('.ps-article .ltx_para p, .ps-article p')].find((x) => !x.closest('.ltx_abstract, .ltx_bibliography') && !x.querySelector('mark, math') && x.textContent.trim().length > 60);
  return p ? p.textContent.trim().replace(/\s+/g, ' ').split(/(?<=[.!?])\s/)[0] : null;
});
await phone.evaluate(async (text) => {
  const db = await import('/lib/db.js');
  await db.updatePaper('seed-a', (cur) => {
    cur.highlights = [
      ...cur.highlights,
      { id: 'from-pdf', page: 3, rects: [[100, 500, 300, 512]], color: 'green', text, createdAt: Date.now() },
      { id: 'from-reading', page: 0, rects: [], at: 0.02, color: 'yellow', createdAt: Date.now(), text: 'The dominant sequence transduction models are based on complex recurrent or convolutional neural networks' },
    ];
  });
}, sentence);
await phone.reload();
await phone.waitForSelector('#reading .ps-article mark.ps-hl', { timeout: 30000 });
await sleep(600);
const both = await marks();
check('a highlight made on the PDF is marked in the reading view', both.some((m) => m.id === 'from-pdf') && both.filter((m) => m.id === 'from-pdf').map((m) => m.text).join('') === sentence, JSON.stringify(both.map((m) => m.id)));
check('one whose words are not in this page is simply not marked', !both.some((m) => m.id === 'from-reading'));

await tap('#look');
await tap('#look-view [data-view="pdf"]');
await phone.waitForSelector('#viewer .page canvas', { timeout: 30000 });
const placed = await until(async () => (await paperOf('seed-a')).highlights.find((h) => h.id === 'from-reading' && h.rects.length), { timeout: 30000 });
check('switching to the PDF loads it and puts the reading-view highlight on its page', !!placed && placed.page === 1 && placed.at === 0.02, JSON.stringify(placed));
check('it is drawn on the page', await until(() => phone.$('#viewer .ps-highlights div[data-id="from-reading"]')) !== null);
st = await state();
check('the PDF view has its page count and controls back', !st.read && st.pages === '/ 15');
check('the choice of view is remembered', await phone.evaluate(() => localStorage.getItem('ps-view')) === 'pdf');
await closeMenu();
await shot(phone, '97-pdf-after-reading');
await tap('#look');
await tap('#look-view [data-view="read"]');
await sleep(500);
st = await state();
check('switching back is instant and keeps the article', st.read && st.article && (await marks()).length > 0);
await closeMenu();

// Dark and sepia in the reading view
await tap('#look');
await tap('#look-theme [data-theme="dark"]');
await closeMenu();
const darkRead = await phone.evaluate(() => ({ bg: getComputedStyle(document.getElementById('reading')).backgroundColor, ink: getComputedStyle(document.querySelector('.ps-article p')).color }));
check('dark applies to the reading view', darkRead.bg === 'rgb(25, 24, 23)' && /^rgb\(2[0-4]\d, 2[0-4]\d, 2[0-4]\d\)$/.test(darkRead.ink), JSON.stringify(darkRead));
await shot(phone, '98-reading-dark');
await tap('#look');
await tap('#look-theme [data-theme="sepia"]');
await closeMenu();
check('sepia applies to the reading view', await phone.$eval('#reading', (e) => getComputedStyle(e).backgroundColor) === 'rgb(244, 236, 216)');
await shot(phone, '99-reading-sepia');
await phone.evaluate(() => localStorage.setItem('ps-theme', 'light'));

// --- papers without a reading view ---------------------------------------------------------------
mark = arxiv.log.length;
await phone.evaluate(() => localStorage.setItem('ps-view', 'read'));
await phone.goto(reader('seed-b'));
await phone.waitForSelector('#viewer .page canvas', { timeout: 30000 });
st = await state();
check('a paper arXiv has no page for opens as PDF without a fuss', !st.read && st.pages === '/ 16' && !/reading view/i.test(st.toast), JSON.stringify(st));
await tap('#look');
check('and offers no reading view', await phone.$eval('#look-view', (e) => e.hidden));
await closeMenu();
check('that is remembered', await phone.evaluate(() => Object.keys(JSON.parse(localStorage.getItem('ps-nohtml') || '{}')).join()) === '1810.04805');
await phone.reload();
await phone.waitForSelector('#viewer .page canvas', { timeout: 30000 });

// --- a highlight link opens the paper where the highlight is -----------------------------------------
await phone.goto(reader('seed-a', '&hl=from-pdf'));
await phone.waitForSelector('#reading .ps-article mark.ps-hl[data-id="from-pdf"]', { timeout: 30000 });
await sleep(700);
const hlAt = await phone.evaluate(() => { const b = document.querySelector('mark.ps-hl[data-id="from-pdf"]').getBoundingClientRect(); return { y: b.top, h: innerHeight }; });
check('opening a highlight from the library lands on it in the reading view', hlAt.y > 50 && hlAt.y < hlAt.h - 50, JSON.stringify(hlAt));

// --- without a connection ---------------------------------------------------------------------------
// The paper's text was kept when it was first opened. Its figures are kept by the service
// worker as they are seen, and the rest of them a few seconds after the paper is opened.
const controlled = await phone.evaluate(() => !!navigator.serviceWorker?.controller);
check('the service worker is in charge of the reader page', controlled);
const kept = await phone.evaluate(async () => {
  const paper = await (await import('/lib/db.js')).getPaper('seed-a');
  const ok = await (await import('/lib/webstore.js')).keepReadingView(paper);
  // On failure, say what the fetch of the paper and its figures came to.
  return ok ? { ok } : { ok, detail: await (await import('/lib/arxivhtml.js')).prefetchArticle(paper.arxivId).catch((e) => String(e)) };
});
check('the whole reading view can be kept on the device', kept.ok === true, JSON.stringify(kept));
const keys = await phone.evaluate(async () => (await (await caches.open('papershelf-reading-v1')).keys()).map((r) => new URL(r.url).pathname));
check('the paper’s text and all three figures are in the device’s cache', keys.includes('/html/1706.03762') && keys.filter((k) => /figures\//.test(k)).length === 3, keys.join(', '));
await arxiv.close();
await phone.goto(reader('seed-a'));
const offline = await phone.waitForSelector('#reading .ps-article', { timeout: 30000 }).then(() => true).catch(() => false);
check('a paper read before opens in the reading view without arXiv', offline, JSON.stringify(await state()));
const figure = await phone.evaluate(async () => {
  const img = document.querySelector('.ps-article img');
  if (!img) return null;
  img.scrollIntoView({ block: 'center' });
  for (let i = 0; i < 40 && !(img.complete && img.naturalWidth); i++) await new Promise((r) => setTimeout(r, 100));
  return { src: new URL(img.src).pathname, width: img.naturalWidth };
});
check('and so do its figures', !!figure && figure.width > 0, JSON.stringify(figure));
check('a paper never opened says it needs a connection and shows the PDF', await (async () => {
  await phone.evaluate(() => localStorage.removeItem('ps-nohtml'));
  await phone.goto(reader('seed-b'));
  await phone.waitForSelector('#viewer .page canvas', { timeout: 30000 });
  const t = (await state()).toast;
  return /needs a connection/.test(t) && !(await phone.evaluate(() => localStorage.getItem('ps-nohtml')));
})());


await browser.close();
console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
