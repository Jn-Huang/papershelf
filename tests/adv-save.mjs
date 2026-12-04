// Attacks on one-click save (background.js, lib/ingest.js, lib/scrape.js, lib/meta.js):
// pages whose meta tags lie, PDF links that lead somewhere else, answers that are not
// what their content type says, answers that never end, two tabs saving at once.
//
// Every page and PDF comes from servers started here. The pages give a title and no DOI
// or arXiv id, so the pipeline has no reason to ask arXiv or Crossref about them.
import { launch, EXT } from './harness.mjs';
import { check, finding, finish, sleep, until, within, serve } from './adv-lib.mjs';

/** A one-page PDF without text (nothing a title could be guessed from). */
function pdf(seed = 0) {
  const objs = ['<</Type/Catalog/Pages 2 0 R>>', '<</Type/Pages/Kids[3 0 R]/Count 1>>', `<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${200 + seed} 200]>>`];
  let out = '%PDF-1.4\n';
  const at = [];
  objs.forEach((o, i) => { at.push(out.length); out += `${i + 1} 0 obj${o}endobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}trailer<</Root 1 0 R/Size ${objs.length + 1}>>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out);
}
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const paperPage = ({ title, authors = ['Ada Lovelace'], pdfUrl = '', extra = '', body = '' }) => `<!doctype html><html><head><title>t</title>
<meta name="citation_title" content="${esc(title)}">${authors.map((a) => `<meta name="citation_author" content="${esc(a)}">`).join('')}
<meta name="citation_publication_date" content="2021/03/04">${pdfUrl ? `<meta name="citation_pdf_url" content="${esc(pdfUrl)}">` : ''}${extra}</head><body>${body}</body></html>`;

const pages = new Map(); // path -> html
let seenCookie = null;
const hanging = new Set();
// A second site: holds a "private" PDF behind a cookie.
const other = await serve((req, res, url) => {
  if (url.pathname === '/login') { res.writeHead(200, { 'Set-Cookie': 'session=secret; Path=/', 'Content-Type': 'text/html' }); return res.end('ok'); }
  if (url.pathname === '/private.pdf') { seenCookie = req.headers.cookie || ''; res.writeHead(200, { 'Content-Type': 'application/pdf' }); return res.end(pdf(50)); }
  res.writeHead(404); res.end();
});
const otherOrigin = other.origin.replace('127.0.0.1', 'localhost');
const site = await serve((req, res, url) => {
  const p = url.pathname;
  if (pages.has(p)) { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(pages.get(p)); }
  if (p === '/pdf/ok') { res.writeHead(200, { 'Content-Type': 'application/pdf' }); return res.end(pdf(Number(url.searchParams.get('n')) || 0)); }
  if (p === '/pdf/html') { res.writeHead(200, { 'Content-Type': 'application/pdf' }); return res.end('<!doctype html><html><body>Please sign in to read this paper.</body></html>'); }
  if (p === '/pdf/as-html') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(pdf(7)); }
  if (p === '/pdf/as-download') { res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="../../x.exe"' }); return res.end(pdf(8)); }
  if (p === '/pdf/500') { res.writeHead(500); return res.end('no'); }
  if (p === '/pdf/empty') { res.writeHead(200, { 'Content-Type': 'application/pdf' }); return res.end(); }
  if (p === '/pdf/loop') { res.writeHead(302, { Location: '/pdf/loop' }); return res.end(); }
  if (p === '/pdf/hop') { res.writeHead(302, { Location: '/pdf/ok?n=9' }); return res.end(); }
  if (p === '/pdf/to-file') { res.writeHead(302, { Location: 'file:///etc/passwd' }); return res.end(); }
  if (p === '/pdf/cut') { res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': '500000' }); res.write(pdf(3)); return setTimeout(() => res.destroy(), 200); }
  if (p === '/pdf/never') { res.writeHead(200, { 'Content-Type': 'application/pdf' }); res.write('%PDF-1.4\n'); const t = setInterval(() => res.write(' '), 1000); hanging.add(t); return res.on('close', () => clearInterval(t)); }
  res.writeHead(404); res.end('not here');
});

const browser = await launch();
const extId = await browser.installExtension(EXT);
const base = `chrome-extension://${extId}`;
await sleep(1200);
const pageErrors = [];
const lib = await browser.newPage();
lib.on('pageerror', (e) => pageErrors.push(e.message));
await lib.goto(`${base}/library/library.html`);
await lib.waitForSelector('#heading h1', { timeout: 15000 });
await lib.evaluate(async () => {
  const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('Papers', { create: true });
  window.showDirectoryPicker = async () => dir;
  await (await import('../lib/files.js')).pickFolder();
});

let seq = 0;
/** Opens a page of the hostile site in a tab. → { tab, url } */
async function open(html, { path = `/paper/${++seq}`, origin = site.origin } = {}) {
  if (html != null) pages.set(path, html);
  const tab = await browser.newPage();
  await tab.goto(`${origin}${path}`, { waitUntil: 'domcontentloaded' }).catch(() => {});
  return { tab, url: `${origin}${path}` };
}
/** What the toolbar button does for that tab. */
const save = (url) => lib.evaluate(async (u) => {
  const [t] = await chrome.tabs.query({ url: u.split('?')[0].replace(/#.*/, '') + '*' });
  if (!t) return { ok: false, error: 'test: tab not found' };
  return chrome.runtime.sendMessage({ target: 'background', type: 'save-tab', tabId: t.id });
}, url);
async function saveNew(html, opts) { const { tab, url } = await open(html, opts); const r = await within(save(url), 30000); await tab.close().catch(() => {}); return r; }
const state = () => lib.evaluate(async () => {
  const db = await import('../lib/db.js');
  const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('Papers');
  const names = [];
  for await (const [n] of dir.entries()) names.push(n);
  return { papers: await db.listPapers(), names: names.sort() };
});
const brief = (r) => (r === '__timeout__' ? 'no answer' : `${r?.ok ? r.status : `error: ${r?.error}`}${r?.note ? ` (${r.note})` : ''}`);

// --- baseline ------------------------------------------------------------------------------------
{
  const r = await saveNew(paperPage({ title: 'An Honest Paper', pdfUrl: `${site.origin}/pdf/ok?n=1` }));
  const s = await state();
  check('baseline: a page with honest meta tags is saved with its PDF', r.ok && r.status === 'saved' && s.names.includes('Lovelace 2021 - An Honest Paper.pdf'), `${brief(r)}; ${s.names.join(', ')}`);
}

// --- meta tags that lie -------------------------------------------------------------------------------
{
  const evilTitle = `..\\..\\..\\/etc/passwd\u0000 <img src=x onerror="window.__xss=1"> ‮fdp.exe ${'A'.repeat(3000)}`;
  const r = await saveNew(paperPage({ title: evilTitle, authors: Array.from({ length: 2000 }, (_, i) => `../Author${i} <b>x</b>`), pdfUrl: `${site.origin}/pdf/ok?n=2` }));
  const s = await state();
  const p = r.paper || {};
  check('a title made of path pieces, markup and 3000 letters is saved under a plain file name', r.ok && r.status === 'saved' && /^[^/\\\u0000]+\.pdf$/.test(p.fileName || '') && p.fileName.length <= 150 && !p.fileName.startsWith('.') && s.names.includes(p.fileName), `${brief(r)}; "${(p.fileName || '').slice(0, 80)}"`);
  check('... and 2000 authors are stored as plain strings', Array.isArray(p.authors) && p.authors.every((a) => typeof a === 'string'), `${p.authors?.length}`);
  await lib.reload();
  await lib.waitForSelector('#heading h1', { timeout: 15000 });
  await sleep(800);
  check('the library shows that paper without running its markup', await lib.evaluate(() => !window.__xss && !document.querySelector('img[src="x"]')) && pageErrors.length === 0, pageErrors[0]);

  const big = await saveNew(paperPage({ title: 'A Paper With A Very Long Abstract', extra: `<meta name="citation_abstract" content="${'lorem ipsum '.repeat(200000)}">`, pdfUrl: `${site.origin}/pdf/ok?n=3` }));
  check('a 2 MB abstract does not stop the save', big.ok === true, brief(big));

  // Elements named like the properties the scraper reads replace those properties.
  for (const name of ['URL', 'title', 'contentType', 'querySelectorAll', 'baseURI', 'querySelector']) {
    const r2 = await saveNew(paperPage({ title: `Clobbered ${name}`, pdfUrl: `${site.origin}/pdf/ok?n=${10 + name.length}`, body: `<form name="${name}"><input name="href"></form><img name="${name}">` }));
    check(`a page that replaces document.${name} with an element gets an answer, not a hang (${brief(r2)})`, r2 !== '__timeout__' && typeof r2?.ok === 'boolean');
  }
  check('no page error so far', pageErrors.length === 0, pageErrors[0]);
}

// --- PDF links that lead somewhere else ------------------------------------------------------------------
{
  const inline = `data:application/pdf;base64,${pdf(20).toString('base64')}`;
  const links = {
    'javascript:': 'javascript:window.__xss=1',
    'file:': 'file:///etc/passwd',
    "the extension's own files": `chrome-extension://${extId}/config.js`,
    'chrome:': 'chrome://version/',
    'about:blank': 'about:blank',
    'blob:': 'blob:http://127.0.0.1/0000',
    'a page that says it is a PDF': `${site.origin}/pdf/html`,
    'an empty answer': `${site.origin}/pdf/empty`,
    'a server error': `${site.origin}/pdf/500`,
    'a redirect loop': `${site.origin}/pdf/loop`,
    'a redirect to a file: address': `${site.origin}/pdf/to-file`,
    'an answer cut off halfway': `${site.origin}/pdf/cut`,
    'a server that is not there': 'http://127.0.0.1:9/x.pdf',
  };
  const bad = [];
  for (const [what, link] of Object.entries(links)) {
    const title = `Linked To ${what.replace(/[^a-z ]/gi, '')}`;
    const r = await saveNew(paperPage({ title, pdfUrl: link }));
    const s = await state();
    const p = s.papers.find((x) => x.title === title);
    if (r === '__timeout__' || !r.ok || r.status !== 'metadata-only' || !p || p.fileName) bad.push(`${what}: ${brief(r)}${p?.fileName ? ` file ${p.fileName}` : ''}`);
  }
  check(`a PDF link to ${Object.keys(links).length} things that are not a PDF saves the reference alone, with a note`, bad.length === 0, bad.join(' | '));
  const good = {
    'a PDF sent as text/html': `${site.origin}/pdf/as-html`,
    'a PDF sent as a download named ../../x.exe': `${site.origin}/pdf/as-download`,
    'a PDF behind a redirect': `${site.origin}/pdf/hop`,
    'a PDF inside a data: address': inline,
  };
  const bad2 = [];
  for (const [what, link] of Object.entries(good)) {
    const r = await saveNew(paperPage({ title: `Really ${what.replace(/[^a-z ]/gi, '')}`, pdfUrl: link }));
    if (r === '__timeout__' || !r.ok || r.status !== 'saved' || !/^Lovelace 2021 - Really [a-zA-Z ]+\.pdf$/.test(r.paper.fileName)) bad2.push(`${what}: ${brief(r)} ${r?.paper?.fileName || ''}`);
  }
  check('a real PDF is recognised by its content whatever the answer calls it, and named from the paper', bad2.length === 0, bad2.join(' | '));
  const s = await state();
  finding('F-16', 'the PDF address kept in the record is a web address', s.papers.every((p) => !p.pdfUrl || /^https?:/i.test(p.pdfUrl)), `kept: ${s.papers.filter((p) => p.pdfUrl && !/^https?:/i.test(p.pdfUrl)).map((p) => p.pdfUrl.slice(0, 40)).join(' | ')}`);
  check('only PDFs are in the papers folder', s.names.every((n) => /\.pdf$/.test(n) || n === 'library.json'), s.names.join(', '));

  // A page names a PDF on another site where the reader is signed in.
  const login = await browser.newPage();
  await login.goto(`${otherOrigin}/login`);
  await login.close();
  const r = await saveNew(paperPage({ title: 'Somebody Elses Document', pdfUrl: `${otherOrigin}/private.pdf` }));
  finding('F-17', 'a PDF link to another site is fetched without the reader\'s cookies for that site', !/session=secret/.test(seenCookie || ''), `the other site received "${seenCookie}"; result: ${brief(r)}`);
}

// --- pages that are not what the address says ----------------------------------------------------------------
{
  pages.set('/fake.pdf', '<!doctype html><html><head><title>Sign in</title></head><body>Sign in to continue</body></html>');
  const { tab, url } = await open(null, { path: '/fake.pdf' });
  const r = await within(save(url), 30000);
  await tab.close();
  check('a web page at an address ending in .pdf is refused with a reason', r !== '__timeout__' && r.ok === false && /web page|PDF/.test(r.error || ''), brief(r));
  const r2 = await saveNew('<!doctype html><html><head><title>Nothing</title></head><body>no paper</body></html>');
  check('a page without a paper is refused with a reason', r2.ok === false && /No paper found/.test(r2.error || ''), brief(r2));
  const before = (await state()).papers.length;
  const r3 = await lib.evaluate(() => chrome.runtime.sendMessage({ target: 'background', type: 'save-tab', tabId: 99999999 }));
  const r4 = await lib.evaluate(() => chrome.runtime.sendMessage({ target: 'background', type: 'save-tab', tabId: 'x' }));
  check('a save for a tab that does not exist answers with an error', r3?.ok === false && r4?.ok === false && (await state()).papers.length === before, `${JSON.stringify(r3)} ${JSON.stringify(r4)}`);
}

// --- the same paper from two tabs, and twice from one ------------------------------------------------------------
{
  const html = paperPage({ title: 'Saved Twice At Once', pdfUrl: `${site.origin}/pdf/ok?n=30` });
  const a = await open(html, { path: '/twice/a' });
  const b = await open(html, { path: '/twice/b' });
  const res = await Promise.all([save(a.url), save(b.url), save(a.url)]);
  const s = await state();
  const copies = s.papers.filter((p) => p.title === 'Saved Twice At Once');
  check('the same paper saved from two tabs at the same moment gives one paper and one file', copies.length === 1 && s.names.filter((n) => /Saved Twice At Once/.test(n)).length === 1, `${copies.length} papers, files: ${s.names.filter((n) => /Saved Twice/.test(n)).join(', ')} (${res.map(brief).join(', ')})`);
  await a.tab.close(); await b.tab.close();
}

// --- an answer that never ends --------------------------------------------------------------------------------------
{
  const slow = await open(paperPage({ title: 'The Download That Never Ends', pdfUrl: `${site.origin}/pdf/never` }));
  const started = Date.now();
  const pending = save(slow.url);
  await sleep(1500);
  const quick = await saveNew(paperPage({ title: 'Saved While Another Hangs', pdfUrl: `${site.origin}/pdf/ok?n=40` }));
  check('while one save waits on a server that never finishes, another tab can still save', quick !== '__timeout__' && quick.ok && quick.status === 'saved', brief(quick));
  await slow.tab.close(); // the reader gives up on that tab
  const r = await within(pending, 110000);
  const took = Math.round((Date.now() - started) / 1000);
  check(`the endless download is given up (after ${took} s) and the reference is kept without a PDF`, r !== '__timeout__' && r.ok && r.status === 'metadata-only', brief(r));
  const s = await state();
  check('... leaving no partial file behind', !s.names.some((n) => /Never Ends/.test(n)), s.names.join(', '));
}

check('no page error at the end', pageErrors.length === 0, pageErrors[0]);
const end = await state();
check('every paper with a file has that file in the folder, and every file belongs to a paper', end.papers.filter((p) => p.fileName).every((p) => end.names.includes(p.fileName)) && end.names.filter((n) => /\.pdf$/.test(n)).every((n) => end.papers.some((p) => p.fileName === n)), JSON.stringify(end.names.filter((n) => !end.papers.some((p) => p.fileName === n))));

await browser.close().catch(() => {});
await site.close(); await other.close();
finish();
