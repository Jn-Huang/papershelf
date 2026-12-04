// PDFs that appear in the papers folder from outside (dropped in Finder, written by a
// script) become papers: identified from their contents, registered where they are.
import fs from 'node:fs';
import path from 'node:path';
import { launch, watch, sleep, shot, EXT, OUT } from './harness.mjs';

const fx = path.join(OUT, 'fixtures');
const pdfA = fs.readFileSync(path.join(fx, 'a.pdf')).toString('base64'); // Attention Is All You Need (arXiv 1706.03762)
const pdfB = fs.readFileSync(path.join(fx, 'b.pdf')).toString('base64'); // BERT (arXiv 1810.04805)

let failures = 0;
function check(name, cond, detail = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
  if (!cond) failures++;
}

const browser = await launch();
const extId = await browser.installExtension(EXT);
const base = `chrome-extension://${extId}`;
await sleep(1200);
const lib = watch(await browser.newPage(), 'library');
await lib.goto(`${base}/library/library.html`);
await sleep(600);
const stub = () => { window.showDirectoryPicker = async () => (await navigator.storage.getDirectory()).getDirectoryHandle('Papers', { create: true }); };
await lib.evaluate(stub);
await lib.evaluate(() => [...document.querySelectorAll('#banner button')].find((x) => /Choose folder/.test(x.textContent)).click());
await sleep(2000);

const drop = (name, b64OrText, isText = false) => lib.evaluate(async (n, data, text) => {
  const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('Papers');
  const w = await (await dir.getFileHandle(n, { create: true })).createWritable();
  await w.write(text ? data : Uint8Array.from(atob(data), (c) => c.charCodeAt(0)));
  await w.close();
}, name, b64OrText, isText);
const state = () => lib.evaluate(async () => {
  const db = await import('../lib/db.js');
  const root = await navigator.storage.getDirectory();
  const names = [];
  for await (const [n] of (await root.getDirectoryHandle('Papers')).entries()) names.push(n);
  let mirror = { papers: [] };
  try { mirror = JSON.parse(await (await (await (await root.getDirectoryHandle('Papers')).getFileHandle('library.json')).getFile()).text()); } catch {}
  return { papers: await db.listPapers(), ignored: (await db.kvGet('ignoredFiles')) || [], ft: (await db.allFulltext()).length, names, mirrorPapers: mirror.papers.length };
});
const toastText = () => lib.$eval('#toast', (e) => (e.hidden ? '' : e.textContent));

// files arrive from outside
await drop('Some random download name.pdf', pdfA);
await drop('Devlin et al. 2018 - BERT.pdf', pdfB);
await drop('copy of the bert paper.pdf', pdfB);
await drop('broken.pdf', '%PDF-1.4 this is not really a pdf', true);
await drop('notes.txt', 'not a paper', true);
await drop('.hidden.pdf', pdfA);

// a file that was just written is left alone (it may still be copying)
await lib.reload();
await lib.waitForSelector('#heading h1', { timeout: 15000 });
await sleep(4000);
let st = await state();
check('files still settling are not touched', st.papers.length === 0 && st.ignored.length === 0, `${st.papers.length} papers`);

// …and picked up on its own once they have been quiet for a while
await lib.waitForFunction(() => document.querySelectorAll('.paper').length === 2, { timeout: 60000 });
await lib.waitForFunction(() => /Added \d+ paper/.test(document.querySelector('#toast')?.textContent || ''), { timeout: 30000 }).catch(() => {});
const toast = await toastText();
await sleep(2500);
st = await state();
const att = st.papers.find((p) => /^Attention/.test(p.title));
const bert = st.papers.find((p) => /^BERT/.test(p.title));
check('two papers were added without any click', st.papers.length === 2 && !!att && !!bert, st.papers.map((p) => p.title.slice(0, 30)).join(' | '));
check('toast reports it', /Added 2 papers found in your papers folder/.test(toast), toast);
check('paper identified from the PDF contents', att?.authors[0] === 'Ashish Vaswani' && att.year === 2017 && att.arxivId === '1706.03762' && att.url === 'https://arxiv.org/abs/1706.03762', JSON.stringify({ a: att?.authors?.[0], y: att?.year, u: att?.url }));
check('the file stays where it is, under its own name', att?.fileName === 'Some random download name.pdf' && att.fileLoc === 'folder' && att.pages === 15 && st.names.includes('Some random download name.pdf'), att?.fileName);
check('search text indexed for both', st.ft === 2 && att.indexed && bert.indexed);
check('a second copy of the same paper is not imported', st.papers.filter((p) => /^BERT/.test(p.title)).length === 1 && st.ignored.length === 1 && /bert/i.test(st.ignored[0]), st.ignored.join());
check('the duplicate file itself is left untouched', st.names.includes('copy of the bert paper.pdf') && st.names.includes('Devlin et al. 2018 - BERT.pdf'));
check('broken, hidden and non-PDF files are skipped', st.names.includes('broken.pdf') && st.names.includes('.hidden.pdf') && st.names.includes('notes.txt'));
check('library.json lists the new papers', st.mirrorPapers === 2, String(st.mirrorPapers));
await shot(lib, '60-folder-pickup');

// reopening does not process anything twice
await lib.reload();
await lib.waitForSelector('.paper', { timeout: 15000 });
await sleep(3500);
st = await state();
check('reopening changes nothing', st.papers.length === 2 && st.ignored.length === 1 && !/Added|match/.test(await toastText()), await toastText());

// the adopted paper opens in the reader from its original file name
const reader = watch(await browser.newPage(), 'reader');
await reader.goto(`${base}/reader/reader.html?id=${att.id}`);
check('adopted paper opens in the reader', await reader.waitForSelector('.page .textLayer span', { timeout: 30000 }).then(() => true, () => false));
await reader.close();

// deleting an adopted paper removes its file, and it does not come back
lib.on('dialog', (d) => d.accept());
await lib.bringToFront();
await lib.evaluate(() => [...document.querySelectorAll('.paper')].find((x) => x.textContent.includes('Attention')).click());
await sleep(300);
await lib.click('#details button[title="Delete paper"]');
await sleep(1200);
await lib.reload();
await lib.waitForSelector('.paper', { timeout: 15000 });
await sleep(3500);
st = await state();
check('a deleted paper stays deleted', st.papers.length === 1 && !st.names.includes('Some random download name.pdf'), st.names.join(' | '));

console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
await browser.close();
process.exit(failures ? 1 : 0);
