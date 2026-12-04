// The Ask tab of the reader's side panel. It adds itself to the page at run time, so
// reader.html and reader.js know nothing about it.
import { h, icon, fill, debounce } from '../lib/util.js';
import * as db from '../lib/db.js';
import { connectHost, needsReload, HostUnavailable } from '../lib/askhost.js';
import { renderMarkdown, typesetMath } from '../lib/mdlite.js';
import { tidyText } from '../lib/pdf.js';

// Raise when lib/papertext.js gets better, so stored texts are converted again.
const TEXT_VERSION = 1;

const STARTERS = [
  'Summarize this paper in five bullet points.',
  'What is the main contribution, and what is new compared with earlier work?',
  'Explain the method step by step.',
  'What are the weakest points or open questions?',
];

const $ = (id) => document.getElementById(id);
const paperId = new URLSearchParams(location.search).get('id');

const S = {
  phase: 'idle',     // idle | connecting | ready | reload | setup | failed
  problem: '',
  host: null,
  info: null,        // the helper's hello: model, papers folder
  paper: null,
  threads: [],       // [{ id, startedAt, messages: [{ id, role, text, quote, at, model, stopped, error }] }]
  text: null,        // promise that settles when the helper has the paper's text
  textNote: '',      // progress or failure of preparing the text
  busy: null,        // { rid, body, status, text } while an answer streams
  quote: '',         // passage attached to the next question
  selection: '',     // text currently selected in the paper
  newThread: false,
  limit: null,
};

let tab;
let panel;
let list;
let input;

const css = (file) => document.head.append(h('link', { rel: 'stylesheet', href: file }));

export async function initAsk() {
  const params = new URLSearchParams(location.search);
  if (params.has('finish-update') && needsReload()) {
    await db.kvSet('reopenLibrary', Date.now()); // the background page brings the library back
    chrome.runtime.reload();
    return;
  }
  if (!paperId) {
    // Opened only for the restart, and none was needed: do not leave an empty reader behind.
    if (params.has('finish-update')) chrome.tabs.getCurrent((t) => t && chrome.tabs.remove(t.id));
    return;
  }
  const side = $('side');
  const tabs = side?.querySelector('.tabs');
  if (!side || !tabs || $('tab-ask')) return;
  css('ask.css');
  css('ask-md.css');

  tab = h('button', { id: 'tab-ask', role: 'tab', 'aria-selected': 'false', title: 'Ask Claude about this paper' }, 'Ask');
  ($('tab-outline') || tabs.lastElementChild).after(tab);
  panel = h('div.panel', { id: 'panel-ask', hidden: true });
  side.append(panel);

  tab.addEventListener('click', () => { select(true); focusInput(); });
  // The reader's own tabs only know each other, so this tab steps aside when one is chosen.
  for (const other of tabs.querySelectorAll('[role="tab"]')) if (other !== tab) other.addEventListener('click', () => select(false));

  document.addEventListener('selectionchange', debounce(trackSelection, 150));
  window.addEventListener('pagehide', () => S.host?.close());

  build();
  if (params.get('ask') === '1') {
    // A link straight to the Ask tab: show it, opening the side panel if it was put away.
    select(true);
    await readerReady();
    if (side.hidden) $('side-toggle')?.click();
    focusInput();
  } else if (localStorage.getItem('ps-side-tab') === 'ask') {
    select(true);
  }
}

/** reader.js sets the toolbar up after its own imports; its buttons work once they have their icons. */
async function readerReady() {
  for (let i = 0; i < 100 && !$('side-toggle')?.firstChild; i++) await new Promise((r) => setTimeout(r, 50));
}

function select(on) {
  const side = $('side');
  if (on) {
    for (const t of side.querySelectorAll('.tabs [role="tab"]')) {
      t.classList.toggle('on', t === tab);
      t.setAttribute('aria-selected', String(t === tab));
    }
    for (const p of side.querySelectorAll(':scope > .panel')) p.hidden = p !== panel;
    start();
  } else {
    tab.classList.remove('on');
    tab.setAttribute('aria-selected', 'false');
    panel.hidden = true;
  }
  side.classList.toggle('ask-open', on);
  localStorage.setItem('ps-side-tab', on ? 'ask' : '');
}

// --- connecting to the helper and preparing the paper ---------------------------------------

async function start() {
  if (S.phase === 'connecting' || S.phase === 'ready') return;
  if (needsReload()) { S.phase = 'reload'; render(); return; }
  S.phase = 'connecting';
  render();
  try {
    S.paper = await db.getPaper(paperId);
    if (!S.paper) throw new Error('This paper is no longer in your library.');
    S.host ||= connectHost();
    [S.info] = await S.host.request({ type: 'hello' });
    const p = S.paper;
    const events = await S.host.request({
      type: 'open',
      paper: { id: p.id, title: p.title, authors: p.authors, year: p.year, venue: p.venue, fileName: p.fileLoc === 'staged' ? null : p.fileName, arxivId: p.arxivId, url: p.url },
    }, { until: ['ready'] });
    const opened = events.find((e) => e.type === 'opened');
    S.threads = [];
    for (const e of events) {
      if (e.type !== 'history') continue;
      let t = S.threads.find((x) => x.id === e.threadId);
      if (!t) S.threads.push(t = { id: e.threadId, startedAt: e.startedAt, messages: [] });
      t.messages.push(...e.messages);
    }
    S.phase = 'ready';
    S.text = opened.hasText && opened.textVersion >= TEXT_VERSION ? Promise.resolve() : prepareText();
    S.text.catch(() => {}); // reported where it is awaited
  } catch (e) {
    S.host?.close();
    S.host = null;
    if (e instanceof HostUnavailable && e.reason === 'reload') S.phase = 'reload';
    else if (e instanceof HostUnavailable && (e.reason === 'not-installed' || e.reason === 'forbidden')) S.phase = 'setup';
    else { S.phase = 'failed'; S.problem = e instanceof HostUnavailable ? 'The helper on this Mac stopped unexpectedly.' : (e?.message || String(e)); }
  }
  render();
  scrollToEnd(true);
  if (S.focusWhenReady && S.phase === 'ready') { S.focusWhenReady = false; focusInput(); }
}

/** Converts the paper to text once and hands it to the helper, which keeps it on disk. */
async function prepareText() {
  S.textNote = 'Reading the paper…';
  renderNote();
  try {
    const { paperText } = await import('../lib/papertext.js');
    const r = await paperText(S.paper);
    await S.host.request({ type: 'text', paperId, text: r.text, source: r.source, version: TEXT_VERSION }, { until: ['text-saved'] });
    S.textNote = '';
  } catch (e) {
    S.textNote = e?.name === 'NeedsAccessError'
      ? 'Papershelf needs access to your papers folder to read this PDF. Click Reconnect in the library, then ask again.'
      : `The paper's text could not be read: ${e?.message || e}`;
    S.text = null; // the next question tries again
    throw e;
  } finally {
    renderNote();
  }
}

// --- asking -----------------------------------------------------------------------------------

async function ask(question) {
  question = question.trim();
  if (!question || S.busy || S.phase !== 'ready') return;
  const quote = S.quote;
  S.quote = '';
  input.value = '';
  autoGrow();

  if (!S.threads.length || S.newThread) S.threads.push({ id: `pending-${Date.now()}`, startedAt: Date.now(), messages: [] });
  const thread = S.threads.at(-1);
  const mine = { id: `pending-q-${Date.now()}`, role: 'user', text: question, quote, at: Date.now() };
  const answer = { id: `pending-a-${Date.now()}`, role: 'assistant', text: '', at: Date.now(), model: S.info?.modelLabel };
  thread.messages.push(mine, answer);
  const run = { rid: null, text: '', status: S.textNote ? 'Reading the paper…' : 'Thinking…', answer, body: null, statusEl: null };
  S.busy = run;
  render();
  scrollToEnd(true);

  try {
    await (S.text ||= prepareText());
    if (S.busy !== run) return; // stopped while the paper was being read
    setStatus('Thinking…');
    const call = S.host.start({ type: 'ask', paperId, question, quote, newThread: S.newThread }, {
      until: ['done'],
      onEvent(e) {
        if (!S.busy) return;
        if (e.type === 'accepted') {
          thread.id = e.threadId;
          Object.assign(mine, e.message);
          S.newThread = false;
        } else if (e.type === 'status') {
          setStatus(e.text || (S.busy.text ? '' : 'Thinking…'));
        } else if (e.type === 'delta') {
          S.busy.text += e.text;
          paintStream();
        }
      },
    });
    S.busy.rid = call.rid;
    const done = (await call.done).find((e) => e.type === 'done');
    Object.assign(answer, done.message);
    if (done.limit) S.limit = done.limit;
  } catch (e) {
    if (S.busy !== run) return;
    answer.text = run.text;
    answer.error = e instanceof HostUnavailable ? 'The helper on this Mac stopped. Ask again to restart it.' : (S.textNote || e?.message || String(e));
    if (e instanceof HostUnavailable) { S.host = null; S.phase = 'idle'; S.text = null; }
  }
  S.busy = null;
  render();
  scrollToEnd(false);
  if (S.phase === 'idle') start();
}

function stop() {
  if (!S.busy) return;
  if (S.busy.rid) { S.host.stop(S.busy.rid); return; } // the helper answers with what arrived so far
  // Still reading the paper: nothing was sent yet.
  const thread = S.threads.at(-1);
  thread.messages.splice(-2, 2);
  if (!thread.messages.length) S.threads.pop();
  S.busy = null;
  render();
}

// --- drawing ------------------------------------------------------------------------------------

function build() {
  list = h('div.ask-list', { tabIndex: -1 });
  input = h('textarea', { id: 'ask-input', rows: 1, placeholder: 'Ask about this paper', 'aria-label': 'Question about this paper', spellcheck: true });
  input.addEventListener('input', autoGrow);
  input.addEventListener('keydown', (e) => {
    // Enter sends; Shift+Enter makes a new line. While an input method is composing
    // (Chinese, Japanese…), Enter belongs to it.
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); ask(input.value); }
  });
  panel.replaceChildren(
    list,
    h('div.ask-compose',
      h('div.ask-attach', { id: 'ask-attach' }),
      h('div.ask-row', input, h('button.ask-send', { id: 'ask-send', type: 'button' })),
      h('div.ask-foot', { id: 'ask-foot' })));
  render();
}

/** Puts the caret in the question box. Focus alone can leave it in a selection made in the paper, and typing then goes nowhere. */
function focusInput() {
  if (!input) return;
  if (input.disabled) { S.focusWhenReady = true; return; } // still connecting
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
}

function autoGrow() {
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight + 2, 170)}px`;
}

const two = (n) => String(n).padStart(2, '0');
function when(t) {
  const d = new Date(t);
  const day = d.toDateString() === new Date().toDateString() ? 'Today' : d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  return `${day}, ${two(d.getHours())}:${two(d.getMinutes())}`;
}

function card(title, text, action) {
  return h('div.ask-card', h('h3', title), text ? h('p', text) : null, action);
}

function render() {
  if (!panel) return;
  const usable = S.phase === 'ready';
  panel.classList.toggle('ask-off', !usable);
  if (S.phase === 'idle' || S.phase === 'connecting') {
    fill(list, h('div.ask-card', h('div.spinner')));
  } else if (S.phase === 'reload') {
    fill(list, card('One restart needed', 'Papershelf has to restart once before it can talk to Claude on this Mac. This tab closes and the library opens again.',
      h('button.btn.primary', { onclick: async () => { await db.kvSet('reopenLibrary', Date.now()); chrome.runtime.reload(); } }, 'Finish update')));
  } else if (S.phase === 'setup') {
    fill(list, card('Set up the helper', 'Asking Claude needs a small helper on this Mac. In Terminal, inside the Papershelf project folder, run:',
      [h('pre.ask-code', 'node host/install.mjs'), h('p', 'It uses the Claude Code login already on this Mac. Then:'),
        h('button.btn.primary', { onclick: () => { S.phase = 'idle'; start(); } }, 'Try again')]));
  } else if (S.phase === 'failed') {
    fill(list, card('Ask is not available right now', S.problem, h('button.btn', { onclick: () => { S.phase = 'idle'; start(); } }, 'Try again')));
  } else {
    renderMessages();
  }
  renderAttach();
  renderNote();
  const send = $('ask-send');
  send.replaceChildren(S.busy ? h('span.ask-stop') : sendIcon());
  send.title = S.busy ? 'Stop' : 'Send (Enter)';
  send.setAttribute('aria-label', S.busy ? 'Stop' : 'Send');
  send.classList.toggle('busy', !!S.busy);
  send.onclick = () => (S.busy ? stop() : ask(input.value));
  input.disabled = !usable;
}

function renderMessages() {
  const nodes = [];
  const total = S.threads.reduce((n, t) => n + t.messages.length, 0);
  if (!total) {
    nodes.push(h('div.ask-empty',
      h('h3', 'Ask about this paper'),
      h('p', `${S.info?.modelLabel || 'Claude'} answers from the paper's text and opens the PDF pages when a figure or table matters. Select a passage in the paper to ask about it. Conversations are kept in the Chats folder inside your papers folder.`),
      h('div.ask-starters', STARTERS.map((q) => h('button.ask-starter', { type: 'button', onclick: () => ask(q) }, q)))));
  }
  for (const [i, t] of S.threads.entries()) {
    if (!t.messages.length) continue;
    if (S.threads.length > 1 || new Date(t.startedAt).toDateString() !== new Date().toDateString()) {
      nodes.push(h('div.ask-divider', i === S.threads.length - 1 && S.threads.length > 1 ? `New conversation · ${when(t.startedAt)}` : when(t.startedAt)));
    }
    for (const m of t.messages) nodes.push(m.role === 'user' ? userNode(m) : answerNode(m));
  }
  fill(list, nodes);
  for (const body of list.querySelectorAll('.md-body')) typesetMath(body);
}

function userNode(m) {
  return h('div.ask-msg.user',
    m.quote ? h('blockquote.ask-quote', m.quote) : null,
    h('div.ask-text', m.text));
}

function answerNode(m) {
  const streaming = S.busy?.answer === m;
  const body = h('div.md-body');
  body.append(renderMarkdown(streaming ? S.busy.text : (m.text || '')));
  const status = h('div.ask-status', streaming ? S.busy.status : '');
  if (streaming) { S.busy.body = body; S.busy.statusEl = status; }
  return h('div.ask-msg.assistant',
    body,
    streaming ? status : null,
    !streaming && m.stopped ? h('div.ask-meta', 'Stopped') : null,
    !streaming && m.error ? h('div.ask-error', m.error) : null,
    !streaming && m.text ? h('div.ask-tools',
      h('button.icon-btn', {
        title: 'Copy answer', 'aria-label': 'Copy answer',
        onclick: async (e) => { await navigator.clipboard.writeText(m.text); flashDone(e.currentTarget); },
      }, icon('copy', { size: 14 }))) : null);
}

function sendIcon() {
  const span = h('span.icon');
  span.innerHTML = '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 13V3.4M3.8 7.4L8 3.2l4.2 4.2"/></svg>';
  return span;
}

function flashDone(button) {
  button.replaceChildren(icon('check', { size: 14 }));
  setTimeout(() => button.replaceChildren(icon('copy', { size: 14 })), 1200);
}

function setStatus(text) {
  if (!S.busy) return;
  S.busy.status = text;
  if (S.busy.statusEl) S.busy.statusEl.textContent = text;
}

// The whole answer is drawn again as it grows; a short pause between draws keeps that cheap.
let painting = null;
function paintStream() {
  if (painting) return;
  painting = setTimeout(() => {
    painting = null;
    if (!S.busy?.body) return;
    const stick = nearEnd();
    S.busy.body.replaceChildren(renderMarkdown(S.busy.text));
    typesetMath(S.busy.body);
    if (stick) scrollToEnd(true);
  }, 90);
}

const nearEnd = () => list.scrollHeight - list.scrollTop - list.clientHeight < 80;
function scrollToEnd(force) {
  if (force || nearEnd()) requestAnimationFrame(() => { list.scrollTop = list.scrollHeight; });
}

// --- the selected passage -------------------------------------------------------------------------

function trackSelection() {
  const sel = getSelection();
  const inPaper = sel && !sel.isCollapsed && $('stage')?.contains(sel.anchorNode);
  // Clicking into the question box clears the page's selection; the passage is kept for it.
  if (!inPaper && panel.contains(document.activeElement)) return;
  const text = inPaper ? tidyText(sel.toString()).slice(0, 4000) : '';
  if (text === S.selection) return;
  S.selection = text;
  renderAttach();
}

function renderAttach() {
  const box = $('ask-attach');
  if (!box) return;
  const clip = (s) => (s.length > 140 ? `${s.slice(0, 140)}…` : s);
  if (S.quote) {
    fill(box, h('div.ask-quoted',
      h('span', clip(S.quote)),
      h('button.icon-btn', { title: 'Remove the passage', 'aria-label': 'Remove the passage', onclick: () => { S.quote = ''; renderAttach(); } }, icon('close', { size: 12 }))));
  } else if (S.selection && S.phase === 'ready') {
    const words = S.selection.split(' ').length;
    const use = h('button.ask-usesel', { type: 'button', title: clip(S.selection) }, `Ask about the selected text (${words} word${words === 1 ? '' : 's'})`);
    use.addEventListener('mousedown', (e) => e.preventDefault()); // keep the selection in the paper
    use.addEventListener('click', () => {
      S.quote = S.selection;
      S.selection = '';
      getSelection().removeAllRanges(); // also puts away the reader's highlight colors
      renderAttach();
      focusInput();
    });
    fill(box, use);
  } else {
    fill(box);
  }
}

function renderNote() {
  const foot = $('ask-foot');
  if (!foot) return;
  const hasTalk = S.threads.some((t) => t.messages.length);
  const limitNote = S.limit && S.limit.status !== 'allowed' && S.limit.utilization >= 0.8
    ? `${{ seven_day: 'Weekly', five_hour: '5-hour' }[S.limit.type] || 'Usage'} limit of your Claude plan: ${Math.round(S.limit.utilization * 100)}% used`
    : '';
  fill(foot,
    h('span.ask-note', S.textNote || limitNote || (S.phase === 'ready' ? `${S.info?.modelLabel || 'Claude'} · your Claude plan` : '')),
    S.phase === 'ready' && hasTalk && !S.busy
      ? h('button.ask-new', {
        type: 'button', disabled: S.newThread, title: 'Start over without the earlier questions. They stay saved.',
        onclick: () => { S.newThread = true; renderNote(); focusInput(); },
      }, S.newThread ? 'Next question starts a new conversation' : 'New conversation')
      : null);
}
