// The library on a phone or tablet: browse, search, organize, add papers, and open them
// in the reader. Data is this browser's copy of the library (lib/db.js), kept in step
// with Google Drive by lib/sync.js; PDFs are fetched on demand and kept (lib/webstore.js).

import {
  h, fill, icon, debounce, authorLine, shortDate, ago, STATUSES, colorCss, readerUrl,
} from '../lib/util.js';
import { childrenOf, descendants, folderPath, allTags } from '../lib/paper.js';
import * as db from '../lib/db.js';
import * as gauth from '../lib/gauth.js';
import { startAutoSync, getSyncState, driveAccount } from '../lib/sync.js';
import { webPlatform } from '../lib/platform-web.js';
import * as store from '../lib/webstore.js';
import { highlightsMarkdown, sortHighlights, highlightPlace } from '../lib/md.js';
import '../lib/theme.js'; // the page color picked in the reader also darkens the library

const $ = (id) => document.getElementById(id);
const UI_KEY = 'ps-m-ui';

const S = {
  papers: [],
  folders: [],
  cached: {},          // paperId -> {size} for PDFs on this device
  keep: new Set(),
  view: { kind: 'all' },
  query: '',
  sort: 'added',
  configured: false,
  connected: false,
  sync: { phase: 'off' },
  firstSync: false,    // signed in, library still empty: the first download is under way
  sheet: null,         // {kind, id?} of the open sheet
  auto: null,
  loaded: false,       // the library was read from this browser's copy at least once
};

try {
  const saved = JSON.parse(sessionStorage.getItem(UI_KEY) || 'null');
  if (saved) Object.assign(S, { view: saved.view || S.view, query: saved.query || '', sort: saved.sort || 'added' });
} catch {}
const saveUi = () => sessionStorage.setItem(UI_KEY, JSON.stringify({ view: S.view, query: S.query, sort: S.sort, y: scrollY }));

// --- data ---------------------------------------------------------------------------

async function reload() {
  [S.papers, S.folders, S.cached, S.keep] = await Promise.all([db.listPapers(), db.listFolders(), store.cachedMap(), store.keepIds()]);
  if (S.view.kind === 'folder' && !S.folders.some((f) => f.id === S.view.id)) S.view = { kind: 'all' };
  S.loaded = true;
  render();
}
const reloadSoon = debounce(reload, 80);

async function refreshSync() {
  S.configured = !!(await gauth.clientId());
  S.connected = await gauth.wasConnected();
  S.sync = await getSyncState();
  if (S.sync.phase === 'idle' || S.sync.phase === 'error') S.firstSync = false;
  renderChrome();
  // An empty library's first screen follows the sync too (an error and a retry). Not before
  // the library was first read: it would flash up for a library that is not empty.
  if (S.loaded) renderWelcome();
  if (S.sheet?.kind === 'settings') renderSheet();
}

db.onChange((msg) => {
  if (msg.what === 'sync') { refreshSync(); return; }
  if (msg.what === 'paper' || msg.what === 'folder') reloadSoon();
});

const paperById = (id) => S.papers.find((p) => p.id === id);
const hasPdfHere = (p) => !!S.cached[p.id];
const canRead = (p) => hasPdfHere(p) || !!p.driveId;

function inView(p, view = S.view) {
  switch (view.kind) {
    case 'status': return (p.status || 'unread') === view.id;
    case 'starred': return !!p.starred;
    case 'here': return hasPdfHere(p);
    case 'folder': { const ids = descendants(S.folders, view.id); return (p.folderIds || []).some((f) => ids.has(f)); }
    case 'tag': return (p.tags || []).includes(view.id);
    default: return true;
  }
}

const searchText = (p) => [
  p.title, (p.authors || []).join(' '), p.venue, p.year, (p.tags || []).join(' '), p.notes, p.abstract,
  (p.highlights || []).map((x) => x.text).join(' '),
].filter(Boolean).join(' \n ').toLowerCase();

const textCache = new WeakMap();
function matches(p, terms) {
  if (!terms.length) return true;
  let text = textCache.get(p);
  if (text === undefined) { text = searchText(p); textCache.set(p, text); }
  return terms.every((t) => text.includes(t));
}

function rows() {
  const terms = S.query.toLowerCase().split(/\s+/).filter(Boolean);
  const list = S.papers.filter((p) => inView(p) && matches(p, terms));
  const first = (p) => ((p.authors || [])[0] || '').split(' ').pop().toLowerCase();
  const sorters = {
    added: (a, b) => (b.addedAt || 0) - (a.addedAt || 0),
    title: (a, b) => (a.title || '').localeCompare(b.title || '', undefined, { sensitivity: 'base' }),
    year: (a, b) => (b.year || 0) - (a.year || 0) || (b.addedAt || 0) - (a.addedAt || 0),
    author: (a, b) => first(a).localeCompare(first(b)) || (b.year || 0) - (a.year || 0),
  };
  return list.sort(sorters[S.sort] || sorters.added);
}

// --- rendering: header, chips, bar ------------------------------------------------------

const mb = (n) => (n >= 0.95 * 1073741824 ? `${(n / 1073741824).toFixed(1)} GB` : `${Math.max(0.1, n / 1048576).toFixed(n < 10485760 ? 1 : 0)} MB`);

function syncText() {
  const s = S.sync;
  if (!S.connected) return 'Not signed in';
  if (s.phase === 'syncing') {
    if (s.download) return `Downloading papers: ${s.download.done} of ${s.download.total}`;
    if (s.upload) return `Sending papers: ${s.upload.done} of ${s.upload.total}`;
    return 'Syncing…';
  }
  if (s.phase === 'signin') return 'Signed out of Google';
  if (s.phase === 'offline' || navigator.onLine === false) return 'Offline';
  if (s.phase === 'error') return `Sync problem: ${s.error}`;
  return s.lastSync ? `Synced ${ago(s.lastSync)}` : 'Not synced yet';
}

function setView(view) {
  S.view = view;
  saveUi();
  render();
  scrollTo({ top: 0 });
}

function chip(view, label, count) {
  const on = S.view.kind === view.kind && (S.view.id ?? null) === (view.id ?? null);
  return h(`button.pill${on ? '.on' : ''}`, { role: 'tab', 'aria-selected': String(on), onclick: () => setView(on && view.kind !== 'all' ? { kind: 'all' } : view) },
    label, count != null ? h('span.n', String(count)) : null);
}

function renderChrome() {
  const s = S.sync;
  const btn = $('sync-btn');
  btn.className = `icon-btn${s.phase === 'syncing' ? ' busy' : ''}${S.connected && (s.phase === 'signin' || s.phase === 'error') ? ' attention' : ''}`;
  fill(btn, icon(s.phase === 'syncing' ? 'sync' : 'cloud', { size: 22 }));
  btn.title = syncText();

  const count = (view) => S.papers.filter((p) => inView(p, view)).length;
  const special = S.view.kind === 'folder' ? chip(S.view, folderPath(S.folders, S.view.id))
    : S.view.kind === 'tag' ? chip(S.view, `#${S.view.id}`) : null;
  fill($('chips'),
    special,
    chip({ kind: 'all' }, 'All', S.papers.length),
    ...STATUSES.map((st) => chip({ kind: 'status', id: st.id }, st.label, count({ kind: 'status', id: st.id }))),
    chip({ kind: 'starred' }, 'Starred', count({ kind: 'starred' })),
    chip({ kind: 'here' }, 'On this device', count({ kind: 'here' })));
  $('filter-btn').classList.toggle('on', S.view.kind === 'folder' || S.view.kind === 'tag' || S.sort !== 'added');

  const bar = $('bar');
  let content = null;
  if (S.connected && s.phase === 'signin') {
    bar.className = '';
    content = [h('span', 'Sign in to Google again to sync. Your changes are kept and sent once you do.'), h('button.btn.small.primary', { onclick: signIn }, 'Sign in')];
  } else if (S.connected && s.phase === 'error') {
    bar.className = '';
    content = [h('span', `Sync problem: ${s.error}`), h('button.btn.small', { onclick: () => S.auto?.now() }, 'Retry')];
  } else if (S.connected && s.phase === 'syncing' && (s.download || s.upload)) {
    bar.className = 'info';
    content = [h('span', syncText())];
  }
  bar.hidden = !content;
  fill(bar, content);
}

// --- rendering: list -----------------------------------------------------------------------

function paperRow(p) {
  const hl = (p.highlights || []).length;
  const status = p.status || 'unread';
  return h('button.row', { dataset: { id: p.id } },
    h('div.title', p.title),
    // The year goes first: on a narrow screen the end of the line is what gets cut off.
    h('div.meta', [p.year, authorLine(p.authors, 3), p.venue].filter(Boolean).join(' · ')),
    h('div.marks',
      p.starred ? h('span.mark.star', icon('star', { size: 14, fill: true })) : null,
      status !== 'unread' ? h('span.mark', h(`span.dot.${status}`), STATUSES.find((x) => x.id === status)?.label) : null,
      hl ? h('span.mark', icon('pen', { size: 13 }), String(hl)) : null,
      hasPdfHere(p) ? h('span.mark.ok', icon('check', { size: 13 }), 'On this device')
        : !p.driveId ? h('span.mark.wait', p.stub ? 'PDF arrives via your Mac' : 'No PDF yet') : null));
}

function renderList() {
  const list = rows();
  const main = $('list');
  if (!S.papers.length) { fill(main); return; }
  if (!list.length) {
    fill(main, h('div.empty', h('h2', S.query ? 'Nothing matches' : 'No papers here'),
      h('p', S.query ? 'Search looks at titles, authors, tags, notes, abstracts and your highlights.' : 'Nothing in your library fits this filter yet.'),
      h('button.btn', { onclick: () => { S.query = ''; $('search').value = ''; setView({ kind: 'all' }); } }, 'Show all papers')));
    return;
  }
  fill(main, h('div', { id: 'count' }, `${list.length} paper${list.length === 1 ? '' : 's'}`), list.map(paperRow));
}

function renderWelcome() {
  const el = $('welcome');
  const show = !S.papers.length;
  el.hidden = !show;
  for (const id of ['tools', 'chips', 'list']) $(id).hidden = show;
  $('add-btn').hidden = show && !S.connected;
  if (!show) return;
  const logo = h('img', { src: 'icons/icon128.png', width: 72, height: 72, alt: '' });
  if (!S.configured) {
    fill(el, logo, h('h2', 'Papershelf'), h('p', 'This copy of Papershelf has not been connected to Google yet. Finish the setup on your Mac first.'));
  } else if (!S.connected) {
    fill(el, logo, h('h2', 'Your papers, on this device'),
      h('p', 'Sign in with the Google account you connected in Papershelf on your Mac. Your library, PDFs and highlights are read from your own Google Drive.'),
      h('button.btn.primary', { onclick: signIn }, 'Sign in with Google'),
      h('p.fine', 'Papershelf can only see the files it created in your Drive.'));
  } else if (S.sync.phase === 'signin') {
    fill(el, logo, h('h2', 'Sign in again'), h('p', 'Google asks you to sign in again before your library can be fetched.'),
      h('button.btn.primary', { onclick: signIn }, 'Sign in with Google'));
  } else if (S.sync.phase === 'error') {
    fill(el, logo, h('h2', 'Your library could not be fetched'), h('p', S.sync.error || 'Something went wrong.'),
      h('button.btn.primary', { onclick: () => S.auto?.now() }, 'Try again'));
  } else if (S.sync.phase === 'idle' && S.sync.lastSync && !S.firstSync) {
    fill(el, logo, h('h2', 'Your library is empty'),
      h('p', 'Nothing has been uploaded to Google Drive yet. Open Papershelf on your Mac and connect Google Drive there, or add a paper here.'),
      h('button.btn.primary', { onclick: () => openSheet({ kind: 'add' }) }, 'Add a paper'));
  } else {
    fill(el, logo, h('div.spinner'), h('h2', 'Getting your library…'), h('p', navigator.onLine === false ? 'Waiting for a connection.' : 'This takes a few seconds the first time.'));
  }
}

function render() {
  renderChrome();
  renderWelcome();
  renderList();
  if (S.sheet) renderSheet();
}

// --- sheets --------------------------------------------------------------------------------

function openSheet(sheet) {
  S.sheet = sheet;
  $('scrim').hidden = false;
  $('sheet').hidden = false;
  document.body.classList.add('locked');
  renderSheet({ force: true });
  $('sheet-body').scrollTop = 0;
}

function closeSheet() {
  S.sheet = null;
  $('scrim').hidden = true;
  $('sheet').hidden = true;
  document.body.classList.remove('locked');
}

function renderSheet({ force = false } = {}) {
  if (!S.sheet) return;
  // Redrawing under the user's fingers would close the keyboard and lose what they typed.
  const typing = $('sheet').contains(document.activeElement) && /^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName);
  if (typing && !force) return;
  const titles = { paper: 'Paper', add: 'Add a paper', filter: 'Folders, tags and sorting', settings: 'Sync and storage' };
  $('sheet-title').textContent = titles[S.sheet.kind] || '';
  const body = $('sheet-body');
  const y = body.scrollTop;
  if (S.sheet.kind === 'paper') {
    const p = paperById(S.sheet.id);
    if (!p) { closeSheet(); return; }
    fill(body, paperSheet(p));
  } else if (S.sheet.kind === 'add') fill(body, addSheet());
  else if (S.sheet.kind === 'filter') fill(body, filterSheet());
  else if (S.sheet.kind === 'settings') fill(body, settingsSheet());
  body.scrollTop = y;
}

const patch = (id, fn) => db.updatePaper(id, (cur) => { fn(cur); });

function openReader(p, highlightId) {
  saveUi();
  location.href = readerUrl(p.id, highlightId);
}

function paperSheet(p) {
  const status = p.status || 'unread';
  const here = hasPdfHere(p);
  const size = p.fileSize ? ` (${mb(p.fileSize)})` : '';
  const offline = navigator.onLine === false;
  let readLabel = 'Read';
  let note = '';
  if (!here && p.driveId) { readLabel = `Download and read${size}`; if (offline) note = 'You are offline, and this paper is not on this device yet.'; }
  if (!here && !p.driveId) {
    note = p.stub ? 'Saved as a link. Its details and PDF arrive after Papershelf has been open on your Mac.'
      : p.fileName ? 'Its PDF has not been uploaded from your Mac yet. Open Papershelf there once.'
        : 'This paper has no PDF. You can attach one in Papershelf on your Mac.';
  }
  const hs = sortHighlights(p.highlights);
  const tags = p.tags || [];
  const known = allTags(S.papers).map(([t]) => t).filter((t) => !tags.includes(t));
  const addTag = (input) => {
    const t = input.value.trim().replace(/^#/, '');
    if (!t) return;
    input.value = '';
    input.blur();
    patch(p.id, (cur) => { cur.tags = [...new Set([...(cur.tags || []), t])]; });
  };
  const tagInput = h('input', { type: 'text', placeholder: 'Add a tag', autocapitalize: 'off', autocomplete: 'off', enterkeyhint: 'done', list: 'tag-options',
    onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); addTag(e.target); } } });
  const notes = h('textarea', { placeholder: 'Your notes on this paper', value: p.notes || '' });
  const saveNotes = debounce(() => patch(p.id, (cur) => { cur.notes = notes.value; }), 700);
  notes.addEventListener('input', saveNotes);
  notes.addEventListener('blur', () => saveNotes.flush());

  const folderRows = (parentId, depth) => childrenOf(S.folders, parentId).flatMap((f) => [
    h('label.check', { style: { paddingLeft: `${depth * 18}px` } },
      h('input', { type: 'checkbox', checked: (p.folderIds || []).includes(f.id),
        onchange: (e) => patch(p.id, (cur) => {
          const set = new Set(cur.folderIds || []);
          if (e.target.checked) set.add(f.id); else set.delete(f.id);
          cur.folderIds = [...set];
        }) }),
      h('span', f.name)),
    ...folderRows(f.id, depth + 1),
  ]);
  const folderInput = h('input', { type: 'text', placeholder: 'New folder', enterkeyhint: 'done',
    onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); newFolder(); } } });
  async function newFolder() {
    const name = folderInput.value.trim();
    if (!name) return;
    folderInput.value = '';
    folderInput.blur();
    const folder = await db.putFolder({ id: db.newId(), name, parentId: null, createdAt: Date.now() });
    await patch(p.id, (cur) => { cur.folderIds = [...new Set([...(cur.folderIds || []), folder.id])]; });
  }

  return [
    h('h2.p-title', p.title),
    h('div.p-by', [authorLine(p.authors, 6), [p.venue, p.year].filter(Boolean).join(' ')].filter(Boolean).join(' · ')),
    h('div.p-actions',
      h('button.btn.primary', { disabled: !canRead(p) || (!here && offline), onclick: () => openReader(p) }, canRead(p) ? readLabel : 'No PDF yet'),
      h(`button.icon-btn${p.starred ? '.on' : ''}`, { 'aria-label': p.starred ? 'Remove star' : 'Star', 'aria-pressed': String(!!p.starred),
        onclick: () => patch(p.id, (cur) => { cur.starred = !cur.starred; }) }, icon('star', { size: 20, fill: !!p.starred }))),
    note ? h('p.p-note', note) : null,
    h('div.seg', { role: 'group', 'aria-label': 'Reading status' }, STATUSES.map((st) =>
      h(`button${status === st.id ? '.on' : ''}`, { 'aria-pressed': String(status === st.id), onclick: () => patch(p.id, (cur) => { cur.status = st.id; }) }, st.label))),

    p.driveId || here ? h('label.check', { style: { marginTop: '10px' } },
      h('input', { type: 'checkbox', checked: here || S.keep.has(p.id), disabled: here && !p.driveId,
        onchange: (e) => keepOnDevice(p, e.target.checked) }),
      h('span', `Keep on this device${size}`),
      here ? h('span.n', 'downloaded') : null) : null,

    h('div.sec', h('h3', h('span', 'Tags')),
      tags.length ? h('div.chipset', tags.map((t) => h('span.tagchip', t,
        h('button', { 'aria-label': `Remove tag ${t}`, onclick: () => patch(p.id, (cur) => { cur.tags = (cur.tags || []).filter((x) => x !== t); }) }, icon('close', { size: 13 }))))) : null,
      h('div.addline', tagInput, h('button.btn', { onclick: () => addTag(tagInput) }, 'Add')),
      h('datalist', { id: 'tag-options' }, known.map((t) => h('option', { value: t })))),

    h('div.sec', h('h3', h('span', 'Folders')),
      folderRows(null, 0),
      h('div.addline', folderInput, h('button.btn', { onclick: newFolder }, 'Create'))),

    h('div.sec', h('h3', h('span', 'Notes')), notes),

    hs.length ? h('div.sec',
      h('h3', h('span', `Highlights (${hs.length})`),
        h('button.linkish', { onclick: async () => { await navigator.clipboard.writeText(highlightsMarkdown(p)); toast('Highlights copied as Markdown.'); } }, 'Copy all')),
      hs.map((x) => h('button.hl', { style: { '--c': colorCss(x.color) }, disabled: !canRead(p), onclick: () => openReader(p, x.id) }, x.text, h('small', highlightPlace(x))))) : null,

    p.abstract ? h('div.sec', h('h3', h('span', 'Abstract')),
      h('div.abstract.clamped', { onclick: (e) => e.currentTarget.classList.toggle('clamped') }, p.abstract)) : null,

    h('div.sec', h('h3', h('span', 'Details')),
      h('div.facts',
        h('div', h('span.k', 'Added'), h('span.v', shortDate(p.addedAt))),
        p.pages ? h('div', h('span.k', 'Pages'), h('span.v', String(p.pages))) : null,
        // Only a web address becomes a link: the record may come from another device.
        /^https?:\/\//i.test(p.url || '') ? h('div', h('span.k', 'Source'), h('span.v', h('a', { href: p.url, target: '_blank', rel: 'noopener noreferrer' }, p.url.replace(/^https?:\/\//i, '')))) : null,
        p.doi ? h('div', h('span.k', 'DOI'), h('span.v', h('a', { href: `https://doi.org/${p.doi}`, target: '_blank', rel: 'noopener' }, p.doi))) : null)),
  ];
}

async function keepOnDevice(p, on) {
  await store.setKeep(p.id, on);
  if (on && !hasPdfHere(p)) {
    toast('Downloading in the background.');
    S.auto?.now();
  } else if (!on && hasPdfHere(p) && p.driveId) {
    await store.dropPdf(p.id);
    toast('Removed from this device. It stays in your library.');
  }
  await reload();
}

// --- add -------------------------------------------------------------------------------------

const ADD = { busy: false, result: null, text: '' };

function addSheet() {
  const input = h('input', { type: 'url', inputmode: 'url', placeholder: 'Link, arXiv number or DOI', value: ADD.text, autocapitalize: 'off', autocomplete: 'off', spellcheck: false, enterkeyhint: 'go',
    oninput: (e) => { ADD.text = e.target.value; },
    onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); addText(); } } });
  let result = null;
  if (ADD.result) {
    const r = ADD.result;
    const words = {
      saved: 'Saved, with its PDF.',
      duplicate: 'Already in your library.',
      link: 'Saved as a link. Its details and PDF arrive after Papershelf has been open on your Mac.',
    };
    result = h(`div.result${r.ok ? '' : '.bad'}`,
      r.ok ? [h('b', r.paper.title), h('div', words[r.status] || 'Saved.'),
        h('button.linkish', { style: { marginTop: '6px' }, onclick: () => openSheet({ kind: 'paper', id: r.paper.id }) }, 'Open')] : r.error);
  }
  return [
    h('p.p-note', { style: { margin: '4px 0 12px' } }, 'arXiv papers are saved completely. Other links are saved now and completed by your Mac.'),
    h('div.addline', input, h('button.btn.primary', { disabled: ADD.busy, onclick: addText }, ADD.busy ? 'Adding…' : 'Add')),
    h('div.or', 'or'),
    h('button.btn.wide', { disabled: ADD.busy, onclick: () => $('file-input').click() }, 'Choose a PDF from this device'),
    result,
  ];
}

async function runAdd(work) {
  if (ADD.busy) return;
  ADD.busy = true;
  ADD.result = null;
  renderSheet({ force: true });
  try {
    ADD.result = await work(await import('../lib/webadd.js'));
    if (ADD.result.ok) ADD.text = '';
  } catch (e) {
    ADD.result = { ok: false, error: e?.message || 'That did not work.' };
  }
  ADD.busy = false;
  await reload();
  if (S.sheet?.kind === 'add') renderSheet({ force: true });
}

const addText = () => runAdd((m) => m.addFromText(ADD.text));
$('file-input').addEventListener('change', (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (file) runAdd((m) => m.addFromFile(file));
});

// --- folders, tags, sorting ---------------------------------------------------------------------

function filterSheet() {
  const pick = (view) => { closeSheet(); setView(view); };
  const count = (view) => S.papers.filter((p) => inView(p, view)).length;
  const isOn = (view) => S.view.kind === view.kind && S.view.id === view.id;
  const folderRows = (parentId, depth) => childrenOf(S.folders, parentId).flatMap((f) => {
    const view = { kind: 'folder', id: f.id };
    return [h(`button.navrow${isOn(view) ? '.on' : ''}`, { style: { paddingLeft: `${4 + depth * 18}px` }, onclick: () => pick(view) },
      icon('folder', { size: 18 }), h('span', f.name), h('span.n', String(count(view)))), ...folderRows(f.id, depth + 1)];
  });
  const tags = allTags(S.papers);
  return [
    h('div.sec', { style: { marginTop: '6px' } }, h('h3', h('span', 'Sort by')),
      h('div.seg', [['added', 'Newest'], ['title', 'Title'], ['year', 'Year'], ['author', 'Author']].map(([id, label]) =>
        h(`button${S.sort === id ? '.on' : ''}`, { onclick: () => { S.sort = id; saveUi(); render(); } }, label)))),
    h('div.sec', h('h3', h('span', 'Folders')),
      S.folders.length ? folderRows(null, 0) : h('p.p-note', 'No folders yet. Create one from a paper’s details.')),
    h('div.sec', h('h3', h('span', 'Tags')),
      tags.length ? tags.map(([t, n]) => { const view = { kind: 'tag', id: t }; return h(`button.navrow${isOn(view) ? '.on' : ''}`, { onclick: () => pick(view) }, icon('tag', { size: 18 }), h('span', t), h('span.n', String(n))); })
        : h('p.p-note', 'No tags yet.')),
  ];
}

// --- sync and storage ----------------------------------------------------------------------------

let account = null;

function settingsSheet() {
  const cached = Object.entries(S.cached);
  const size = cached.reduce((n, [, v]) => n + (v.size || 0), 0);
  const list = rows().filter((p) => p.driveId && !hasPdfHere(p));
  const listSize = list.reduce((n, p) => n + (p.fileSize || 0), 0);
  const unsent = S.papers.filter((p) => hasPdfHere(p) && !p.driveId).length;
  if (!S.connected) {
    return [h('p.p-note', { style: { margin: '4px 0 14px' } }, 'Sign in with the Google account you connected in Papershelf on your Mac.'),
      h('button.btn.primary.wide', { disabled: !S.configured, onclick: signIn }, 'Sign in with Google')];
  }
  return [
    h('div.facts',
      h('div', h('span.k', 'Status'), h('span.v', syncText())),
      account ? h('div', h('span.k', 'Account'), h('span.v', account.email || account.name)) : null,
      h('div', h('span.k', 'Library'), h('span.v', `${S.papers.length} papers`)),
      h('div', h('span.k', 'On this device'), h('span.v', `${cached.length} PDF${cached.length === 1 ? '' : 's'}${size ? `, ${mb(size)}` : ''}`)),
      unsent ? h('div', h('span.k', 'Waiting'), h('span.v', `${unsent} paper${unsent > 1 ? 's' : ''} saved here still to send`)) : null),
    h('div.stack',
      S.sync.phase === 'signin'
        ? h('button.btn.primary.wide', { onclick: signIn }, 'Sign in again')
        : h('button.btn.primary.wide', { disabled: S.sync.phase === 'syncing', onclick: () => S.auto?.now() }, S.sync.phase === 'syncing' ? 'Syncing…' : 'Sync now'),
      list.length ? h('button.btn.wide', { onclick: () => keepList(list, listSize) }, `Download the ${list.length} paper${list.length > 1 ? 's' : ''} in this list${listSize ? ` (${mb(listSize)})` : ''}`) : null,
      cached.length ? h('button.btn.wide', { onclick: removeDownloads }, 'Remove downloaded papers from this device') : null,
      h('button.btn.wide.danger', { onclick: signOut }, 'Sign out')),
    h('p.p-note', { style: { marginTop: '14px' } }, 'Papers you open are kept on this device so they open again without a connection. Highlights and changes made offline are sent the next time you are online.'),
  ];
}

async function loadAccount() {
  if (account || !S.connected) return;
  try { account = await driveAccount(); } catch { account = null; }
  if (S.sheet?.kind === 'settings') renderSheet();
}

async function keepList(list, size) {
  if (!confirm(`Download ${list.length} paper${list.length > 1 ? 's' : ''}${size ? ` (${mb(size)})` : ''} to this device?`)) return;
  for (const p of list) await store.setKeep(p.id, true);
  closeSheet();
  toast('Downloading in the background.');
  await reload();
  S.auto?.now();
}

async function removeDownloads() {
  if (!confirm('Remove the downloaded papers from this device?\n\nThey stay in your library and can be downloaded again.')) return;
  const unsent = new Set(S.papers.filter((p) => hasPdfHere(p) && !p.driveId).map((p) => p.id));
  for (const id of await store.keepIds()) await store.setKeep(id, false);
  const freed = await store.clearPdfs(unsent);
  toast(`Removed. ${mb(freed)} freed.`);
  await reload();
}

async function signIn() {
  saveUi();
  try { await gauth.signIn(); } catch (e) { toast(e?.message || 'Could not start the Google sign-in.'); }
}

async function signOut() {
  if (!confirm('Sign out of Google on this device?\n\nThe library stays on this device, but it stops syncing until you sign in again.')) return;
  await gauth.signOut();
  account = null;
  closeSheet();
  await refreshSync();
  render();
}

// --- misc ----------------------------------------------------------------------------------------

let toastTimer = null;
function toast(message) {
  const el = $('toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3600);
}

fill($('search-icon'), icon('search', { size: 18 }));
fill($('add-btn'), icon('plus', { size: 22 }));
fill($('filter-btn'), icon('filter', { size: 20 }));
fill($('sheet-close'), icon('close', { size: 20 }));
$('search').value = S.query;
$('search').addEventListener('input', debounce((e) => { S.query = e.target.value.trim(); saveUi(); renderList(); }, 140));
$('search').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.blur(); });
$('add-btn').addEventListener('click', () => { ADD.result = null; openSheet({ kind: 'add' }); });
$('filter-btn').addEventListener('click', () => openSheet({ kind: 'filter' }));
$('sync-btn').addEventListener('click', () => { openSheet({ kind: 'settings' }); loadAccount(); });
$('sheet-close').addEventListener('click', closeSheet);
$('scrim').addEventListener('click', closeSheet);
$('list').addEventListener('click', (e) => {
  const row = e.target.closest('.row');
  if (row) openSheet({ kind: 'paper', id: row.dataset.id });
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && S.sheet) closeSheet(); });
window.addEventListener('pagehide', saveUi);
window.addEventListener('online', () => { renderChrome(); renderWelcome(); });
window.addEventListener('offline', () => { renderChrome(); renderWelcome(); if (S.sheet) renderSheet(); });
// Coming back from the reader with the page restored from memory: show what changed there.
window.addEventListener('pageshow', (e) => { if (e.persisted) reload(); });
setInterval(() => { if (document.visibilityState === 'visible') renderChrome(); }, 60000);

async function init() {
  const back = await gauth.completeRedirect().catch(() => null);
  await refreshSync();
  await reload();
  try { const y = JSON.parse(sessionStorage.getItem(UI_KEY) || '{}').y; if (y) scrollTo(0, y); } catch {}

  if (back?.ok) { S.firstSync = !S.papers.length; renderWelcome(); if (S.papers.length) toast('Signed in.'); }
  else if (back && !back.silent) toast(back.error === 'access_denied' ? 'Google sign-in was cancelled.' : 'Google sign-in did not complete.');

  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    navigator.serviceWorker.register('sw.js').catch((e) => console.warn('Papershelf: offline support is unavailable', e));
  }
  store.askToPersist();

  // The Google token lasts about an hour. When it has run out, one quick trip to Google
  // and back renews it without asking anything, as long as the Google session is alive.
  if (S.configured && S.connected && !back && navigator.onLine !== false && !(await gauth.accessToken()) && gauth.maySilentlyRenew()) {
    saveUi();
    await gauth.beginRedirect({ silent: true });
    return;
  }
  if (S.configured) S.auto = startAutoSync(webPlatform);
}

init();
