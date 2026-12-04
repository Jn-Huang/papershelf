import {
  h, fill, icon, debounce, authorLine, shortDate, ago, STATUSES, colorCss, readerUrl, downloadText,
} from '../lib/util.js';
import { childrenOf, descendants, folderPath, allTags } from '../lib/paper.js';
import * as db from '../lib/db.js';
import * as files from '../lib/files.js';
import { highlightsMarkdown, markdownFileName, sortHighlights, highlightPlace } from '../lib/md.js';
import '../lib/theme.js'; // the page color picked in the reader also darkens the library
import * as gauth from '../lib/gauth.js';
import { startAutoSync, getSyncState, driveAccount } from '../lib/sync.js';
import { extPlatform } from '../lib/platform-ext.js';
import { PHONE_URL } from '../config.js';

const $ = (id) => document.getElementById(id);
const DRAG_TYPE = 'application/x-papershelf-ids';

const S = {
  papers: [],
  folders: [],
  view: { kind: 'all' },
  query: '',
  sort: 'added',
  selected: new Set(),
  anchor: null,        // last clicked paper id, for shift-click ranges
  rows: [],            // what the list currently shows: [{p, snippet}]
  fulltext: null,      // Map(id -> {text, lower}), loaded on first search
  storage: { state: 'none', name: null },
  editing: null,       // folder being renamed/created: {id, parentId}
  collapsed: new Set(),
  detailsFor: null,
};

// --- data ---------------------------------------------------------------------

async function reload() {
  [S.papers, S.folders] = await Promise.all([db.listPapers(), db.listFolders()]);
  const ids = new Set(S.papers.map((p) => p.id));
  for (const id of [...S.selected]) if (!ids.has(id)) S.selected.delete(id);
  if (S.view.kind === 'folder' && !S.folders.some((f) => f.id === S.view.id)) S.view = { kind: 'all' };
  renderAll();
  if ($('sync-dialog').open) renderSyncDialog();
  // A paper saved while the folder was not writable from the background: move it in now.
  if (S.storage.state === 'granted' && S.papers.some((p) => p.fileName && p.fileLoc === 'staged')) {
    files.flushStaged().catch(() => {});
  }
}
const reloadSoon = debounce(reload, 60);
const rerenderListSoon = debounce(() => renderList(), 400);

db.onChange(async (msg) => {
  if (msg.what === 'fulltext') {
    // Keep the loaded search text current one paper at a time; reloading all of it per
    // paper would stall the page while hundreds of PDFs are being indexed.
    if (!S.fulltext) return;
    if (!msg.id) { S.fulltext = null; if (S.query) ensureFulltext(); return; }
    const rec = await db.getFulltext(msg.id);
    if (rec && S.fulltext) S.fulltext.set(rec.id, { text: rec.text, lower: rec.text.toLowerCase() });
    if (S.query) rerenderListSoon();
    return;
  }
  if (msg.what === 'sync') { refreshSync(); return; }
  if (msg.what === 'storage') refreshStorage();
  reloadSoon();
});

const paperById = (id) => S.papers.find((p) => p.id === id);
// --- filtering, search, sort ----------------------------------------------------

function inView(p, view = S.view) {
  switch (view.kind) {
    case 'unsorted': return !p.folderIds?.length;
    case 'starred': return !!p.starred;
    case 'status': return (p.status || 'unread') === view.id;
    case 'folder': { const ids = descendants(S.folders, view.id); return !!p.folderIds?.some((f) => ids.has(f)); }
    case 'tag': return !!p.tags?.includes(view.id);
    default: return true;
  }
}

const metaCache = new Map();
function metaText(p) {
  const hit = metaCache.get(p.id);
  if (hit && hit.at === p.updatedAt) return hit.text;
  const text = [p.title, (p.authors || []).join(' '), p.venue, p.year, (p.tags || []).join(' '), p.abstract, p.notes, p.doi, p.arxivId]
    .filter(Boolean).join(' \n ').toLowerCase();
  metaCache.set(p.id, { at: p.updatedAt, text });
  return text;
}

async function ensureFulltext() {
  if (S.fulltext) return;
  const map = new Map();
  for (const rec of await db.allFulltext()) map.set(rec.id, { text: rec.text, lower: rec.text.toLowerCase() });
  S.fulltext = map;
  renderList();
}

function snippetFor(ft, terms) {
  const term = terms.find((t) => ft.lower.includes(t));
  if (!term) return null;
  const at = ft.lower.indexOf(term);
  const start = Math.max(0, at - 70);
  const end = Math.min(ft.text.length, at + term.length + 110);
  return {
    before: (start > 0 ? '…' : '') + ft.text.slice(start, at),
    match: ft.text.slice(at, at + term.length),
    after: ft.text.slice(at + term.length, end) + (end < ft.text.length ? '…' : ''),
  };
}

const firstAuthorKey = (p) => {
  const a = (p.authors?.[0] || '').trim().split(' ');
  return (a[a.length - 1] || '￿').toLowerCase();
};

const SORTS = {
  added: (a, b) => (b.addedAt || 0) - (a.addedAt || 0),
  title: (a, b) => (a.title || '').localeCompare(b.title || '', undefined, { sensitivity: 'base' }),
  year: (a, b) => (b.year || 0) - (a.year || 0) || (b.addedAt || 0) - (a.addedAt || 0),
  author: (a, b) => firstAuthorKey(a).localeCompare(firstAuthorKey(b)) || (b.year || 0) - (a.year || 0),
};

function computeRows() {
  const terms = S.query.toLowerCase().split(/\s+/).filter(Boolean);
  const rows = [];
  for (const p of S.papers) {
    if (!inView(p)) continue;
    if (!terms.length) { rows.push({ p, rank: 0 }); continue; }
    const meta = metaText(p);
    if (terms.every((t) => meta.includes(t))) { rows.push({ p, rank: 0 }); continue; }
    const ft = S.fulltext?.get(p.id);
    if (ft && terms.every((t) => meta.includes(t) || ft.lower.includes(t))) {
      rows.push({ p, rank: 1, snippet: snippetFor(ft, terms.filter((t) => !meta.includes(t))) });
    }
  }
  const cmp = SORTS[S.sort] || SORTS.added;
  rows.sort((a, b) => a.rank - b.rank || cmp(a.p, b.p));
  return rows;
}

// --- rendering: sidebar -----------------------------------------------------------

function setView(view) {
  S.view = view;
  S.selected.clear();
  S.anchor = null;
  renderAll();
}

const sameView = (a, b) => a.kind === b.kind && (a.id ?? null) === (b.id ?? null);

function navItem(view, iconEl, label, count) {
  return h(`div.nav-item${sameView(S.view, view) ? '.active' : ''}`, { onclick: () => setView(view) },
    iconEl, h('span.name', label), h('span.count', count || ''));
}

function acceptPaperDrop(el, onDropIds) {
  el.addEventListener('dragover', (e) => {
    if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    el.classList.add('drop');
  });
  el.addEventListener('dragleave', () => el.classList.remove('drop'));
  el.addEventListener('drop', (e) => {
    el.classList.remove('drop');
    const raw = e.dataTransfer.getData(DRAG_TYPE);
    if (!raw) return;
    e.preventDefault();
    onDropIds(JSON.parse(raw));
  });
}

function folderNameInput(folder) {
  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    const name = input.value.trim();
    const editing = S.editing;
    S.editing = null;
    if (save && name && editing) {
      if (editing.id === 'new') {
        await db.putFolder({ id: db.newId(), name, parentId: editing.parentId || null, createdAt: Date.now() });
      } else if (name !== folder.name) {
        await db.putFolder({ ...folder, name });
      }
    }
    renderSidebar();
  };
  const input = h('input', {
    type: 'text', value: folder?.name || '', placeholder: 'Folder name',
    onkeydown: (e) => { if (e.key === 'Enter') finish(true); else if (e.key === 'Escape') finish(false); e.stopPropagation(); },
    onblur: () => finish(true),
    onclick: (e) => e.stopPropagation(),
  });
  queueMicrotask(() => { input.focus(); input.select(); });
  return input;
}

function folderRows(parentId, depth) {
  const out = [];
  for (const f of childrenOf(S.folders, parentId)) {
    const kids = childrenOf(S.folders, f.id);
    const creatingChild = S.editing?.id === 'new' && S.editing.parentId === f.id;
    const open = !S.collapsed.has(f.id) || creatingChild;
    const ids = descendants(S.folders, f.id);
    const count = S.papers.filter((p) => p.folderIds?.some((x) => ids.has(x))).length;
    const view = { kind: 'folder', id: f.id };
    const row = h(`div.nav-item${sameView(S.view, view) ? '.active' : ''}`, {
      style: { paddingLeft: `${8 + depth * 14}px` },
      onclick: () => setView(view),
      oncontextmenu: (e) => { e.preventDefault(); folderMenu(e, f); },
    },
      h(`button.twisty${kids.length || creatingChild ? (open ? '.open' : '') : '.leaf'}`, {
        'aria-label': open ? 'Collapse' : 'Expand',
        onclick: (e) => {
          e.stopPropagation();
          if (S.collapsed.has(f.id)) S.collapsed.delete(f.id); else S.collapsed.add(f.id);
          renderSidebar();
        },
      }, icon('chevron', { size: 12 })),
      icon('folder'),
      S.editing?.id === f.id
        ? folderNameInput(f)
        : [
          h('span.name', { title: f.name }, f.name),
          h('button.icon-btn.more', { 'aria-label': `Folder actions for ${f.name}`, onclick: (e) => { e.stopPropagation(); folderMenu(e, f); } }, icon('more')),
          h('span.count', count || ''),
        ]);
    acceptPaperDrop(row, (paperIds) => addToFolder(paperIds, f.id));
    out.push(row);
    if (open) {
      out.push(...folderRows(f.id, depth + 1));
      if (creatingChild) out.push(newFolderRow(depth + 1));
    }
  }
  return out;
}

function newFolderRow(depth) {
  return h('div.nav-item', { style: { paddingLeft: `${8 + depth * 14}px` } },
    h('button.twisty.leaf'), icon('folder'), folderNameInput(null));
}

function folderMenu(event, f) {
  showMenu(event, [
    { label: 'New subfolder', action: () => { S.collapsed.delete(f.id); S.editing = { id: 'new', parentId: f.id }; renderSidebar(); } },
    { label: 'Rename', action: () => { S.editing = { id: f.id }; renderSidebar(); } },
    {
      label: 'Delete folder', danger: true, action: async () => {
        const nested = descendants(S.folders, f.id).size - 1;
        const msg = `Delete the folder "${f.name}"${nested ? ` and its ${nested} subfolder${nested > 1 ? 's' : ''}` : ''}?\n\nThe papers stay in your library.`;
        if (confirm(msg)) await db.deleteFolder(f.id);
      },
    },
  ]);
}

function renderSidebar() {
  const count = (view) => S.papers.filter((p) => inView(p, view)).length;
  const tags = allTags(S.papers);
  fill($('nav'),
    navItem({ kind: 'all' }, icon('stack'), 'All papers', S.papers.length),
    navItem({ kind: 'unsorted' }, icon('inbox'), 'Unsorted', count({ kind: 'unsorted' })),
    navItem({ kind: 'starred' }, icon('star'), 'Starred', count({ kind: 'starred' })),

    h('div.nav-title', 'Status'),
    STATUSES.map((s) => navItem({ kind: 'status', id: s.id }, h(`span.dot.${s.id}`), s.label, count({ kind: 'status', id: s.id }))),

    h('div.nav-title', 'Folders',
      h('button.icon-btn', { title: 'New folder', 'aria-label': 'New folder', onclick: () => { S.editing = { id: 'new', parentId: null }; renderSidebar(); } }, icon('plus', { size: 14 }))),
    folderRows(null, 0),
    S.editing?.id === 'new' && !S.editing.parentId ? newFolderRow(0) : null,
    !S.folders.length && !S.editing ? h('div.nav-empty', 'Drag papers onto a folder to file them.') : null,

    h('div.nav-title', 'Tags'),
    tags.map(([t, n]) => navItem({ kind: 'tag', id: t }, icon('tag'), t, n)),
    !tags.length ? h('div.nav-empty', 'Add tags from a paper’s details.') : null,
  );
}

// --- rendering: storage ----------------------------------------------------------------

async function refreshStorage() {
  S.storage = await files.folderStatus();
  renderStorage();
}

async function chooseFolder() {
  try {
    const name = await files.pickFolder();
    toast(`Papers are now kept in “${name}”.`);
  } catch (e) {
    if (e?.name !== 'AbortError') toast(e?.message || 'That folder cannot be used. Pick a subfolder such as Documents/Papers.');
  }
  await refreshStorage();
  backfillIndex();
  scanFolder().catch(() => {});
}

async function reconnect() {
  try {
    const state = await files.requestAccess();
    if (state !== 'granted') toast('Folder access was not granted.');
  } catch (e) {
    toast(e?.message || 'Could not reconnect the folder.');
  }
  await refreshStorage();
  backfillIndex();
  scanFolder().catch(() => {});
}

function renderStorage() {
  const { state, name } = S.storage;
  const staged = S.papers.filter((p) => p.fileName && p.fileLoc === 'staged').length;
  const stagedNote = staged ? ` ${staged} paper${staged > 1 ? 's are' : ' is'} kept inside Chrome until then.` : '';
  const footer = $('storage');
  footer.className = state === 'granted' ? '' : 'attention';
  let storageBanner = null;

  if (state === 'none') {
    storageBanner = h('div.banner',
      h('div.text', h('b', 'Choose where your papers are kept'),
        h('span', `Pick or create a folder such as Documents/Papers. PDFs and your library index are stored there as normal files.${stagedNote}`)),
      h('button.btn.primary', { onclick: chooseFolder }, 'Choose folder…'));
    footer.replaceChildren(icon('alert'), h('span.name', 'No papers folder yet'));
  } else if (state === 'missing') {
    storageBanner = h('div.banner.warn',
      h('div.text', h('b', `Your papers folder “${name}” cannot be found`),
        h('span', `It was moved, renamed or deleted. Choose it again, or another folder; your library is kept.${stagedNote}`)),
      h('button.btn.primary', { onclick: chooseFolder }, 'Choose folder…'));
    footer.replaceChildren(icon('alert'), h('span.name', { title: name }, name),
      h('button.btn.small', { onclick: chooseFolder }, 'Choose folder…'));
  } else if (state !== 'granted') {
    storageBanner = h('div.banner.warn',
      h('div.text', h('b', `Reconnect your papers folder “${name}”`),
        h('span', `Chrome asks again after a restart. Choose “Allow on every visit” and it stops asking.${stagedNote}`)),
      h('button.btn.primary', { onclick: reconnect }, 'Reconnect'));
    footer.replaceChildren(icon('alert'), h('span.name', { title: name }, name),
      h('button.btn.small', { onclick: reconnect }, 'Reconnect'));
  } else {
    footer.replaceChildren(icon('folder'), h('span.name', { title: `Papers folder: ${name}` }, name),
      h('button.btn.small', { onclick: chooseFolder, title: 'Use a different folder' }, 'Change'));
  }

  fill($('banner'), storageBanner, syncBanner());
}

// --- rendering: list ------------------------------------------------------------------

function viewTitle() {
  const v = S.view;
  if (v.kind === 'unsorted') return 'Unsorted';
  if (v.kind === 'starred') return 'Starred';
  if (v.kind === 'status') return STATUSES.find((s) => s.id === v.id)?.label || 'Status';
  if (v.kind === 'folder') return folderPath(S.folders, v.id);
  if (v.kind === 'tag') return `#${v.id}`;
  return 'All papers';
}

function paperRow({ p, snippet }) {
  const status = p.status || 'unread';
  return h(`div.paper${S.selected.has(p.id) ? '.selected' : ''}`, {
    role: 'option',
    'aria-selected': S.selected.has(p.id) ? 'true' : 'false',
    draggable: true,
    dataset: { id: p.id },
  },
    h(`button.icon-btn.star${p.starred ? '.on' : ''}`, {
      title: p.starred ? 'Remove star' : 'Star', 'aria-label': p.starred ? 'Remove star' : 'Star',
      onclick: (e) => { e.stopPropagation(); db.updatePaper(p.id, (cur) => { cur.starred = !cur.starred; }); },
    }, icon('star', { fill: p.starred })),
    h(`div.title${status === 'done' ? '.done' : ''}`, p.title),
    h('div.side',
      status !== 'unread' ? h(`span.status-chip.${status}`, STATUSES.find((s) => s.id === status).label) : null,
      h('span', shortDate(p.addedAt))),
    h('div.meta',
      h('span.by', [authorLine(p.authors), [p.venue, p.year].filter(Boolean).join(' ')].filter(Boolean).join(' · ') || 'No author information'),
      (p.tags || []).map((t) => h('span.chip', `#${t}`)),
      p.highlights?.length ? h('span.chip.hl', { title: 'Highlights' }, icon('pen', { size: 11 }), String(p.highlights.length)) : null,
      !p.fileName ? h('span.chip.warn', 'No PDF') : null),
    snippet ? h('div.snippet', snippet.before, h('mark', snippet.match), snippet.after) : null);
}

function renderList() {
  S.rows = computeRows();
  $('heading').replaceChildren(
    h('h1', viewTitle()),
    h('span.count', S.query ? `${S.rows.length} match${S.rows.length === 1 ? '' : 'es'}` : `${S.rows.length} paper${S.rows.length === 1 ? '' : 's'}`));
  const list = $('list');
  if (!S.rows.length) {
    list.replaceChildren(emptyState());
    return;
  }
  const top = list.scrollTop;
  list.replaceChildren(...S.rows.map(paperRow));
  list.scrollTop = top;
}

function emptyState() {
  if (S.query) return h('div.empty', h('h2', 'Nothing matches'), h('div', `No paper in ${viewTitle()} matches “${S.query}”.`));
  if (S.papers.length) return h('div.empty', h('h2', 'Nothing here yet'), h('div', 'Drag papers from another view onto this folder, or change them from the details panel.'));
  return h('div.empty',
    h('h2', 'Your shelf is empty'),
    h('div', 'Open a paper in Chrome (an arXiv page, a conference page or a PDF) and click the Papershelf icon in the toolbar. You can also drop PDF files anywhere on this page.'));
}

function renderAll() {
  renderSidebar();
  renderStorage();
  renderList();
  renderDetails();
}

// --- selection ------------------------------------------------------------------------

function select(id, { toggle = false, range = false } = {}) {
  if (range && S.anchor) {
    const ids = S.rows.map((r) => r.p.id);
    const a = ids.indexOf(S.anchor);
    const b = ids.indexOf(id);
    if (a >= 0 && b >= 0) {
      S.selected = new Set(ids.slice(Math.min(a, b), Math.max(a, b) + 1));
    }
  } else if (toggle) {
    if (S.selected.has(id)) S.selected.delete(id); else S.selected.add(id);
    S.anchor = id;
  } else {
    S.selected = new Set([id]);
    S.anchor = id;
  }
  paintSelection();
  renderDetails();
}

/** Selection only changes row classes; rebuilding hundreds of rows per click is noticeable. */
function paintSelection() {
  for (const row of $('list').querySelectorAll('.paper')) {
    const on = S.selected.has(row.dataset.id);
    row.classList.toggle('selected', on);
    row.setAttribute('aria-selected', String(on));
  }
}

function openPaper(p, highlightId) {
  if (!p?.fileName) { toast('This paper has no PDF yet. Attach one from the details panel.'); return; }
  chrome.tabs.create({ url: readerUrl(p.id, highlightId) });
}

$('list').addEventListener('click', (e) => {
  const row = e.target.closest('.paper');
  if (!row) {
    if (S.selected.size) { S.selected.clear(); paintSelection(); renderDetails(); }
    return;
  }
  const id = row.dataset.id;
  const plain = !(e.metaKey || e.ctrlKey || e.shiftKey);
  // Double-click opens. This is read from the click itself: a data change can redraw the
  // list between the clicks, so a separate dblclick event could land on a row that no longer exists.
  if (e.detail === 2 && plain && !e.target.closest('.star')) { openPaper(paperById(id)); return; }
  if (plain && S.selected.size === 1 && S.selected.has(id)) return;
  select(id, { toggle: e.metaKey || e.ctrlKey, range: e.shiftKey });
});

$('list').addEventListener('dragstart', (e) => {
  const row = e.target.closest?.('.paper');
  if (!row) return;
  const id = row.dataset.id;
  const ids = S.selected.has(id) ? [...S.selected] : [id];
  e.dataTransfer.setData(DRAG_TYPE, JSON.stringify(ids));
  e.dataTransfer.effectAllowed = 'copy';
});

$('list').addEventListener('keydown', (e) => {
  const ids = S.rows.map((r) => r.p.id);
  if (!ids.length) return;
  const cur = ids.indexOf(S.anchor);
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const next = Math.max(0, Math.min(ids.length - 1, cur + (e.key === 'ArrowDown' ? 1 : -1)));
    select(ids[cur < 0 ? 0 : next]);
    $('list').querySelector('.paper.selected')?.scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'Enter' && S.selected.size === 1) {
    openPaper(paperById([...S.selected][0]));
  } else if ((e.key === 'Backspace' || e.key === 'Delete') && S.selected.size) {
    deletePapers([...S.selected]);
  } else if (e.key === 'a' && (e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    S.selected = new Set(ids);
    paintSelection();
    renderDetails();
  }
});

// --- actions --------------------------------------------------------------------------

async function addToFolder(paperIds, folderId) {
  let added = 0;
  for (const id of paperIds) {
    await db.updatePaper(id, (cur) => {
      cur.folderIds = cur.folderIds || [];
      if (!cur.folderIds.includes(folderId)) { cur.folderIds.push(folderId); added++; }
    });
  }
  const name = S.folders.find((f) => f.id === folderId)?.name || 'folder';
  toast(added ? `Added ${added} paper${added > 1 ? 's' : ''} to “${name}”.` : `Already in “${name}”.`);
}

async function deletePapers(ids) {
  const papers = ids.map(paperById).filter(Boolean);
  if (!papers.length) return;
  const what = papers.length === 1 ? `“${papers[0].title}”` : `${papers.length} papers`;
  if (!confirm(`Delete ${what} from your library?\n\nThe PDF and its highlights are removed from your papers folder too. This cannot be undone.`)) return;
  let leftBehind = 0;
  const orphans = [];
  for (const p of papers) {
    if (!(await files.removePdf(p))) { leftBehind++; if (p.fileName && p.fileLoc === 'folder') orphans.push(p.fileName); }
    await db.deletePaper(p.id);
  }
  await ignoreFiles(orphans); // the folder scan must not bring them back as new papers
  S.selected.clear();
  toast(leftBehind
    ? `Deleted. ${leftBehind} PDF file${leftBehind > 1 ? 's' : ''} could not be removed because the folder is not connected.`
    : `Deleted ${what}.`);
}

async function importFiles(fileList, { attachTo = null } = {}) {
  const pdfs = [...fileList].filter((f) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name));
  if (!pdfs.length) { toast('Only PDF files can be added.'); return; }
  const { ingestFile, attachFile } = await import('../lib/ingest.js');
  if (attachTo) {
    toast('Attaching PDF…', { sticky: true });
    const res = await attachFile(attachTo, pdfs[0]);
    toast(res.ok ? 'PDF attached.' : res.error);
    return;
  }
  const folderId = S.view.kind === 'folder' ? S.view.id : null;
  let saved = 0;
  let dupes = 0;
  const errors = [];
  for (const [i, file] of pdfs.entries()) {
    toast(`Adding ${i + 1} of ${pdfs.length}: ${file.name}`, { sticky: true });
    try {
      const res = await ingestFile(file, { folderId });
      if (!res.ok) errors.push(res.error);
      else if (res.status === 'duplicate') dupes++;
      else saved++;
    } catch (e) {
      errors.push(`${file.name}: ${e?.message || e}`);
    }
  }
  const parts = [];
  if (saved) parts.push(`Added ${saved} paper${saved > 1 ? 's' : ''}`);
  if (dupes) parts.push(`${dupes} already in your library`);
  if (errors.length) parts.push(errors[0]);
  toast(`${parts.join(' · ')}.`.replace(/\.\.$/, '.'));
}

// --- rendering: details -----------------------------------------------------------------

function field(label, control) {
  return h('label.field', h('span.label', label), control);
}

function folderOptions() {
  const out = [];
  const walk = (parentId, depth) => {
    for (const f of childrenOf(S.folders, parentId)) {
      out.push({ id: f.id, label: `${' '.repeat(depth)}${f.name}` });
      walk(f.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}

function tagInput(onAdd) {
  const listId = 'tag-suggestions';
  const input = h('input', {
    type: 'text', placeholder: 'Add tag', 'aria-label': 'Add tag',
    onkeydown: (e) => {
      if (e.key === 'Enter' || e.key === ',') {
        e.preventDefault();
        const tag = input.value.trim().replace(/^#/, '').replace(/,/g, '');
        if (tag) onAdd(tag);
        input.value = '';
      }
    },
  });
  input.setAttribute('list', listId);
  return [input, h('datalist', { id: listId }, allTags(S.papers).map(([t]) => h('option', { value: t })))];
}

function detailsBusy() {
  const el = document.activeElement;
  return el && $('details').contains(el) && /^(INPUT|TEXTAREA)$/.test(el.tagName);
}

function renderDetails({ force = false } = {}) {
  const panel = $('details');
  const key = [...S.selected].join(',');
  // Don't rebuild the form under the user's cursor when unrelated data changes.
  if (!force && key === S.detailsFor && detailsBusy()) { S.detailsStale = true; return; }
  const samePaper = key === S.detailsFor;
  S.detailsFor = key;
  S.detailsStale = false;
  if (!S.selected.size) { panel.hidden = true; panel.replaceChildren(); return; }
  panel.hidden = false;
  if (S.selected.size > 1) { panel.replaceChildren(...bulkDetails([...S.selected])); return; }
  const p = paperById([...S.selected][0]);
  if (!p) { panel.hidden = true; return; }
  const scroll = samePaper ? panel.querySelector('.d-body')?.scrollTop || 0 : 0;
  panel.replaceChildren(...paperDetails(p));
  panel.querySelector('.d-body').scrollTop = scroll;
}

// Catch up on a skipped rebuild once the user leaves the field.
$('details').addEventListener('focusout', () => {
  setTimeout(() => { if (S.detailsStale && !detailsBusy()) renderDetails(); }, 0);
});

function closeDetails() {
  S.selected.clear();
  paintSelection();
  renderDetails({ force: true });
}

function paperDetails(p) {
  const set = (patch) => db.updatePaper(p.id, (cur) => Object.assign(cur, patch));
  const status = p.status || 'unread';
  const hs = sortHighlights(p.highlights);
  const options = folderOptions().filter((o) => !p.folderIds?.includes(o.id));

  return [
    h('div.d-head',
      h('button.btn.primary', { onclick: () => openPaper(p), disabled: !p.fileName }, icon('book'), 'Read'),
      h('span.grow'),
      h(`button.icon-btn${p.starred ? '.on' : ''}`, { title: p.starred ? 'Remove star' : 'Star', 'aria-label': 'Star', onclick: () => set({ starred: !p.starred }) }, icon('star', { fill: p.starred })),
      h('button.icon-btn', { title: 'Delete paper', 'aria-label': 'Delete paper', onclick: () => deletePapers([p.id]) }, icon('trash')),
      h('button.icon-btn', { title: 'Close', 'aria-label': 'Close details', onclick: closeDetails }, icon('close'))),

    h('div.d-body',
      h('textarea.d-title', {
        value: p.title, rows: 1, 'aria-label': 'Title', spellcheck: false,
        onchange: (e) => set({ title: e.target.value.replace(/\s+/g, ' ').trim() || 'Untitled' }),
        onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); } },
      }),
      field('Authors', h('textarea', {
        value: (p.authors || []).join(', '), rows: 1, placeholder: 'Comma-separated', spellcheck: false,
        onchange: (e) => set({ authors: e.target.value.split(/\s*[,;\n]\s*/).map((s) => s.trim()).filter(Boolean) }),
      })),
      h('div.row2',
        field('Year', h('input', {
          type: 'text', inputMode: 'numeric', value: p.year || '',
          onchange: (e) => set({ year: Number(e.target.value.match(/\d{4}/)?.[0]) || null }),
        })),
        field('Venue', h('input', { type: 'text', value: p.venue || '', onchange: (e) => set({ venue: e.target.value.trim() }) }))),

      h('div.section',
        h('span.section-title', 'Status'),
        h('div.seg', STATUSES.map((s) => h(`button${s.id === status ? '.on' : ''}`, { onclick: () => set({ status: s.id }) }, s.label)))),

      h('div.section',
        h('span.section-title', 'Folders'),
        h('div.chips',
          (p.folderIds || []).filter((id) => S.folders.some((f) => f.id === id)).map((id) => h('span.chip', folderPath(S.folders, id),
            h('button', { 'aria-label': `Remove from ${folderPath(S.folders, id)}`, onclick: () => set({ folderIds: p.folderIds.filter((x) => x !== id) }) }, '×'))),
          options.length
            ? h('select', { 'aria-label': 'Add to folder', onchange: (e) => { if (e.target.value) set({ folderIds: [...(p.folderIds || []), e.target.value] }); } },
              h('option', { value: '' }, 'Add to folder…'), options.map((o) => h('option', { value: o.id }, o.label)))
            : (!S.folders.length ? h('span.muted', 'No folders yet. Create one in the sidebar.') : null))),

      h('div.section',
        h('span.section-title', 'Tags'),
        h('div.chips',
          (p.tags || []).map((t) => h('span.chip', `#${t}`,
            h('button', { 'aria-label': `Remove tag ${t}`, onclick: () => set({ tags: p.tags.filter((x) => x !== t) }) }, '×'))),
          tagInput((tag) => { if (!p.tags?.includes(tag)) set({ tags: [...(p.tags || []), tag] }); }))),

      field('Abstract', h('textarea', {
        value: p.abstract || '', rows: 2, placeholder: 'No abstract',
        onchange: (e) => set({ abstract: e.target.value.trim() }),
      })),

      field('Notes', h('textarea', {
        value: p.notes || '', rows: 2, placeholder: 'Your notes on this paper',
        onchange: (e) => set({ notes: e.target.value.trim() }),
      })),

      h('div.section',
        h('span.section-title', 'Links'),
        h('div.links',
          /^https?:\/\//i.test(p.url || '') ? h('a', { href: p.url, target: '_blank', rel: 'noreferrer' }, icon('link', { size: 13 }), 'Source page') : null,
          p.arxivId ? h('a', { href: `https://arxiv.org/abs/${p.arxivId}`, target: '_blank', rel: 'noreferrer' }, `arXiv:${p.arxivId}`) : null,
          p.doi ? h('a', { href: `https://doi.org/${p.doi}`, target: '_blank', rel: 'noreferrer' }, `doi:${p.doi}`) : null,
          !/^https?:\/\//i.test(p.url || '') && !p.arxivId && !p.doi ? h('span.muted', 'None') : null)),

      h('div.section',
        h('span.section-title', 'File'),
        p.fileName
          ? h('div.file', p.fileName, h('div', [
            p.pages ? `${p.pages} pages` : '',
            p.fileSize ? `${(p.fileSize / 1048576).toFixed(1)} MB` : '',
            p.fileLoc === 'staged' ? 'kept inside Chrome until the folder is connected' : `in ${S.storage.name || 'your papers folder'}`,
          ].filter(Boolean).join(' · ')))
          : h('div.file', 'No PDF attached. ',
            h('button.btn.small', { onclick: () => { $('attach-input').dataset.id = p.id; $('attach-input').click(); } }, icon('upload', { size: 13 }), 'Attach PDF'))),

      h('div.section',
        h('span.section-title', `Highlights${hs.length ? ` (${hs.length})` : ''}`,
          hs.length ? h('span',
            h('button.icon-btn', { title: 'Copy highlights as Markdown', 'aria-label': 'Copy highlights as Markdown', onclick: async () => { await navigator.clipboard.writeText(highlightsMarkdown(p)); toast('Highlights copied as Markdown.'); } }, icon('copy')),
            h('button.icon-btn', { title: 'Download highlights as Markdown', 'aria-label': 'Download highlights as Markdown', onclick: () => downloadText(markdownFileName(p), highlightsMarkdown(p)) }, icon('download'))) : null),
        hs.length
          ? hs.map((hl) => h('button.hl-item', { style: { '--c': colorCss(hl.color) }, onclick: () => openPaper(p, hl.id) },
            h('span.txt', hl.text), h('span.pg', highlightPlace(hl))))
          : h('div.muted', 'Select text in the reader to highlight it.'))),
  ];
}

function bulkDetails(ids) {
  const each = async (mutate) => { for (const id of ids) await db.updatePaper(id, mutate); };
  const options = folderOptions();
  return [
    h('div.d-head', h('b', `${ids.length} papers selected`), h('span.grow'),
      h('button.icon-btn', { title: 'Close', 'aria-label': 'Clear selection', onclick: closeDetails }, icon('close'))),
    h('div.d-body',
      h('div.section', h('span.section-title', 'Status'),
        h('div.seg', STATUSES.map((s) => h('button', { onclick: () => each((cur) => { cur.status = s.id; }) }, s.label)))),
      h('div.section', h('span.section-title', 'Folders'),
        h('div.chips', options.length
          ? h('select', { 'aria-label': 'Add to folder', onchange: (e) => { if (e.target.value) addToFolder(ids, e.target.value); e.target.value = ''; } },
            h('option', { value: '' }, 'Add to folder…'), options.map((o) => h('option', { value: o.id }, o.label)))
          : h('span.muted', 'No folders yet.'))),
      h('div.section', h('span.section-title', 'Tags'),
        h('div.chips', tagInput(async (tag) => {
          await each((cur) => { cur.tags = cur.tags || []; if (!cur.tags.includes(tag)) cur.tags.push(tag); });
          toast(`Tagged ${ids.length} papers with #${tag}.`);
        }))),
      h('div.section',
        h('button.btn', { onclick: () => each((cur) => { cur.starred = true; }) }, icon('star'), 'Star all'), ' ',
        h('button.btn.danger', { onclick: () => deletePapers(ids) }, icon('trash'), 'Delete'))),
  ];
}

// --- sync with the phone (Google Drive) ------------------------------------------------------

const SY = {
  configured: false,   // a Google client ID is set
  connected: false,    // the user has connected Drive on this Mac
  auth: 'ok',          // 'reload' until the extension has been reloaded with its new permission
  state: { phase: 'off' },
  account: null,
  busy: false,
  auto: null,
};

function syncText() {
  const s = SY.state;
  if (s.phase === 'syncing') {
    if (s.upload) return `Uploading PDFs: ${s.upload.done} of ${s.upload.total}`;
    if (s.download) return `Fetching PDFs: ${s.download.done} of ${s.download.total}`;
    return 'Syncing…';
  }
  if (s.phase === 'signin') return 'Sign in to Google again';
  if (s.phase === 'error') return 'Sync problem';
  if (s.phase === 'offline') return 'Offline';
  return s.lastSync ? `Synced ${ago(s.lastSync)}` : 'Not synced yet';
}

async function refreshSync() {
  SY.configured = !!(await gauth.clientId());
  SY.connected = await gauth.wasConnected();
  SY.auth = gauth.extensionAuthState();
  const was = SY.state.phase;
  SY.state = await getSyncState();
  // PDFs that just arrived from Drive get their page counts and search text.
  if (was === 'syncing' && SY.state.phase === 'idle') backfillIndex();
  renderSync();
}

function renderSync() {
  const el = $('sync');
  const s = SY.state;
  if (!SY.configured) {
    fill(el);
  } else if (!SY.connected || SY.auth === 'reload') {
    el.className = '';
    fill(el, icon('phone'), h('span.name', 'Sync with your phone…'));
  } else {
    el.className = [s.phase === 'syncing' ? 'busy' : '', s.phase === 'signin' || s.phase === 'error' ? 'attention' : ''].join(' ').trim();
    fill(el, icon(s.phase === 'syncing' ? 'sync' : 'cloud'), h('span.name', { title: s.error || '' }, syncText()));
  }
  renderStorage();
  if ($('sync-dialog').open) renderSyncDialog();
}

function syncBanner() {
  if (!SY.configured) return null;
  if (SY.auth === 'reload') {
    return h('div.banner',
      h('div.text', h('b', 'Finish the update to turn on phone sync'),
        h('span', 'Papershelf restarts itself; this tab closes and the library opens again.')),
      h('button.btn.primary', { onclick: finishUpdate }, 'Finish update'));
  }
  if (!SY.connected) {
    return h('div.banner',
      h('div.text', h('b', 'Read your papers on your phone'),
        h('span', 'Connect Google Drive and your library, PDFs and highlights stay in step between this Mac and your phone.')),
      h('button.btn.primary', { onclick: openSyncDialog }, 'Set up…'));
  }
  if (SY.state.phase === 'signin') {
    return h('div.banner.warn',
      h('div.text', h('b', 'Sign in to Google again to keep syncing'),
        h('span', 'Nothing is lost: changes made here are sent as soon as you are signed in.')),
      h('button.btn.primary', { onclick: connectDrive }, 'Sign in'));
  }
  return null;
}

/** Reloads the extension so Chrome grants the permission added for Google sign-in. */
async function finishUpdate() {
  await db.kvSet('reopenLibrary', Date.now());
  chrome.runtime.reload();
}

async function connectDrive() {
  if (SY.busy) return;
  SY.busy = true;
  renderSync();
  try {
    if (!(await gauth.signIn())) throw new Error('Google sign-in did not complete. Try again.');
    SY.account = null;
    toast('Google Drive is connected.');
    SY.auto?.now();
  } catch (e) {
    toast(e?.message || 'Could not connect Google Drive.');
  }
  SY.busy = false;
  await refreshSync();
  loadAccount();
}

async function disconnectDrive() {
  if (!confirm('Stop syncing with Google Drive on this Mac?\n\nYour papers stay here and in your Drive. You can connect again at any time.')) return;
  await gauth.signOut();
  SY.account = null;
  await refreshSync();
}

async function loadAccount() {
  if (!SY.connected || SY.account) return;
  try { SY.account = await driveAccount(); } catch { SY.account = null; }
  if ($('sync-dialog').open) renderSyncDialog();
}

const gb = (n) => (n < 0.95 * 1073741824 ? `${Math.max(1, Math.round(n / 1048576))} MB` : `${(n / 1073741824).toFixed(n > 10 * 1073741824 ? 0 : 1)} GB`);

function openSyncDialog() {
  renderSyncDialog();
  if (!$('sync-dialog').open) $('sync-dialog').showModal();
  loadAccount();
}

function renderSyncDialog() {
  const body = $('sync-body');
  const close = h('button.btn', { onclick: () => $('sync-dialog').close() }, 'Close');
  const withPdf = S.papers.filter((p) => p.fileName);
  const size = withPdf.reduce((n, p) => n + (p.fileSize || 0), 0);
  const inDrive = withPdf.filter((p) => p.driveId).length;

  if (SY.auth === 'reload') {
    fill(body, h('h2', 'Sync with your phone'),
      h('p', 'Papershelf needs to restart once before it can sign in to Google. This tab closes and the library opens again.'),
      h('div.buttons', close, h('button.btn.primary', { onclick: finishUpdate }, 'Finish update')));
    return;
  }
  if (!SY.connected) {
    fill(body, h('h2', 'Sync with your phone'),
      h('p', `Papershelf keeps a copy of your library in a folder named “Papershelf” in your Google Drive: ${withPdf.length} PDFs${size ? ` (${gb(size)})` : ''} and the index with your folders, tags and highlights. Your phone reads and updates that copy.`),
      h('p', 'Papershelf can only see the files it puts there itself, nothing else in your Drive.'),
      SY.busy ? h('p.warn', 'Google opened in a new tab next to this one. Choose your account there and allow access; the tab closes by itself.') : null,
      h('div.buttons', close, h('button.btn.primary', { disabled: SY.busy, onclick: connectDrive }, SY.busy ? 'Waiting for Google…' : 'Connect Google Drive')));
    return;
  }
  const s = SY.state;
  const a = SY.account;
  fill(body, h('h2', 'Sync with your phone'),
    h('div.facts',
      h('div', h('span.k', 'Status'), h('span.v', s.phase === 'error' ? `Sync problem: ${s.error}` : syncText())),
      h('div', h('span.k', 'In Drive'), h('span.v', `${inDrive} of ${withPdf.length} PDFs`)),
      a ? h('div', h('span.k', 'Account'), h('span.v', a.email || a.name)) : null,
      a?.limit ? h('div', h('span.k', 'Drive space'), h('span.v', `${gb(a.used)} of ${gb(a.limit)} used`)) : null,
      PHONE_URL ? h('div', h('span.k', 'On the phone'), h('span.v', h('code', PHONE_URL))) : null),
    PHONE_URL
      ? h('p', 'Open that address in Chrome on your phone and sign in with the same Google account. Changes made there arrive here the next time this library is open.')
      : null,
    h('div.buttons',
      h('button.btn.danger', { onclick: disconnectDrive }, 'Disconnect'),
      h('span', { style: { flex: 1 } }),
      close,
      s.phase === 'signin'
        ? h('button.btn.primary', { onclick: connectDrive }, 'Sign in again')
        : h('button.btn.primary', { disabled: s.phase === 'syncing', onclick: () => SY.auto?.now() }, s.phase === 'syncing' ? 'Syncing…' : 'Sync now')));
}

$('sync').addEventListener('click', openSyncDialog);
$('sync-dialog').addEventListener('click', (e) => { if (e.target === $('sync-dialog')) $('sync-dialog').close(); });

// --- menu, toast --------------------------------------------------------------------------

let closeMenu = () => {};

function showMenu(event, items) {
  closeMenu();
  const menu = h('div.menu', { role: 'menu' }, items.map((it) =>
    h(`button.menu-item${it.danger ? '.danger' : ''}`, { role: 'menuitem', onclick: () => { closeMenu(); it.action(); } }, it.label)));
  document.body.append(menu);
  const anchor = event.type === 'contextmenu' ? { left: event.clientX, bottom: event.clientY } : event.currentTarget.getBoundingClientRect();
  menu.style.left = `${Math.min(anchor.left, innerWidth - menu.offsetWidth - 8)}px`;
  menu.style.top = `${Math.min(anchor.bottom + 4, innerHeight - menu.offsetHeight - 8)}px`;
  const onDown = (e) => { if (!menu.contains(e.target)) closeMenu(); };
  const onKey = (e) => { if (e.key === 'Escape') closeMenu(); };
  closeMenu = () => {
    menu.remove();
    document.removeEventListener('mousedown', onDown, true);
    document.removeEventListener('keydown', onKey, true);
    closeMenu = () => {};
  };
  setTimeout(() => {
    document.addEventListener('mousedown', onDown, true);
    document.addEventListener('keydown', onKey, true);
  });
  menu.querySelector('button')?.focus();
}

let toastTimer = null;
function toast(message, { sticky = false } = {}) {
  const el = $('toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  if (!sticky) toastTimer = setTimeout(() => { el.hidden = true; }, 4200);
}

// --- full-text index backfill -------------------------------------------------------------

let indexing = false;

function setIndexStatus(done, total) {
  const el = $('index-status');
  el.hidden = !total;
  if (total) el.textContent = `Reading PDF text for search: ${done} of ${total}`;
}

/**
 * Extracts page counts and searchable text for PDFs that have none yet: papers
 * restored from library.json, or added to the folder by another tool.
 */
async function backfillIndex() {
  if (indexing) return;
  indexing = true;
  let changed = false;
  try {
    const todo = (await db.listPapers()).filter((p) => p.fileName && !p.indexed && !p.indexError);
    if (!todo.length) return;
    const { analyzePdf } = await import('../lib/pdf.js');
    const total = todo.length;
    let done = 0;
    let blocked = false;
    setIndexStatus(0, total);
    const worker = async () => {
      while (todo.length && !blocked) {
        const p = todo.shift();
        let bytes = null;
        try {
          bytes = await files.readPdf(p);
        } catch (e) {
          if (e?.name === 'NeedsAccessError') { blocked = true; return; } // resumes once the folder is reconnected
        }
        if (bytes) {
          try {
            const analysis = await analyzePdf(bytes);
            await db.putFulltext(p.id, analysis.text);
            await db.updatePaper(p.id, (cur) => { cur.indexed = true; cur.pages = cur.pages || analysis.pages; }, { touch: false, silent: true });
          } catch (e) {
            // A PDF pdf.js cannot parse is not retried on every visit.
            await db.updatePaper(p.id, (cur) => { cur.indexError = true; }, { touch: false, silent: true });
            console.warn('Papershelf: could not index', p.fileName, e);
          }
          changed = true;
        }
        setIndexStatus(++done, total);
      }
    };
    await Promise.all([worker(), worker(), worker()]);
  } finally {
    indexing = false;
    setIndexStatus(0, 0);
    if (changed) db.announce('paper'); // one redraw and one library.json write for the whole batch
  }
}

// --- PDFs added to the folder from outside -----------------------------------------------------

const SETTLE_MS = 15000; // a file still being copied or saved is left alone until it has been quiet this long
const fileKey = (name) => (name || '').normalize('NFC').toLowerCase();
const scanFailed = new Set();
let lastScan = 0;
let rescanTimer = null;

async function ignoreFiles(names) {
  if (!names.length) return;
  const list = (await db.kvGet('ignoredFiles')) || [];
  await db.kvSet('ignoredFiles', [...new Set([...list, ...names])].slice(-5000));
}

/**
 * A PDF placed in the papers folder by hand or by a script becomes a paper: it is
 * identified from its contents and registered in place. One tab scans at a time.
 */
async function scanFolder() {
  if (S.storage.state !== 'granted') return;
  lastScan = Date.now();
  await navigator.locks.request('papershelf-scan', { ifAvailable: true }, async (lock) => {
    if (!lock) return;
    const inFolder = await files.listFolderPdfs();
    if (!inFolder.length) return;
    const known = new Set((await db.listPapers()).filter((x) => x.fileName && x.fileLoc === 'folder').map((x) => fileKey(x.fileName)));
    const ignored = new Set(((await db.kvGet('ignoredFiles')) || []).map(fileKey));
    const fresh = inFolder.filter((f) => !known.has(fileKey(f.name)) && !ignored.has(fileKey(f.name)) && !scanFailed.has(fileKey(f.name)));
    if (!fresh.length) return;

    const { adoptFolderFile } = await import('../lib/ingest.js');
    let added = 0;
    const duplicates = [];
    let unsettled = false;
    for (const f of fresh) {
      try {
        const file = await f.handle.getFile();
        if (Date.now() - file.lastModified < SETTLE_MS) { unsettled = true; continue; }
        const res = await adoptFolderFile(f.name, file);
        if (!res.ok) scanFailed.add(fileKey(f.name));
        else if (res.status === 'duplicate') duplicates.push(f.name);
        else if (res.status !== 'known') added++;
      } catch (e) {
        scanFailed.add(fileKey(f.name));
        console.warn('Papershelf: could not add', f.name, e);
      }
    }
    await ignoreFiles(duplicates);
    if (added) toast(`Added ${added} paper${added > 1 ? 's' : ''} found in your papers folder.`);
    else if (duplicates.length) toast(`${duplicates.length} PDF${duplicates.length > 1 ? 's' : ''} in your papers folder match${duplicates.length > 1 ? '' : 'es'} papers you already have and ${duplicates.length > 1 ? 'were' : 'was'} left as ${duplicates.length > 1 ? 'they are' : 'it is'}.`);
    if (unsettled) { clearTimeout(rescanTimer); rescanTimer = setTimeout(scanFolder, SETTLE_MS + 1000); }
  });
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && Date.now() - lastScan > 10000) scanFolder().catch(() => {});
});

// --- wiring ---------------------------------------------------------------------------------

$('search-icon').replaceWith(icon('search'));
$('import-icon').replaceWith(icon('plus', { size: 14 }));

$('search').addEventListener('input', debounce((e) => {
  S.query = e.target.value.trim();
  if (S.query) ensureFulltext();
  renderList();
}, 120));

$('sort').addEventListener('change', (e) => { S.sort = e.target.value; renderList(); });
$('import').addEventListener('click', () => $('file-input').click());
$('more').replaceChildren(icon('more'));
$('more').addEventListener('click', (e) => showMenu(e, [
  { label: 'Add PDF files…', action: () => $('file-input').click() },
  ...(SY.configured ? [{ label: 'Sync with your phone…', action: openSyncDialog }] : []),
]));
$('file-input').addEventListener('change', (e) => { importFiles(e.target.files); e.target.value = ''; });
$('attach-input').addEventListener('change', (e) => {
  if (e.target.files.length) importFiles(e.target.files, { attachTo: e.target.dataset.id });
  e.target.value = '';
});

document.addEventListener('keydown', (e) => {
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName);
  if (e.key === '/' && !typing) { e.preventDefault(); $('search').focus(); }
  if (e.key === 'Escape' && document.activeElement === $('search')) { $('search').value = ''; S.query = ''; renderList(); $('list').focus(); }
});

// Dropping PDF files anywhere adds them; dropping onto a paper without a PDF attaches it.
let dragDepth = 0;
const hasFiles = (e) => e.dataTransfer?.types?.includes('Files');
window.addEventListener('dragenter', (e) => { if (hasFiles(e)) { dragDepth++; $('dropzone').hidden = false; } });
window.addEventListener('dragleave', (e) => { if (hasFiles(e) && --dragDepth <= 0) { dragDepth = 0; $('dropzone').hidden = true; } });
window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
window.addEventListener('drop', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  $('dropzone').hidden = true;
  const row = document.elementFromPoint(e.clientX, e.clientY)?.closest?.('.paper');
  const target = row && paperById(row.dataset.id);
  importFiles(e.dataTransfer.files, { attachTo: target && !target.fileName ? target.id : null });
});

async function init() {
  await reload();
  await refreshStorage();
  await refreshSync();
  // Fails when the folder is gone; the storage banner already says so, and sync still starts.
  if (await files.syncIfPossible().catch((e) => console.warn('Papershelf: folder sync failed', e))) await reload();
  backfillIndex();
  scanFolder().catch((e) => console.warn('Papershelf: folder scan failed', e));
  if (SY.configured && SY.auth === 'ok') SY.auto = startAutoSync(extPlatform);
  setInterval(() => { if (SY.connected && document.visibilityState === 'visible') renderSync(); }, 60000); // keeps "Synced 3 min ago" current
}

init();
