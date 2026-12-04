// The Ask panel in the real reader: Chrome starts the helper through native messaging,
// the paper's text is prepared, answers stream in and are saved. A stand-in `claude`
// (fake-claude.mjs) plays the model, so nothing here uses the real account.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, watch, sleep, shot, EXT, OUT } from './harness.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'papershelf-ask-e2e-'));
process.on('exit', () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });
const home = path.join(tmp, 'home');
const papersDir = path.join(tmp, 'Papers');
const state = path.join(tmp, 'fake-state');
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(papersDir, { recursive: true });

const fake = path.join(tmp, 'fake-claude.sh');
fs.writeFileSync(fake, `#!/bin/sh\nexec "${process.execPath}" "${path.join(here, 'fake-claude.mjs')}" "$@"\n`);
fs.chmodSync(fake, 0o755);
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ papersDir, claudePath: fake }));
// What install.mjs would write, pointed at the test folders.
const wrapper = path.join(tmp, 'ask-host.sh');
fs.writeFileSync(wrapper, `#!/bin/sh\nexport PAPERSHELF_ASK_HOME="${home}"\nexport FAKE_CLAUDE_STATE="${state}"\nexec "${process.execPath}" "${path.resolve(here, '../host/ask-host.mjs')}"\n`);
fs.chmodSync(wrapper, 0o755);

const browser = await launch();
const extId = await browser.installExtension(EXT);
const base = `chrome-extension://${extId}`;
await sleep(1200);
const profile = browser.process().spawnargs.find((a) => a.startsWith('--user-data-dir=')).slice('--user-data-dir='.length);
const registration = path.join(profile, 'NativeMessagingHosts', 'com.papershelf.ask.json');

let failures = 0;
function check(name, cond, detail = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
  if (!cond) failures++;
}
const calls = () => (fs.existsSync(path.join(state, 'calls.jsonl')) ? fs.readFileSync(path.join(state, 'calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
const text = (page, sel) => page.$eval(sel, (el) => el.innerText).catch(() => '');
const count = (page, sel) => page.$$eval(sel, (els) => els.length);
/** Waits until `n` answers are complete; on a timeout, says what the panel shows instead. */
async function answered(page, n, timeout = 60000) {
  try {
    await page.waitForFunction((want) => document.querySelectorAll('.ask-msg.assistant .ask-tools, .ask-msg.assistant .ask-error').length >= want && !document.querySelector('#ask-send.busy'), { timeout }, n);
  } catch (e) {
    console.log(`-- panel after waiting for answer ${n}:\n${await text(page, '#panel-ask')}\n--`);
    throw e;
  }
}

// --- a paper in the library, kept inside Chrome (no papers folder in this profile) -----------
const lib = watch(await browser.newPage(), 'library');
await lib.goto(`${base}/library/library.html`);
await sleep(800);
await (await lib.$('#file-input')).uploadFile(path.join(OUT, 'fixtures/a.pdf'));
await lib.waitForFunction(() => document.querySelectorAll('.paper').length === 1, { timeout: 90000 });
// Without an arXiv number the text comes from the PDF itself, with no network involved.
const paperId = await lib.evaluate(async () => {
  const db = await import('../lib/db.js');
  const [p] = await db.listPapers();
  await db.updatePaper(p.id, (cur) => { cur.arxivId = ''; });
  return p.id;
});

const reader = watch(await browser.newPage(), 'reader');
reader.on('requestfailed', (r) => console.log(`[reader] request failed: ${r.url()}`));
await reader.goto(`${base}/reader/reader.html?id=${paperId}`);
await reader.waitForSelector('#tab-ask', { timeout: 20000 });
await reader.waitForSelector('#viewer .page .textLayer span', { timeout: 60000 });

check('the reader has an Ask tab next to Highlights and Outline', await reader.$eval('.tabs', (el) => [...el.querySelectorAll('[role="tab"]')].map((t) => t.textContent).join(',')) === 'Highlights,Outline,Ask');
check('Highlights is still the tab shown first', await reader.$eval('#panel-highlights', (el) => !el.hidden) && await reader.$eval('#panel-ask', (el) => el.hidden));

// --- before the helper is registered ---------------------------------------------------------
const widthBefore = await reader.$eval('#side', (el) => el.offsetWidth);
await reader.click('#tab-ask');
await reader.waitForSelector('#panel-ask .ask-card h3', { timeout: 15000 });
await reader.waitForFunction(() => !document.querySelector('#panel-ask .spinner'), { timeout: 15000 });
check('without the helper, the panel explains the one setup step', /Set up the helper/.test(await text(reader, '#panel-ask')) && /node host\/install\.mjs/.test(await text(reader, '#panel-ask')));
check('the Ask tab replaces the other panels and widens the side panel', await reader.$eval('#panel-highlights', (el) => el.hidden) && await reader.$eval('#tab-ask', (el) => el.classList.contains('on'))
  && !(await reader.$eval('#tab-highlights', (el) => el.classList.contains('on'))) && await reader.$eval('#side', (el) => el.offsetWidth) > widthBefore);
check('the highlight export buttons step aside', await reader.$eval('#md-copy', (el) => getComputedStyle(el).display === 'none'));

fs.mkdirSync(path.dirname(registration), { recursive: true });
fs.writeFileSync(registration, JSON.stringify({ name: 'com.papershelf.ask', description: 'test', path: wrapper, type: 'stdio', allowed_origins: [`chrome-extension://${extId}/`] }));
await reader.evaluate(() => [...document.querySelectorAll('#panel-ask button')].find((b) => b.textContent === 'Try again').click());
await reader.waitForSelector('.ask-starter', { timeout: 20000 });
check('once registered, the panel offers starter questions', await count(reader, '.ask-starter') === 4 && /Claude Opus 5\.5/.test(await text(reader, '.ask-empty')));

// --- a first question ---------------------------------------------------------------------------
await reader.type('#ask-input', 'What is the main idea?');
await reader.keyboard.press('Enter');
await reader.waitForSelector('.ask-msg.user', { timeout: 10000 });
await answered(reader, 1);
const answer1 = await text(reader, '.ask-msg.assistant .md-body');
check('the question shows as sent and the box is cleared', (await text(reader, '.ask-msg.user')).trim() === 'What is the main idea?' && await reader.$eval('#ask-input', (el) => el.value) === '');
check('the answer arrives', /Turn 1\. You asked: What is the main idea\?/.test(answer1), answer1.slice(0, 120));
check('the answer is formatted: bold, list, typeset math', await count(reader, '.ask-msg.assistant .md-body strong') === 1 && await count(reader, '.ask-msg.assistant .md-body li') === 2
  && await count(reader, '.ask-msg.assistant .md-body .katex') >= 1);
const paperMd = fs.readFileSync(path.join(home, 'ask', paperId, 'paper.md'), 'utf8');
check('the paper\'s text was read from the PDF and stored by the helper', /--- Page 1 ---/.test(paperMd) && /Attention Is All You Need/.test(paperMd) && /--- Page 15 ---/.test(paperMd), `${paperMd.length} chars`);
const c1 = calls().at(-1);
check('the model was given that text', c1.system.includes('Attention Is All You Need') && c1.system.includes('source="pdf"') && c1.prompt.trim() === 'What is the main idea?');
check('the footer names the model and passes on the usage warning', /Weekly limit of your Claude plan: 90% used/.test(await text(reader, '#ask-foot')));
await shot(reader, '60-ask-answer');

// --- asking about a selected passage -------------------------------------------------------------
await reader.evaluate(() => {
  const spans = [...document.querySelectorAll('#viewer .page[data-page-number="1"] .textLayer span')].filter((s) => s.textContent.trim().length > 20);
  const range = document.createRange();
  range.selectNodeContents(spans[3]);
  getSelection().removeAllRanges();
  getSelection().addRange(range);
});
await reader.waitForSelector('.ask-usesel', { timeout: 5000 });
const picked = await reader.evaluate(() => getSelection().toString().replace(/\s+/g, ' ').trim());
await reader.click('.ask-usesel');
check('a selection in the paper can be attached to the question', (await text(reader, '.ask-quoted')).includes(picked.slice(0, 30)));
await reader.type('#ask-input', 'What does this mean?');
await reader.keyboard.press('Enter');
await answered(reader, 2);
const c2 = calls().at(-1);
check('the passage goes to the model as a quote, in the same session', c2.prompt.includes(`> ${picked}`) && c2.prompt.trim().endsWith('What does this mean?') && c2.args.includes('--resume'));
check('the passage is shown with the question', (await text(reader, '.ask-msg.user .ask-quote')).includes(picked.slice(0, 30)));

// --- typing with an input method, and line breaks ---------------------------------------------
await reader.focus('#ask-input');
await reader.type('#ask-input', '你好');
await reader.$eval('#ask-input', (el) => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true })));
await sleep(300);
check('Enter while an input method is composing does not send', await count(reader, '.ask-msg.user') === 2);
await reader.$eval('#ask-input', (el) => { el.value = ''; });

// --- the conversation is kept --------------------------------------------------------------------
await reader.reload();
await reader.waitForSelector('.ask-msg.assistant .ask-tools', { timeout: 30000 });
check('after reopening the paper, the Ask tab and its conversation are back', await reader.$eval('#tab-ask', (el) => el.classList.contains('on')) && await count(reader, '.ask-msg.user') === 2 && await count(reader, '.ask-msg.assistant') === 2
  && /Turn 2\./.test(await text(reader, '.ask-list')));
const chat = JSON.parse(fs.readFileSync(path.join(home, 'ask', paperId, 'chat.json'), 'utf8'));
check('it is stored on disk as one conversation', chat.threads.length === 1 && chat.threads[0].messages.length === 4);
const transcripts = fs.existsSync(path.join(papersDir, 'Chats')) ? fs.readdirSync(path.join(papersDir, 'Chats')) : [];
check('a readable transcript is in the papers folder', transcripts.length === 1 && /What does this mean\?/.test(fs.readFileSync(path.join(papersDir, 'Chats', transcripts[0]), 'utf8')), transcripts.join(','));

// --- new conversation, stop -----------------------------------------------------------------------
await reader.waitForSelector('.ask-new', { timeout: 10000 });
await reader.click('.ask-new');
await reader.type('#ask-input', 'SLOW answer please');
await reader.keyboard.press('Enter');
await reader.waitForFunction(() => /Turn 1\./.test(document.querySelector('.ask-msg.assistant:last-of-type .md-body')?.innerText || ''), { timeout: 30000 });
check('while an answer streams, the send button becomes Stop', await reader.$eval('#ask-send', (el) => el.classList.contains('busy') && el.title === 'Stop'));
await reader.click('#ask-send');
await reader.waitForFunction(() => /Stopped/.test(document.querySelector('.ask-msg.assistant:last-of-type')?.innerText || ''), { timeout: 15000 });
check('Stop keeps what had arrived', (await text(reader, '.ask-msg.assistant:last-of-type .md-body')).length > 5 && await reader.$eval('#ask-send', (el) => !el.classList.contains('busy')));
check('a new conversation is marked off from the earlier one', await count(reader, '.ask-divider') >= 1);
const c3 = calls().at(-1);
check('it started a session of its own', c3.args.includes('--session-id') && c3.args[c3.args.indexOf('--session-id') + 1] !== c1.args[c1.args.indexOf('--session-id') + 1]);

// --- the other tabs still work ------------------------------------------------------------------------
await reader.click('#tab-highlights');
check('going back to Highlights hides the Ask panel', await reader.$eval('#panel-ask', (el) => el.hidden) && await reader.$eval('#panel-highlights', (el) => !el.hidden)
  && !(await reader.$eval('#tab-ask', (el) => el.classList.contains('on'))) && await reader.$eval('#md-copy', (el) => getComputedStyle(el).display !== 'none'));
await reader.click('#tab-outline');
await reader.click('#tab-ask');
check('and coming back shows the conversation again', await reader.$eval('#panel-outline', (el) => el.hidden) && await count(reader, '.ask-msg.user') === 3);

// --- links that go straight to the Ask tab ---------------------------------------------------------
await reader.evaluate(() => { localStorage.setItem('ps-side-tab', ''); localStorage.setItem('ps-side', '0'); });
const direct = watch(await browser.newPage(), 'direct');
await direct.goto(`${base}/reader/reader.html?id=${paperId}&ask=1`);
await direct.waitForSelector('.ask-msg.user', { timeout: 30000 });
check('reader.html?…&ask=1 opens on the Ask tab, even with the side panel put away', await direct.$eval('#side', (el) => !el.hidden) && await direct.$eval('#tab-ask', (el) => el.classList.contains('on'))
  && await direct.evaluate(() => document.activeElement?.id === 'ask-input'));
await direct.close();
const idle = await browser.newPage();
await idle.goto(`${base}/reader/reader.html?finish-update=1`).catch(() => {});
await sleep(1500);
check('reader.html?finish-update=1 closes itself when no restart is pending', idle.isClosed());

await reader.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
await sleep(300);
await shot(reader, '61-ask-dark');

console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
await browser.close();
process.exit(failures ? 1 : 0);
