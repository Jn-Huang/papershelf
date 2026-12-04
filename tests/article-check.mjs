// The reading view on its own: lib/arxivhtml.js and reader/article.css, checked against
// a made-up arXiv page full of things a hostile page could try (fixtures/arxiv-sample.html).
//
//   node tests/article-check.mjs        (from the project root; exits non-zero on failure)
//
// Two local servers: one serves the app, the other plays arxiv.org on a different origin,
// so the page is fetched across origins exactly as in real use. Nothing here touches the
// network beyond this machine, and the test fails if the page tries to.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import puppeteer from 'puppeteer-core';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..');
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const FIXTURE = fs.readFileSync(path.join(here, 'fixtures', 'arxiv-sample.html'), 'utf8');
const ID = '1706.03762';
const TWICE = 'Most shelves outlive the papers they were built to hold.';

setTimeout(() => { console.log('\nFAILED: did not finish within 4 minutes'); process.exit(1); }, 4 * 60 * 1000).unref();

let failures = 0;
function check(name, cond, detail = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && detail ? `  — ${detail}` : ''}`);
  if (!cond) failures++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, { timeout = 8000, every = 100 } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    let v = null;
    try { v = await fn(); } catch {}
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(every);
  }
}

// ---- servers -------------------------------------------------------------------------

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.map': 'application/json', '.png': 'image/png' };
function listen(handler) {
  const sockets = new Set();
  const server = http.createServer(handler);
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  return new Promise((resolve) => server.listen(0, 'localhost', () => resolve({
    origin: `http://localhost:${server.address().port}`,
    close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
  })));
}

const app = await listen((req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const file = path.normalize(path.join(ROOT, p));
  if (!(p.startsWith('/papershelf/') || p.startsWith('/tests/')) || !file.startsWith(ROOT + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404).end('not found');
    return;
  }
  res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' }).end(fs.readFileSync(file));
});

// The stand-in for arxiv.org.
/** A plain w × h picture in one colour, as PNG. */
function png(w, h, [r, g, b]) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const x of buf) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3).map((_, i) => [r, g, b][i % 3])]);
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const PNG = png(300, 200, [205, 214, 230]);
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 200"><rect width="300" height="200" fill="#dde"/><script>parent.__pwned = true</script></svg>';
const arxiv = { log: [], down: false, edition: 1 };
const shell = (body) => `<!doctype html><html lang="en"><head><title>x</title></head><body><div class="ltx_page_main"><div class="ltx_page_content">${body}</div></div></body></html>`;
const mock = await listen((req, res) => {
  const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  arxiv.log.push(p);
  const cors = { 'access-control-allow-origin': '*', 'cache-control': 'no-store' };
  const page = (status, body) => res.writeHead(status, { ...cors, 'content-type': 'text/html; charset=utf-8' }).end(body);
  // Like arxiv.org: only a page that exists may be read from another origin. Its 404 carries no CORS header.
  const closed = (status, body) => res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(body);
  if (arxiv.down) return page(500, 'down');
  if (p === `/html/${ID}`) return page(200, arxiv.edition === 1 ? FIXTURE : FIXTURE.replace('forty-two unread preprints', 'forty-three unread preprints'));
  if (p === '/html/2401.00002') return page(200, '<!doctype html><title>Sorry</title><p>No HTML for this paper.</p>');
  if (p === '/html/2401.00003') return page(200, shell('<article class="ltx_document"><div class="ltx_para"><p class="ltx_p">See pages 1-last of <a href="https://main.pdf">main.pdf</a></p></div></article>'));
  if (p === '/html/2401.00005') return page(500, 'boom');
  if (p === '/html/2401.00006') return res.writeHead(200, { ...cors, 'content-type': 'application/pdf' }).end('%PDF-1.4');
  if (/^\/html\/1706\.03762v7\/figures\/[\w-]+\.png$/.test(p)) return res.writeHead(200, { ...cors, 'content-type': 'image/png' }).end(PNG);
  if (/^\/html\/1706\.03762v7\/figures\/[\w-]+\.svg$/.test(p)) return res.writeHead(200, { ...cors, 'content-type': 'image/svg+xml' }).end(SVG);
  if (p === '/html/2401.00404') return page(404, '<!doctype html><title>404</title><h1>No HTML for this paper</h1>'); // a 404 we are allowed to read
  return closed(404, '<!doctype html><title>404</title><h1>No HTML for this paper</h1>');
});
const BASE = `${mock.origin}/html`;

// ---- browser -------------------------------------------------------------------------

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'papershelf-article-'));
const browser = await puppeteer.launch({
  executablePath: CHROME, headless: true, pipe: true, userDataDir: profile,
  defaultViewport: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  args: ['--no-first-run', '--no-default-browser-check'],
});
process.on('exit', () => {
  try { browser.process()?.kill('SIGKILL'); } catch {}
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
});

const page = await browser.newPage();
const pageErrors = [];
const requests = [];
page.on('pageerror', (e) => pageErrors.push(e.message));
page.on('request', (r) => requests.push(r.url()));
await page.evaluateOnNewDocument(() => {
  window.__rejections = [];
  addEventListener('unhandledrejection', (e) => window.__rejections.push(String(e.reason?.message || e.reason)));
});
await page.goto(`${app.origin}/tests/article-preview.html?base=${encodeURIComponent(BASE)}`);
await page.waitForFunction(() => window.preview && window.arxivhtml);

// ---- parseArticle: the made-up page, cleaned -------------------------------------------

const parsed = await page.evaluate((html, url) => {
  const { parseArticle } = window.arxivhtml;
  const t0 = performance.now();
  const { article, sections } = parseArticle(html, url);
  const ms = Math.round(performance.now() - t0);
  const detached = !article.isConnected && article.ownerDocument === document;
  document.getElementById('reading').replaceChildren(article);
  window.article = article;
  const all = [...article.querySelectorAll('*')];
  const attrs = all.flatMap((el) => [...el.attributes].map((a) => [el.localName, a.name, a.value]));
  return {
    ms, detached, sections,
    tag: article.localName, cls: article.className, lang: article.lang,
    forbidden: all.filter((el) => /^(script|style|link|iframe|object|embed|form|input|button|select|textarea|meta|base|video|audio|source|dialog|details|summary|mark|nav|header|footer|animate|set|use|image|annotation|annotation-xml|semantics|template)$/i.test(el.localName)).map((el) => el.localName),
    handlers: attrs.filter(([, n]) => /^on/i.test(n)).map(([t, n]) => `${t}[${n}]`),
    scheme: attrs.filter(([, , v]) => /(?:java|vb)script\s*:|data\s*:/i.test(v.replace(/\s+/g, ''))).map(([t, n, v]) => `${t}[${n}=${v.slice(0, 40)}]`),
    styles: attrs.filter(([, n]) => n === 'style').map(([, , v]) => v),
    foreign: attrs.filter(([, , v]) => /tracker\.invalid|evil\.invalid|insecure\.invalid/.test(v)).map(([t, n]) => `${t}[${n}]`),
    oddAttrs: [...new Set(attrs.filter(([t, n]) => /^(srcset|background|poster|action|formaction|name|hidden|autofocus|download|ping)$/.test(n) || n.startsWith('data-') || (n === 'target' && t !== 'a')).map(([t, n]) => `${t}[${n}]`))],
    classes: [...new Set(all.flatMap((el) => [...el.classList]))].filter((c) => !/^(ltx_|ps-)/.test(c)),
    ids: all.filter((el) => el.id && !el.id.startsWith('ax-')).map((el) => el.id),
    hostIds: ['title', 'reading', 'viewer'].map((id) => document.querySelectorAll(`#${id}`).length),
    text: article.textContent,
    links: [...article.querySelectorAll('a[href]')].map((a) => ({ href: a.getAttribute('href'), target: a.getAttribute('target'), rel: a.getAttribute('rel'), cite: !!a.closest('.ltx_cite'), found: a.getAttribute('href').startsWith('#') ? !!article.querySelector(`[id="${a.getAttribute('href').slice(1)}"]`) : null })),
    deadLinks: article.querySelectorAll('a:not([href])').length,
    imgs: [...article.querySelectorAll('img')].map((i) => ({ src: i.getAttribute('src'), loading: i.getAttribute('loading'), decoding: i.getAttribute('decoding'), cors: i.getAttribute('crossorigin'), ref: i.getAttribute('referrerpolicy'), w: i.getAttribute('width'), h: i.getAttribute('height'), style: i.getAttribute('style') || '' })),
    math: article.querySelectorAll('math').length,
    alttext: article.querySelector('math')?.getAttribute('alttext'),
    clip: article.querySelector('svg [clip-path]')?.getAttribute('clip-path'),
    clipTarget: !!article.querySelector('svg clipPath[id="ax-pgfcp1"]'),
    foLabel: article.querySelector('svg foreignObject .ltx_foreignobject_content')?.textContent,
    notes: [...article.querySelectorAll('.ltx_note')].map((n) => ({ tab: n.getAttribute('tabindex'), cls: n.className })),
    scrollers: { eqn: article.querySelectorAll('.ps-scroll.ps-eqn > table').length, table: article.querySelectorAll('.ps-scroll.ps-table > table').length },
    rulesBeforeIntro: [...article.querySelectorAll('.ltx_rule')].filter((r) => r.compareDocumentPosition(article.querySelector('[id="ax-S1"]')) & Node.DOCUMENT_POSITION_FOLLOWING).length,
  };
}, FIXTURE, `${BASE}/${ID}`);

check('parseArticle gives a detached <article class="ps-article"> of the page', parsed.detached && parsed.tag === 'article' && parsed.cls === 'ps-article' && parsed.lang === 'en', JSON.stringify([parsed.detached, parsed.tag, parsed.cls, parsed.lang]));
await sleep(600); // time for anything that could run to run
const ran = () => page.evaluate(() => (window.__pwned ? `ran: ${window.__pwnedBy}` : ''));
check('no script from the page ran', !(await ran()), await ran());
check('no script, style, frame, form, control or media element is left', parsed.forbidden.length === 0, parsed.forbidden.join(' '));
check('no on* attribute is left', parsed.handlers.length === 0, parsed.handlers.join(' '));
check('no javascript: or data: address is left', parsed.scheme.length === 0, parsed.scheme.join(' '));
check('nothing points at another site except links', parsed.foreign.length === 0, parsed.foreign.join(' '));
check('no attribute that loads, submits or names something is left', parsed.oddAttrs.length === 0, parsed.oddAttrs.join(' '));
const badStyle = parsed.styles.filter((s) => /position|url|transform|z-index|expression|\\|@|!|var\(/i.test(s) || !/^(?:[\w-]+:[#\w.%\s/-]+(?:;|$))+$/.test(s));
check('inline styles are down to plain, harmless declarations', badStyle.length === 0 && parsed.styles.length > 5, badStyle.join(' | '));
check('the box that asked to cover the screen is an ordinary block', await page.evaluate(() => {
  const box = window.article.querySelector('[id="ax-viewer"]');
  const cs = getComputedStyle(box);
  return cs.position === 'static' && cs.transform === 'none' && cs.backgroundImage === 'none' && box.getBoundingClientRect().height < 200;
}));
check('page furniture and removed content left no text behind', !/CHROME-MARKER|FORM-MARKER|FRAME-MARKER|OBJECT-MARKER|VIDEO-MARKER|TRACKER-MARKER|__pwned|display: none|thanks:|Affiliation:|Email:|⬇/.test(parsed.text), (parsed.text.match(/[A-Z]+-MARKER|__pwned|thanks:|Affiliation:|Email:|⬇/) || [''])[0]);
check('TeX annotations are dropped, alttext is kept', !parsed.text.includes('\\frac') && parsed.math >= 12 && parsed.alttext === 'i', `${parsed.math} ${parsed.alttext}`);
check('the paper cannot bring its own class names or pose as a highlight', parsed.classes.length === 0, parsed.classes.join(' '));
check('every id is prefixed with ax-', parsed.ids.length === 0, parsed.ids.join(' '));
check('ids of the host page are not taken (title, reading, viewer)', parsed.hostIds.join() === '0,1,0', parsed.hostIds.join());

const inPage = parsed.links.filter((l) => l.href.startsWith('#'));
const outside = parsed.links.filter((l) => !l.href.startsWith('#'));
check('in-page links are rewritten and each has its target', inPage.length === 11 && inPage.every((l) => l.href.startsWith('#ax-') && l.found && !l.target), `${inPage.length}: ${JSON.stringify(inPage.filter((l) => !l.found || l.target))}`);
check('citations link to the bibliography', inPage.filter((l) => l.cite).map((l) => l.href).join() === '#ax-bib.bib1,#ax-bib.bib2,#ax-bib.bib3');
check('a full address of the same page becomes an in-page link', inPage.some((l) => l.href === '#ax-S3' && !l.cite));
check('links to sections, figures and equations are there besides citations', ['#ax-S2', '#ax-S2.F1', '#ax-S2.E1', '#ax-S3.T1'].every((h) => inPage.some((l) => l.href === h && !l.cite)));
check('outside links are http(s) and open in a new tab without opener or referrer', outside.length >= 4 && outside.every((l) => /^https:\/\/example\.org\//.test(l.href) && l.target === '_blank' && l.rel === 'noopener noreferrer'), JSON.stringify(outside));
check('links that were javascript:, data: or mailto: have no address any more', parsed.deadLinks === 6, String(parsed.deadLinks));

const figs = parsed.imgs.map((i) => i.src.replace(mock.origin, ''));
check('image addresses are absolute, on the site the page came from', parsed.imgs.every((i) => i.src.startsWith(`${mock.origin}/html/`)) && ['/html/1706.03762v7/figures/shelf-flow.png', '/html/1706.03762v7/figures/panel-a.png', '/html/1706.03762v7/figures/panel-b.svg'].every((f) => figs.includes(f)), figs.join(' '));
check('images are lazy, anonymous and send no referrer', parsed.imgs.every((i) => i.loading === 'lazy' && i.decoding === 'async' && i.cors === 'anonymous' && i.ref === 'no-referrer'));
check('an image keeps its shape but not a width that would overflow', parsed.imgs.every((i) => !/(?:^|;)(?:width|height):/.test(i.style)) && parsed.imgs.some((i) => i.w === '598' && i.h === '336' && /aspect-ratio/.test(i.style)), JSON.stringify(parsed.imgs.map((i) => [i.w, i.h, i.style])));
check('a picture drawn in the paper keeps its label and its clip path', parsed.foLabel === 'revisit score' && parsed.clip === 'url(#ax-pgfcp1)' && parsed.clipTarget, `${parsed.foLabel} ${parsed.clip}`);

const want = [
  ['ax-abstract1', 1, 'Abstract'], ['ax-S1', 1, '1 Introduction'], ['ax-S2', 1, '2 Method'], ['ax-S2.SS1', 2, '2.1 Reading sessions'],
  ['ax-S2.SS2', 2, '2.2 Scoring'], ['ax-S3', 1, '3 Results'], ['ax-S4', 1, '4 Discussion'], ['ax-S5', 1, '5 Conclusion'],
  ['ax-A1', 1, 'Appendix A The reading log'], ['ax-bib', 1, 'References'],
];
check('the sections list is right', JSON.stringify(parsed.sections.map((s) => [s.id, s.level, s.title])) === JSON.stringify(want), JSON.stringify(parsed.sections));
check('the text of the paper is all there', ['A personal library grows one saved paper at a time', 'fewer than one in fifty ever did', 'It only needs to notice the door opening twice.', 'Halvard Brix and Oona Castellane', 'merge sessions closer together', '"reader":'].every((t) => parsed.text.includes(t)) && parsed.text.split(TWICE).length === 3);
check('tables and display equations each sit in a box that scrolls', parsed.scrollers.eqn === 3 && parsed.scrollers.table === 3, JSON.stringify(parsed.scrollers));
check('the stray rules of the title block are not shown', parsed.rulesBeforeIntro === 0, String(parsed.rulesBeforeIntro));
check('footnotes can take focus; a note without a mark to tap cannot', parsed.notes.filter((n) => n.tab === '0').length === 2 && parsed.notes.length === 2, JSON.stringify(parsed.notes));
console.log(`      (cleaned in ${parsed.ms} ms)`);

// ---- article.css at phone width --------------------------------------------------------

const layout = async () => page.evaluate(() => {
  const reading = document.getElementById('reading');
  const a = window.article;
  const box = (sel) => { const el = a.querySelector(sel); return el ? [el.scrollWidth, el.clientWidth] : null; };
  const gap = a.querySelector('[id="ax-S1"] > .ltx_title').getBoundingClientRect().top - a.querySelector('.ltx_abstract').getBoundingClientRect().bottom;
  return {
    page: [document.scrollingElement.scrollWidth, innerWidth], reading: [reading.scrollWidth, reading.clientWidth],
    table: box('[id="ax-S3.T1"] .ps-table'), eqn: box('.ps-eqn:has([id="ax-S3.E4"])'), para: box('[id="ax-S3.p1.1"]'), scaled: box('.ltx_transformed_outer'),
    gap: Math.round(gap), size: parseFloat(getComputedStyle(a.querySelector('p')).fontSize), column: Math.round(a.getBoundingClientRect().width),
  };
});
for (const [w, size] of [[390, 18], [360, 18], [430, 18], [390, 24]]) {
  await page.setViewport({ width: w, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await page.evaluate((s) => document.documentElement.style.setProperty('--article-size', `${s}px`), size);
  await sleep(150);
  const l = await layout();
  check(`at ${w}px (text ${size}px) nothing scrolls sideways but the wide things themselves`,
    l.page[0] <= l.page[1] && l.reading[0] <= l.reading[1] && l.table[0] > l.table[1] && l.eqn[0] > l.eqn[1] && l.para[0] > l.para[1] && l.size === size, JSON.stringify(l));
  if (w === 390 && size === 18) {
    check('the scaled table shows at natural size inside the column', l.scaled && l.scaled[1] <= 390, JSON.stringify(l.scaled));
    check('no empty gap is left where the title-block rules were', l.gap < 60, `${l.gap}px between abstract and introduction`);
  }
}
// The same article in the normal flow of a page (no scrolling box around it).
await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
const flow = await page.evaluate(() => {
  document.documentElement.style.setProperty('--article-size', '18px');
  document.documentElement.style.overflow = 'visible';
  document.body.style.cssText = 'display:block;height:auto;overflow:visible';
  const reading = document.getElementById('reading');
  reading.style.cssText = 'overflow:visible;flex:none';
  const out = [document.scrollingElement.scrollWidth, innerWidth, document.scrollingElement.scrollHeight > 3000];
  document.documentElement.style.overflow = '';
  document.body.style.cssText = '';
  reading.style.cssText = '';
  return out;
});
check('at 390px the page itself is no wider than the screen', flow[0] <= flow[1] && flow[2], JSON.stringify(flow));

const wide = await (async () => {
  await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 2, isMobile: true, hasTouch: true }); // (changing isMobile would reload the page)
  await sleep(150);
  const r = await page.evaluate(() => { const a = window.article; const cs = getComputedStyle(a); const b = a.getBoundingClientRect(); return { text: Math.round(b.width - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight)), left: Math.round(b.left), right: Math.round(innerWidth - b.right) }; });
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  return r;
})();
check('on a wide screen the text column is about 720px, centred', wide.text >= 700 && wide.text <= 740 && Math.abs(wide.left - wide.right) <= 16, JSON.stringify(wide));

const note = await page.evaluate(async () => {
  const n = window.article.querySelector('[id="ax-footnote1"]');
  const outer = n.querySelector('.ltx_note_outer');
  n.scrollIntoView({ block: 'center' });
  const before = getComputedStyle(outer).display;
  n.focus();
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const b = outer.getBoundingClientRect();
  const open = { display: getComputedStyle(outer).display, left: Math.round(b.left), right: Math.round(b.right), h: Math.round(b.height), text: outer.textContent.replace(/\s+/g, ' ').trim().slice(0, 50) };
  n.blur();
  return { before, open, after: getComputedStyle(outer).display, w: innerWidth };
});
check('a footnote is closed until its mark takes focus, then opens inside the screen', note.before === 'none' && note.open.display === 'block' && note.open.left >= 0 && note.open.right <= note.w && note.open.h > 20 && note.after === 'none' && /^1\s*Volunteers could delete/.test(note.open.text), JSON.stringify(note));

const dark = await page.evaluate(() => {
  document.documentElement.dataset.theme = 'dark';
  const a = window.article;
  const out = { img: getComputedStyle(a.querySelector('img')).backgroundColor, text: getComputedStyle(a.querySelector('p')).color, math: getComputedStyle(a.querySelector('math')).color, svg: getComputedStyle(a.querySelector('svg.ltx_picture')).backgroundColor, link: getComputedStyle(a.querySelector('a[href]')).color };
  document.documentElement.dataset.theme = 'light';
  return out;
});
check('in the dark theme text and math take the theme colour, figures keep a white ground', dark.img === 'rgb(255, 255, 255)' && dark.svg === 'rgb(255, 255, 255)' && dark.text === 'rgb(217, 212, 203)' && dark.math === dark.text && dark.link === 'rgb(232, 146, 106)', JSON.stringify(dark));

// ---- loadArticle against the stand-in for arXiv ----------------------------------------

const call = (fn, ...args) => page.evaluate(async (name, a) => {
  try {
    const r = await window.arxivhtml[name](...a);
    if (r?.article) {
      window.article = r.article;
      document.getElementById('reading').replaceChildren(r.article);
      return { ok: true, url: r.url, sections: r.sections.length, text: r.article.textContent.includes('forty-two') ? 1 : r.article.textContent.includes('forty-three') ? 2 : 0 };
    }
    return { ok: true, ...r };
  } catch (e) {
    return { ok: false, name: e.name, reason: e.reason, isError: e instanceof window.arxivhtml.NoReadingViewError, message: e.message };
  }
}, fn, args);
const kept = (id) => page.evaluate(async (i) => {
  const res = await (await caches.open('papershelf-reading-v1')).match(window.arxivhtml.htmlUrl(i));
  return res ? { type: res.headers.get('content-type'), url: res.headers.get('x-papershelf-url'), edition: (await res.text()).includes('forty-three') ? 2 : 1 } : null;
}, id);
const none = (r) => !r.ok && r.name === 'NoReadingViewError' && r.isError && r.reason === 'none';
const offline = (r) => !r.ok && r.name === 'NoReadingViewError' && r.isError && r.reason === 'offline';

const urls = await page.evaluate((base) => {
  const { htmlUrl } = window.arxivhtml;
  const mine = localStorage.getItem('ps-arxiv-html-base');
  const withBase = [htmlUrl('1706.03762'), htmlUrl('arXiv:1706.03762v3')];
  localStorage.removeItem('ps-arxiv-html-base');
  const plain = [htmlUrl('1706.03762'), htmlUrl('arXiv:2310.06825v2'), htmlUrl(' hep-th/9711200 ')];
  localStorage.setItem('ps-arxiv-html-base', mine);
  return { withBase, plain, base };
}, BASE);
check('htmlUrl: arxiv.org/html by default, "arXiv:" stripped, a version kept, the base can be changed',
  urls.plain.join() === 'https://arxiv.org/html/1706.03762,https://arxiv.org/html/2310.06825v2,https://arxiv.org/html/hep-th/9711200' && urls.withBase.join() === `${BASE}/1706.03762,${BASE}/1706.03762v3`, JSON.stringify(urls));

let mark = arxiv.log.length;
const first = await call('loadArticle', ID);
check('loadArticle fetches the page across origins and returns the article, its address and its sections', first.ok && first.url === `${BASE}/${ID}` && first.sections === 10 && first.text === 1 && arxiv.log.slice(mark).includes(`/html/${ID}`), JSON.stringify(first));
const stored = await until(() => kept(ID));
check('the page is kept for offline reading under its request address', !!stored && /text\/html/.test(stored.type) && stored.url === `${BASE}/${ID}`, JSON.stringify(stored));

// Figures really load (lazily, anonymously) from the other origin.
const loaded = await until(async () => page.evaluate(() => {
  const img = window.article.querySelector('figure img');
  img.scrollIntoView({ block: 'center' });
  return img.complete && img.naturalWidth > 0;
}));
check('a figure loads once it is scrolled to', !!loaded && arxiv.log.includes('/html/1706.03762v7/figures/shelf-flow.png'));

mark = arxiv.log.length;
check('a paper without an HTML version (arXiv\'s 404, which another origin may not read): NoReadingViewError, reason "none"', none(await call('loadArticle', '0000.00000')), JSON.stringify(await call('loadArticle', '0000.00000')));
check('the unreadable answer was told apart from "no network" by asking once more without reading', arxiv.log.slice(mark).filter((p) => p === '/html/0000.00000').length >= 2, arxiv.log.slice(mark).join(' '));
check('a 404 that may be read: reason "none"', none(await call('loadArticle', '2401.00404')));
const flight = await page.evaluate(async () => {
  // The browser says it has no network: "offline" straight away, without the extra question.
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false });
  let out;
  try { await window.arxivhtml.loadArticle('0000.00001'); out = 'resolved'; } catch (e) { out = `${e.name}:${e.reason}`; }
  delete navigator.onLine;
  return { out, online: navigator.onLine };
});
check('when the browser reports no network, an unreadable answer counts as "offline"', flight.out === 'NoReadingViewError:offline' && flight.online === true && arxiv.log.filter((p) => p === '/html/0000.00001').length === 1, JSON.stringify(flight));
check('a page that holds no article: reason "none"', none(await call('loadArticle', '2401.00002')));
check('an article that is an empty shell: reason "none"', none(await call('loadArticle', '2401.00003')));
check('an answer that is not HTML: reason "none"', none(await call('loadArticle', '2401.00006')));
check('a server error (500): reason "offline"', offline(await call('loadArticle', '2401.00005')));
const notKept = await Promise.all(['0000.00000', '0000.00001', '2401.00404', '2401.00002', '2401.00003', '2401.00005', '2401.00006'].map(kept));
check('none of those answers is kept', notKept.every((k) => k === null), JSON.stringify(notKept));
const aborted = await page.evaluate(async () => {
  const c = new AbortController();
  c.abort();
  try { await window.arxivhtml.loadArticle('2401.00009', { signal: c.signal }); return 'resolved'; } catch (e) { return e.name; }
});
check('a call that was cancelled rejects with AbortError, not with a missing reading view', aborted === 'AbortError', aborted);

// A copy on the device: shown at once, refreshed behind the scenes.
arxiv.down = true;
const whileDown = await call('loadArticle', ID);
check('with the server answering 500, a paper opened before still opens (from the kept copy)', whileDown.ok && whileDown.sections === 10 && whileDown.url === `${BASE}/${ID}`, JSON.stringify(whileDown));
await sleep(400);
check('the failed refresh left the kept copy alone', (await kept(ID))?.edition === 1);
arxiv.down = false;
arxiv.edition = 2;
mark = arxiv.log.length;
const stale = await call('loadArticle', ID);
check('a kept copy is returned at once, even when arXiv has a newer page', stale.ok && stale.text === 1, JSON.stringify(stale));
const refreshed = await until(async () => (await kept(ID))?.edition === 2);
check('and is refreshed in the background', !!refreshed && arxiv.log.slice(mark).includes(`/html/${ID}`));
const fresh = await call('loadArticle', ID);
check('so the next opening shows the newer page', fresh.ok && fresh.text === 2, JSON.stringify(fresh));

// prefetchArticle: the page from the network, kept, plus every figure.
await page.evaluate(async (id) => { await (await caches.open('papershelf-reading-v1')).delete(window.arxivhtml.htmlUrl(id)); }, ID);
arxiv.edition = 1;
mark = arxiv.log.length;
const pre = await call('prefetchArticle', ID);
const asked = arxiv.log.slice(mark);
check('prefetchArticle fetches the page and each figure once', pre.ok && pre.images === 3 && pre.total === 4 && pre.failed === 1 && asked.filter((p) => p === `/html/${ID}`).length === 1
  && ['shelf-flow.png', 'panel-a.png', 'panel-b.svg'].every((f) => asked.filter((p) => p.endsWith(f)).length === 1), `${JSON.stringify(pre)} ${asked.join(' ')}`);
check('and keeps the page', pre.stored === true && (await kept(ID))?.edition === 1);
arxiv.edition = 2;
mark = arxiv.log.length;
const again = await call('prefetchArticle', ID);
check('prefetchArticle goes to the network even when a copy is kept, and replaces it', again.ok && arxiv.log.slice(mark).includes(`/html/${ID}`) && (await kept(ID))?.edition === 2, JSON.stringify(again));
check('prefetchArticle reports a missing reading view like loadArticle', none(await call('prefetchArticle', '0000.00000')));

// arXiv gone altogether.
await mock.close();
const gone = await call('loadArticle', ID);
check('with the server unreachable, the kept paper still opens', gone.ok && gone.sections === 10 && gone.text === 2, JSON.stringify(gone));
check('with the server unreachable, a paper never opened: reason "offline"', offline(await call('loadArticle', '2401.00001')));
check('and so does prefetchArticle', offline(await call('prefetchArticle', '2401.00001')));
const noCache = await page.evaluate(async (id) => {
  // Where Cache Storage is missing or refuses, everything behaves as if it were not there.
  const real = Object.getOwnPropertyDescriptor(window, 'caches') || Object.getOwnPropertyDescriptor(Object.getPrototypeOf(window), 'caches');
  Object.defineProperty(window, 'caches', { configurable: true, get() { throw new DOMException('denied', 'SecurityError'); } });
  let out;
  try { await window.arxivhtml.loadArticle(id); out = 'resolved'; } catch (e) { out = `${e.name}:${e.reason}`; }
  if (real) Object.defineProperty(window, 'caches', real); else delete window.caches;
  return out;
}, ID);
check('without Cache Storage nothing breaks: the load goes to the network (here: offline)', noCache === 'NoReadingViewError:offline', noCache);

// ---- nothing escaped -------------------------------------------------------------------

await sleep(500);
check('still no script from the page has run', !(await ran()), await ran());
const elsewhere = [...new Set(requests.filter((u) => !u.startsWith(app.origin) && !u.startsWith(mock.origin) && !u.startsWith('data:') && !u.startsWith('blob:')))];
check('the page asked for nothing outside the two test servers', elsewhere.length === 0, elsewhere.join(' '));
const rejections = await page.evaluate(() => window.__rejections);
check('no page error and no unhandled rejection', pageErrors.length === 0 && rejections.length === 0, [...pageErrors, ...rejections].join(' | '));

await browser.close();
await app.close();
console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
