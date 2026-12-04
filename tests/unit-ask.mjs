// The Ask helper (host/ask-host.mjs) on its own: the native-messaging protocol, what it
// stores on disk, and how it drives `claude`. A stand-in `claude` (fake-claude.mjs)
// plays the model, so nothing here uses the real account.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const HOST = path.resolve(here, '../host/ask-host.mjs');
const INSTALL = path.resolve(here, '../host/install.mjs');

let passed = 0;
let failures = 0;
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`  ok   ${name}`); } else { failures++; console.log(`  FAIL ${name}${detail ? `  (${detail})` : ''}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'papershelf-ask-'));
process.on('exit', () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });
const home = path.join(tmp, 'home');
const papers = path.join(tmp, 'Papers');
const state = path.join(tmp, 'fake-state');
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(papers, { recursive: true });
fs.writeFileSync(path.join(papers, 'Test et al. 2024 - A Paper.pdf'), '%PDF-1.4 not really a pdf');
fs.writeFileSync(path.join(tmp, 'secret.pdf'), 'outside the papers folder');

// The helper runs `claudePath` directly, so the stand-in needs to be an executable file.
const fake = path.join(tmp, 'fake-claude.sh');
fs.writeFileSync(fake, `#!/bin/sh\nexec "${process.execPath}" "${path.join(here, 'fake-claude.mjs')}" "$@"\n`);
fs.chmodSync(fake, 0o755);
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ papersDir: papers, claudePath: fake }));

/** Starts the helper and speaks Chrome's side of native messaging to it. */
function startHost(command = process.execPath, args = [HOST]) {
  const child = spawn(command, args, {
    env: { ...process.env, PAPERSHELF_ASK_HOME: home, FAKE_CLAUDE_STATE: state, ANTHROPIC_API_KEY: 'must-not-reach-claude' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  let buf = Buffer.alloc(0);
  const events = [];
  const waiters = [];
  child.stdout.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 4) {
      const len = buf.readUInt32LE(0);
      if (buf.length < 4 + len) break;
      events.push(JSON.parse(buf.subarray(4, 4 + len).toString('utf8')));
      buf = buf.subarray(4 + len);
    }
    for (const w of [...waiters]) w();
  });
  let rid = 0;
  const post = (msg) => {
    const body = Buffer.from(JSON.stringify(msg));
    const head = Buffer.alloc(4);
    head.writeUInt32LE(body.length, 0);
    child.stdin.write(Buffer.concat([head, body]));
  };
  /** Sends a request and resolves with every event for it once one of `until` arrives. */
  const call = (msg, until, timeout = 15000) => new Promise((resolve, reject) => {
    const id = `r${++rid}`;
    post({ ...msg, rid: id });
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${until} after ${msg.type}`)), timeout);
    const look = () => {
      const mine = events.filter((e) => e.rid === id);
      if (mine.some((e) => until.includes(e.type))) { clearTimeout(timer); waiters.splice(waiters.indexOf(look), 1); resolve(Object.assign(mine, { id })); }
    };
    waiters.push(look);
    look();
  });
  return { child, post, call, events, nextRid: () => `r${rid + 1}` };
}

const calls = () => fs.readFileSync(path.join(state, 'calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const argOf = (c, name) => { const i = c.args.indexOf(name); return i >= 0 ? c.args[i + 1] : undefined; };
const of = (evs, type) => evs.filter((e) => e.type === type);
const paper = { id: 'paper-1', title: 'A Paper About Widgets', authors: ['Ada Test', 'Bo Check'], year: 2024, venue: 'TestConf', fileName: 'Test et al. 2024 - A Paper.pdf', arxivId: '2401.00001' };
const TEXT = `# A Paper About Widgets\n\n## 1 Introduction\n\nWidgets frobnicate at a rate of 42 percent on WIDGET-9. ${'More body text. '.repeat(40)}`;

const host = startHost();

console.log('hello and open');
const hello = (await host.call({ type: 'hello' }, ['hello']))[0];
check('hello reports the model and the papers folder', hello.model === 'claude-opus-5-5' && hello.papersDir === papers);
let opened = await host.call({ type: 'open', paper }, ['ready', 'error']);
check('a new paper has no text and no history', of(opened, 'opened')[0]?.hasText === false && of(opened, 'history').length === 0);
check('the PDF in the papers folder is found', of(opened, 'opened')[0]?.pdf === true);
const early = await host.call({ type: 'ask', paperId: paper.id, question: 'too early?' }, ['done', 'error']);
check('asking before the text is prepared is refused', of(early, 'error')[0]?.message.includes('not been prepared'));

console.log('first question');
const savedText = await host.call({ type: 'text', paperId: paper.id, text: TEXT, source: 'arxiv-html', version: 3 }, ['text-saved', 'error']);
check('the paper text is stored', of(savedText, 'text-saved')[0]?.chars === TEXT.length);
const a1 = await host.call({ type: 'ask', paperId: paper.id, question: 'What rate is reported?', quote: 'frobnicate at a rate' }, ['done', 'error']);
const done1 = of(a1, 'done')[0];
const streamed1 = of(a1, 'delta').map((e) => e.text).join('');
check('the question is acknowledged before the answer', of(a1, 'accepted')[0]?.message.text === 'What rate is reported?' && a1.findIndex((e) => e.type === 'accepted') < a1.findIndex((e) => e.type === 'delta'));
check('the answer streams in pieces', of(a1, 'delta').length >= 2 && streamed1 === done1?.message.text);
check('the answer is complete', done1?.message.text.includes('The answer is **42**') && done1.message.role === 'assistant' && !done1.message.error);
check('a "thinking" status is shown and cleared', of(a1, 'status').some((e) => e.text === 'Thinking…') && of(a1, 'status').at(-1)?.text === '');
check('the usage warning is passed on', done1?.limit?.utilization === 0.9 && done1.limit.type === 'seven_day');

const dir = path.join(home, 'ask', paper.id);
const c1 = calls().at(-1);
check('claude runs in the paper\'s own folder', fs.realpathSync(c1.cwd) === fs.realpathSync(dir));
check('claude gets Opus 5.5, only the Read tool, and no user settings', argOf(c1, '--model') === 'claude-opus-5-5' && argOf(c1, '--tools') === 'Read'
  && ['--safe-mode', '--restricted', '--strict-mcp-config', '--disable-slash-commands'].every((f) => c1.args.includes(f)) && argOf(c1, '--permission-prompts') === 'none');
check('a first question starts a new session', !!argOf(c1, '--session-id') && !c1.args.includes('--resume'));
check('the system prompt holds the paper text and its details', c1.system.includes('Widgets frobnicate at a rate of 42 percent') && c1.system.includes('Title: A Paper About Widgets') && c1.system.includes('Ada Test, Bo Check') && c1.system.includes('source="arxiv-html"'));
check('the prompt carries the selected passage and the question', c1.prompt.includes('> frobnicate at a rate') && c1.prompt.trim().endsWith('What rate is reported?'));
check('an API key in the environment is not passed to claude', c1.hasApiKey === false);
check('the PDF is linked next to the text', c1.pdf === true && fs.statSync(path.join(dir, 'paper.pdf')).ino === fs.statSync(path.join(papers, paper.fileName)).ino);

const chat1 = JSON.parse(fs.readFileSync(path.join(dir, 'chat.json'), 'utf8'));
check('question and answer are saved', chat1.threads.length === 1 && chat1.threads[0].messages.length === 2 && chat1.threads[0].messages[0].quote === 'frobnicate at a rate');
const transcript = path.join(papers, 'Chats', 'Test et al. 2024 - A Paper.md');
check('a readable transcript is written into the papers folder', done1?.transcript === transcript && fs.existsSync(transcript));
const md1 = fs.readFileSync(transcript, 'utf8');
check('the transcript has the title, the question, the quote and the answer', md1.startsWith('# A Paper About Widgets') && md1.includes('What rate is reported?') && md1.includes('> frobnicate at a rate') && md1.includes('The answer is **42**') && md1.includes('**Claude Opus 5.5**'));

console.log('follow-up, history, new conversation');
const a2 = await host.call({ type: 'ask', paperId: paper.id, question: 'And on which benchmark?' }, ['done', 'error']);
const c2 = calls().at(-1);
check('a follow-up resumes the same session', argOf(c2, '--resume') === argOf(c1, '--session-id') && of(a2, 'done')[0]?.message.text.startsWith('Turn 2.'));
opened = await host.call({ type: 'open', paper }, ['ready', 'error']);
const hist = of(opened, 'history');
check('reopening the paper returns the conversation', of(opened, 'opened')[0]?.hasText === true && of(opened, 'opened')[0]?.textVersion === 3 && hist.length === 1 && hist[0].messages.length === 4);
const a3 = await host.call({ type: 'ask', paperId: paper.id, question: 'Fresh start?', newThread: true }, ['done', 'error']);
const c3 = calls().at(-1);
check('"new conversation" starts a second thread with its own session', of(a3, 'done')[0]?.threadId !== done1.threadId && !!argOf(c3, '--session-id') && argOf(c3, '--session-id') !== argOf(c1, '--session-id') && of(a3, 'done')[0]?.message.text.startsWith('Turn 1.'));
const chat3 = JSON.parse(fs.readFileSync(path.join(dir, 'chat.json'), 'utf8'));
check('earlier conversations are kept', chat3.threads.length === 2 && chat3.threads[0].messages.length === 4 && (fs.readFileSync(transcript, 'utf8').match(/## Conversation of/g) || []).length === 2);

console.log('figure question, lost session, stop, failure');
const a4 = await host.call({ type: 'ask', paperId: paper.id, question: 'What does figure 2 show?' }, ['done', 'error']);
check('opening PDF pages shows as a status line', of(a4, 'status').some((e) => e.text === 'Looking at pages 3-4 of the PDF…'));
check('text before and after a tool call is joined as paragraphs', /^Let me look at the figure\.\n\nTurn 2\./.test(of(a4, 'done')[0]?.message.text || ''));

fs.rmSync(path.join(state, `${argOf(c3, '--session-id')}.json`)); // Claude Code pruned the session
const a5 = await host.call({ type: 'ask', paperId: paper.id, question: 'Still there?' }, ['done', 'error']);
const c5 = calls().at(-1);
check('a pruned session is replaced and handed the saved conversation', !of(a5, 'done')[0]?.message.error && !!argOf(c5, '--session-id') && argOf(c5, '--session-id') !== argOf(c3, '--session-id')
  && c5.prompt.includes('Earlier in this conversation') && c5.prompt.includes('Reader: Fresh start?') && c5.prompt.trim().endsWith('Still there?'));
const a6 = await host.call({ type: 'ask', paperId: paper.id, question: 'And after that?' }, ['done', 'error']);
check('the replacement session is resumed afterwards', argOf(calls().at(-1), '--resume') === argOf(c5, '--session-id') && !of(a6, 'done')[0]?.message.error);

const slowId = host.nextRid();
const slow = host.call({ type: 'ask', paperId: paper.id, question: 'SLOW please' }, ['done', 'error'], 20000);
await new Promise((resolve) => { const t = setInterval(() => { if (host.events.some((e) => e.rid === slowId && e.type === 'delta')) { clearInterval(t); resolve(); } }, 30); });
host.post({ rid: 'stopper', type: 'stop', target: slowId });
const stoppedDone = of(await slow, 'done')[0];
check('Stop ends the answer and keeps what arrived', stoppedDone?.message.stopped === true && stoppedDone.message.text.length > 0 && stoppedDone.message.text.length < 60);

const a7 = await host.call({ type: 'ask', paperId: paper.id, question: 'FAIL now' }, ['done', 'error']);
check('a refusal from Claude Code is reported in its own words', of(a7, 'done')[0]?.message.error?.includes('usage limit reached'));
const chat7 = JSON.parse(fs.readFileSync(path.join(dir, 'chat.json'), 'utf8'));
check('the unanswered question is still saved', chat7.threads.at(-1).messages.at(-2).text === 'FAIL now' && !!chat7.threads.at(-1).messages.at(-1).error);

console.log('safety');
const bad = await host.call({ type: 'open', paper: { ...paper, id: '../../escape' } }, ['ready', 'error']);
check('a paper id that is not a plain id is refused', of(bad, 'error').length === 1 && !fs.existsSync(path.join(tmp, 'escape')));
const sneaky = { id: 'paper-2', title: 'No PDF Here', authors: [], fileName: '../secret.pdf' };
opened = await host.call({ type: 'open', paper: sneaky }, ['ready', 'error']);
check('a file name pointing outside the papers folder is not used', of(opened, 'opened')[0]?.pdf === false);
await host.call({ type: 'text', paperId: sneaky.id, text: TEXT, source: 'pdf', version: 3 }, ['text-saved', 'error']);
await host.call({ type: 'ask', paperId: sneaky.id, question: 'What does figure 1 show?' }, ['done', 'error']);
const c8 = calls().at(-1);
check('without a PDF the model gets no tools and is told so', argOf(c8, '--tools') === '' && c8.pdf === false && c8.system.includes('The PDF itself is not available') && c8.system.includes('source="pdf"'));
const tiny = await host.call({ type: 'text', paperId: sneaky.id, text: 'nothing', source: 'pdf' }, ['text-saved', 'error']);
check('an empty extraction is refused', of(tiny, 'error').length === 1);
host.child.stdin.end();

console.log('install script');
const nmh = path.join(tmp, 'NativeMessagingHosts');
const home2 = path.join(tmp, 'home2');
const inst = spawnSync(process.execPath, [INSTALL, '--home', home2, '--target-dir', nmh, '--claude', fake, '--papers', papers, '--quiet'], { encoding: 'utf8' });
const manifestFile = path.join(nmh, 'com.papershelf.ask.json');
const manifest = fs.existsSync(manifestFile) ? JSON.parse(fs.readFileSync(manifestFile, 'utf8')) : {};
check('install writes the browser registration for the extension only', inst.status === 0 && manifest.name === 'com.papershelf.ask' && manifest.type === 'stdio'
  && JSON.stringify(manifest.allowed_origins) === '["chrome-extension://kcajdahfdkanakhimcoclllbdkmmdfgf/"]');
check('install writes the settings', JSON.parse(fs.readFileSync(path.join(home2, 'config.json'), 'utf8')).papersDir === papers);
const viaWrapper = startHost(manifest.path, []);
const hello2 = (await viaWrapper.call({ type: 'hello' }, ['hello']))[0];
check('the registered start script runs the helper', hello2?.version === 1);
viaWrapper.child.stdin.end();
const un = spawnSync(process.execPath, [INSTALL, '--home', home2, '--target-dir', nmh, '--uninstall'], { encoding: 'utf8' });
check('uninstall removes the registration and keeps the data', un.status === 0 && !fs.existsSync(manifestFile) && fs.existsSync(path.join(home2, 'config.json')));

console.log(`\n${passed} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
