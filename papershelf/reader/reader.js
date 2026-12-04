import {
  h, icon, debounce, authorLine, STATUSES, HIGHLIGHT_COLORS, colorCss, downloadText,
} from '../lib/util.js';
import * as db from '../lib/db.js';
import { IS_EXT, IS_TOUCH, appUrl } from '../lib/env.js';
import { platform, readPdf } from '../lib/platform.js';
import { startAutoSync } from '../lib/sync.js';
import { clientId } from '../lib/gauth.js';
import { highlightsMarkdown, markdownFileName, sortHighlights, highlightPlace } from '../lib/md.js';
import { THEMES, getTheme, setTheme } from '../lib/theme.js';
import { squash, findSpan, widen, lowerBound } from '../lib/textmatch.js';

// pdf_viewer.mjs reads globalThis.pdfjsLib when it is evaluated, so load order matters.
const { pdfjsLib, docParams, viewerUrl, tidyText } = await import('../lib/pdf.js');
const { EventBus, PDFViewer, PDFLinkService, PDFFindController, LinkTarget, FindState } = await import(viewerUrl);

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const paperId = params.get('id');

let paper = null;
let pdfDoc = null;
let savedPos = null;
let color = localStorage.getItem('ps-color') || 'yellow';
let penMode = localStorage.getItem('ps-pen') === '1';
let flash = null;   // {id, until}: highlight to pulse after jumping to it
let popFor = null;  // id of the highlight whose popover is open

// Phones: one column, the side panel covers the page, and controls are sized for fingers.
// Only for touch screens: a narrow window on the Mac keeps the full toolbar.
const NARROW = IS_TOUCH && matchMedia('(max-width: 760px)').matches;
document.body.classList.toggle('touch', IS_TOUCH);

// --- viewer -----------------------------------------------------------------------

const container = $('viewerContainer');
const eventBus = new EventBus();
const linkService = new PDFLinkService({ eventBus, externalLinkTarget: LinkTarget.BLANK });
const findController = new PDFFindController({ eventBus, linkService });
const viewer = new PDFViewer({
  container,
  viewer: $('viewer'),
  eventBus,
  linkService,
  findController,
  textLayerMode: 1,
  annotationMode: pdfjsLib.AnnotationMode.ENABLE,
  annotationEditorMode: pdfjsLib.AnnotationEditorType.DISABLE,
  imageResourcesPath: '../third_party/pdfjs/web/images/',
  removePageBorders: NARROW, // every pixel of a phone screen goes to the page
});
linkService.setViewer(viewer);

const pageViewOf = (n) => viewer.getPageView(n - 1);

function notice(content) {
  const el = $('notice');
  if (!content) { el.hidden = true; el.replaceChildren(); return; }
  el.hidden = false;
  el.replaceChildren(h('div.card',
    content.loading ? h('div.spinner') : null,
    h('h2', content.title),
    content.text ? h('p', content.text) : null,
    content.action ? h('button.btn.primary', { onclick: content.action.fn }, content.action.label) : null));
}

function openLibrary() {
  if (IS_EXT) { chrome.runtime.sendMessage({ target: 'background', type: 'open-library' }); return; }
  // On a phone the library is the page we came from; going back keeps its place in the list.
  if (document.referrer.startsWith(appUrl('')) && history.length > 1) history.back(); else location.href = appUrl('');
}

const mbText = (n) => `${(n / 1048576).toFixed(1)} MB`;

// --- two views of a paper ----------------------------------------------------------
//
// Every paper has its PDF. A paper from arXiv can also be read as a one-column page
// built from arXiv's own HTML version (reader/reading.js), which suits a phone screen.
// Which view opens is remembered per device: phones start in the reading view, the Mac
// with the PDF. The PDF is only fetched when its view is first shown.

let view = 'pdf';        // what is on screen: 'pdf' or 'read'
let reading = null;      // the reading view, once it has been opened
let pdfOpening = null;   // the PDF being loaded into the viewer
let pdfNotice = null;    // what the notice says for the PDF view
let pagesReady = null;   // settles when the viewer has laid out the PDF's pages

const NO_HTML_KEY = 'ps-nohtml';

/** arXiv has no HTML version of some papers; remembered so they open as PDF at once. */
function noReadingView(arxivId, remember = false) {
  let seen = {};
  try { seen = JSON.parse(localStorage.getItem(NO_HTML_KEY)) || {}; } catch {}
  if (remember) {
    seen[arxivId] = Date.now();
    const ids = Object.keys(seen);
    if (ids.length > 400) for (const id of ids.sort((a, b) => seen[a] - seen[b]).slice(0, 100)) delete seen[id];
    try { localStorage.setItem(NO_HTML_KEY, JSON.stringify(seen)); } catch {}
    return true;
  }
  // arXiv keeps converting older papers, so the answer is asked for again after a few days.
  return !!seen[arxivId] && Date.now() - seen[arxivId] < 4 * 86400e3;
}

const canRead = () => !!paper?.arxivId && !noReadingView(paper.arxivId);

function pdfSays(content) {
  pdfNotice = content;
  if (view === 'pdf') notice(content);
}

function setView(next) {
  closeFind();
  hidePop();
  hideSelTool();
  getSelection()?.removeAllRanges();
  view = next;
  document.body.classList.toggle('view-read', next === 'read');
  $('reading').hidden = next !== 'read';
  $('jumpback').hidden = true;
  notice(next === 'pdf' ? pdfNotice : null);
  renderOutline();
  renderLook();
  (next === 'read' ? $('reading') : container).focus({ preventScroll: true });
}

async function showReading({ quiet = false } = {}) {
  if (!reading?.ready) {
    notice({ loading: true, title: 'Opening…' });
    try {
      const { createReading } = await import('./reading.js');
      reading ||= createReading({
        container: $('reading'),
        getHighlights: () => paper?.highlights || [],
        getPages: () => pdfDoc?.numPages || paper?.pages || 0,
        onBack: (pending) => { $('jumpback').hidden = !pending; },
      });
      await reading.open(paper.arxivId);
    } catch (e) {
      notice(view === 'pdf' ? pdfNotice : null);
      const none = e?.name === 'NoReadingViewError' && e.reason === 'none';
      if (none) noReadingView(paper.arxivId, true);
      // A paper arXiv has no page for simply opens as PDF; anything else is worth a word.
      if (!none) toast('The reading view needs a connection the first time. Showing the PDF.');
      else if (!quiet) toast('arXiv has no reading view for this paper.');
      renderLook();
      return false;
    }
    document.body.classList.toggle('no-find', !reading.canFind);
    reading.setSize(textSize);
    setView('read');
    reading.paint();
    const pos = await db.kvGet(`rpos:${paperId}`);
    if (pos) reading.restore(pos);
    // The rest of the paper's figures, so that it opens without a connection next time.
    if (!IS_EXT) setTimeout(() => import('../lib/webstore.js').then((m) => m.keepReadingView(paper)).catch(() => {}), 4000);
    if (NARROW && !localStorage.getItem('ps-read-hint')) {
      localStorage.setItem('ps-read-hint', '1');
      toast('Reading view. The PDF, page color and text size are under “Aa”.');
    }
    return true;
  }
  setView('read');
  reading.paint();
  return true;
}

function showPdf() {
  setView('pdf');
  pdfOpening ||= openPdf();
  return pdfOpening;
}

async function openPdf() {
  let bytes;
  try {
    // On a phone the PDF may have to come from Google Drive first.
    if (!IS_EXT) pdfSays({ loading: true, title: 'Opening…' });
    bytes = await readPdf(paper, {
      onProgress: (got) => pdfSays({ loading: true, title: 'Downloading…', text: paper.fileSize ? `${mbText(got)} of ${mbText(paper.fileSize)}` : mbText(got) }),
    });
  } catch (e) {
    pdfOpening = null; // the next attempt starts over
    if (e?.name === 'NeedsAccessError') {
      pdfSays({
        title: 'Reconnect your papers folder',
        text: 'Chrome asks again after a restart. Choose “Allow on every visit” and it stops asking.',
        action: {
          label: 'Reconnect',
          fn: async () => {
            const state = await (await import('../lib/files.js')).requestAccess().catch(() => 'denied');
            if (state === 'granted') showPdf(); else toast('Folder access was not granted.');
          },
        },
      });
    } else if (e?.name === 'NeedsSignInError') {
      pdfSays({ title: 'Sign in to download this paper', text: 'It is not on this device yet. Sign in to Google from the library, then open it again.', action: { label: 'Open library', fn: () => { location.href = appUrl(''); } } });
    } else {
      pdfSays({ title: 'This PDF can’t be opened', text: e?.message || String(e), action: { label: 'Open library', fn: openLibrary } });
    }
    return false;
  }

  pdfSays({ loading: true, title: 'Opening…' });
  savedPos = await db.kvGet(`pos:${paperId}`);
  try {
    pdfDoc = await pdfjsLib.getDocument(docParams(bytes)).promise;
  } catch (e) {
    pdfOpening = null;
    pdfSays({ title: 'This PDF can’t be opened', text: e?.message || String(e), action: { label: 'Open library', fn: openLibrary } });
    return false;
  }
  let laidOut;
  pagesReady = new Promise((resolve) => { laidOut = resolve; });
  pagesReady.resolve = laidOut;
  viewer.setDocument(pdfDoc);
  linkService.setDocument(pdfDoc, null);
  $('pages').textContent = `/ ${pdfDoc.numPages}`;
  pdfSays(null);
  renderOutline();
  if (view === 'pdf') container.focus();
  await pagesReady;
  return true;
}

async function load() {
  if (IS_EXT) await (await import('../lib/files.js')).syncIfPossible().catch(() => {});
  paper = await db.getPaper(paperId);
  if (!paper) {
    notice({ title: 'Paper not found', text: 'It may have been deleted from your library.', action: { label: 'Open library', fn: openLibrary } });
    return;
  }
  paper.highlights ||= [];
  renderHeader();
  renderHighlights();
  renderLook();

  // A link to a highlight opens the paper where that highlight is.
  const target = params.get('hl') && paper.highlights.find((hl) => hl.id === params.get('hl'));
  const asked = params.get('view');
  const wanted = asked === 'pdf' || asked === 'read' ? asked : localStorage.getItem('ps-view') || (NARROW ? 'read' : 'pdf');
  if (wanted === 'read' && canRead() && await showReading({ quiet: true })) {
    if (target) jumpTo(target);
    return;
  }
  if (await showPdf() && target) jumpTo(target);
}

eventBus.on('pagesinit', () => {
  viewer.currentScaleValue = savedPos?.zoom || (NARROW ? 'page-width' : 'auto');
  if (savedPos?.page > 1 && savedPos.page <= viewer.pagesCount) viewer.currentPageNumber = savedPos.page;
  pagesReady?.resolve?.();
});

// Reading position is local state: it is not part of the library record or its mirror.
const savePos = debounce(() => {
  if (pdfDoc) db.kvSet(`pos:${paperId}`, { page: viewer.currentPageNumber, zoom: viewer.currentScaleValue });
}, 500);

eventBus.on('pagechanging', ({ pageNumber }) => {
  $('page').value = pageNumber;
  savePos();
});

eventBus.on('scalechanging', ({ scale, presetValue }) => {
  const select = $('zoom');
  const value = presetValue || String(scale);
  const option = [...select.options].find((o) => o.value === value || (Number(o.value) && Math.abs(Number(o.value) - scale) < 0.005 && !presetValue));
  const custom = select.querySelector('option[value="custom"]');
  if (option) {
    select.value = option.value;
    custom.hidden = true;
  } else {
    custom.hidden = false;
    custom.textContent = `${Math.round(scale * 100)}%`;
    select.value = 'custom';
  }
  savePos();
});

eventBus.on('pagerendered', ({ pageNumber }) => paintPage(pageNumber));
eventBus.on('textlayerrendered', ({ pageNumber }) => {
  paintPage(pageNumber);
  placeOnPage(pageNumber);
});

// --- toolbar ------------------------------------------------------------------------

function setIcon(id, name) { $(id).replaceChildren(icon(name)); }

setIcon('back', 'back');
setIcon('zoom-out', 'minus');
setIcon('zoom-in', 'plus');
setIcon('pen', 'pen');
setIcon('find-toggle', 'search');
setIcon('side-toggle', 'panel');
setIcon('find-prev', 'up');
setIcon('find-next', 'down');
setIcon('find-close', 'close');
setIcon('md-copy', 'copy');
setIcon('md-download', 'download');

$('back').addEventListener('click', openLibrary);
$('zoom-in').addEventListener('click', () => viewer.increaseScale());
$('zoom-out').addEventListener('click', () => viewer.decreaseScale());
$('zoom').addEventListener('change', (e) => { if (e.target.value !== 'custom') viewer.currentScaleValue = e.target.value; });
$('page').addEventListener('change', (e) => {
  const n = Number(e.target.value);
  if (Number.isInteger(n) && n >= 1 && n <= viewer.pagesCount) viewer.currentPageNumber = n;
  else e.target.value = viewer.currentPageNumber;
  container.focus();
});
$('page').addEventListener('focus', (e) => e.target.select());

$('status').append(...STATUSES.map((s) => h('option', { value: s.id }, s.label)));
$('status').addEventListener('change', (e) => patchPaper({ status: e.target.value }));
$('star').addEventListener('click', () => patchPaper({ starred: !paper.starred }));

async function patchPaper(patch) {
  const next = await db.updatePaper(paperId, (cur) => Object.assign(cur, patch));
  if (next) { paper = next; renderHeader(); }
}

function renderHeader() {
  document.title = paper.title;
  $('title').textContent = paper.title;
  $('title').title = paper.title;
  $('byline').textContent = [authorLine(paper.authors, 4), [paper.venue, paper.year].filter(Boolean).join(' ')].filter(Boolean).join(' · ');
  $('status').value = paper.status || 'unread';
  $('star').classList.toggle('on', !!paper.starred);
  $('star').replaceChildren(icon('star', { fill: !!paper.starred }));
  $('star').title = paper.starred ? 'Remove star' : 'Star';
}

function setColor(id) {
  color = id;
  localStorage.setItem('ps-color', id);
  for (const b of $('swatches').children) b.classList.toggle('on', b.dataset.color === id);
}

function setPen(on) {
  penMode = on;
  localStorage.setItem('ps-pen', on ? '1' : '0');
  document.body.classList.toggle('pen', on);
  $('pen').classList.toggle('on', on);
  $('pen').setAttribute('aria-pressed', String(on));
}

/**
 * A button that acts on the current text selection must not disturb it. With a mouse,
 * cancelling mousedown is enough. A finger tap clears the selection before any click
 * arrives, so on touch the button acts on touchend and the click is suppressed.
 */
function press(el, fn) {
  el.addEventListener('mousedown', (e) => e.preventDefault());
  el.addEventListener('touchstart', (e) => e.preventDefault(), { passive: false });
  el.addEventListener('touchend', (e) => { e.preventDefault(); fn(e); });
  el.addEventListener('click', (e) => fn(e));
  return el;
}

function swatch(c, onPick, { current = false } = {}) {
  return press(h(`button.swatch${current ? '.on' : ''}`, {
    title: c.label, 'aria-label': `${c.label} highlight`,
    dataset: { color: c.id },
    style: { '--c': c.css },
  }), () => onPick(c.id));
}

$('swatches').append(...HIGHLIGHT_COLORS.map((c) => swatch(c, (id) => {
  setColor(id);
  if (selectionAnchor()) highlightSelection(id);
})));
setColor(color);
setPen(penMode);
$('pen').addEventListener('click', () => {
  setPen(!penMode);
  toast(penMode ? 'Highlighter on: select text to highlight it.' : 'Highlighter off: select text, then pick a color.');
});

$('side-toggle').addEventListener('click', () => setSide($('side').hidden));
function setSide(show) {
  $('side').hidden = !show;
  $('side-toggle').classList.toggle('on', show);
  if (!NARROW) localStorage.setItem('ps-side', show ? '1' : '0');
}
setSide(NARROW ? false : localStorage.getItem('ps-side') !== '0');

for (const name of ['highlights', 'outline']) {
  $(`tab-${name}`).addEventListener('click', () => {
    for (const other of ['highlights', 'outline']) {
      const on = other === name;
      $(`tab-${other}`).classList.toggle('on', on);
      $(`tab-${other}`).setAttribute('aria-selected', String(on));
      $(`panel-${other}`).hidden = !on;
    }
  });
}

$('md-copy').addEventListener('click', async () => {
  await navigator.clipboard.writeText(highlightsMarkdown(paper));
  toast('Highlights copied as Markdown.');
});
$('md-download').addEventListener('click', () => downloadText(markdownFileName(paper), highlightsMarkdown(paper)));

// --- appearance: page color, text size, which view ------------------------------------

const SIZE = { min: 14, max: 28, normal: NARROW ? 18 : 19 };
const clampSize = (px) => Math.max(SIZE.min, Math.min(SIZE.max, Math.round(px) || SIZE.normal));
let textSize = clampSize(Number(localStorage.getItem('ps-rsize')));

const THEME_SWATCH = {
  light: ['#ffffff', '#1f1d1a'],
  sepia: ['#f4ecd8', '#3b3126'],
  dark: ['#191817', '#d9d4cb'],
  auto: ['var(--surface)', 'var(--muted)'],
};
$('look-theme').append(...THEMES.map((t) => h('button', {
  dataset: { theme: t.id },
  title: t.id === 'auto' ? 'Dark when this device is in dark mode, white otherwise' : `${t.label} pages`,
  style: { '--swatch-bg': THEME_SWATCH[t.id][0], '--swatch-text': THEME_SWATCH[t.id][1] },
  onclick: () => { setTheme(t.id); renderLook(); },
}, t.label)));

function renderLook() {
  $('look-view').hidden = !canRead();
  for (const b of $('look-view').querySelectorAll('button')) b.classList.toggle('on', b.dataset.view === view);
  for (const b of $('look-theme').children) b.classList.toggle('on', b.dataset.theme === getTheme());
  $('look-size').hidden = view !== 'read';
  $('size-down').disabled = textSize <= SIZE.min;
  $('size-up').disabled = textSize >= SIZE.max;
}

function setTextSize(px) {
  const next = clampSize(px);
  if (next === textSize) return;
  textSize = next;
  localStorage.setItem('ps-rsize', String(next));
  reading?.setSize(next);
  renderLook();
}
$('size-down').addEventListener('click', () => setTextSize(textSize - 1));
$('size-up').addEventListener('click', () => setTextSize(textSize + 1));

async function chooseView(next) {
  if (next === view) return;
  localStorage.setItem('ps-view', next);
  if (next === 'read') await showReading(); else await showPdf();
  renderLook();
}
for (const b of $('look-view').querySelectorAll('button')) b.addEventListener('click', () => chooseView(b.dataset.view));

function setLook(open) {
  const pop = $('lookpop');
  pop.hidden = !open;
  lookShade.hidden = !open;
  $('look').classList.toggle('on', open);
  $('look').setAttribute('aria-expanded', String(open));
  if (!open) return;
  renderLook();
  const box = $('look').getBoundingClientRect();
  pop.style.top = `${box.bottom + 6}px`;
  pop.style.left = `${Math.max(8, Math.min(innerWidth - pop.offsetWidth - 8, box.right - pop.offsetWidth))}px`;
}
$('look').addEventListener('click', () => setLook($('lookpop').hidden));
// A tap outside closes the menu and does nothing else: it must not also follow a link or
// open a figure that happens to lie under the finger.
const lookShade = h('div', { id: 'lookshade', hidden: true, onclick: () => setLook(false) });
$('lookpop').before(lookShade);

// --- reading view: taps, scrolling, pinch ----------------------------------------------------

const readingEl = $('reading');
$('jumpback').addEventListener('click', () => reading?.back());

const saveReadPos = debounce(() => {
  if (view !== 'read' || !reading?.ready) return;
  const pos = reading.position();
  if (pos) db.kvSet(`rpos:${paperId}`, pos);
}, 500);

// A tapped figure opens large; a second tap magnifies it so it can be dragged around.
function showFigure(img) {
  const box = h('div', { id: 'figbox', onclick: (e) => { if (e.target === box) box.remove(); } },
    h('img', { src: img.currentSrc || img.src, alt: img.alt || '', onclick: () => box.classList.toggle('big') }),
    h('button.icon-btn', { title: 'Close', 'aria-label': 'Close', onclick: () => box.remove() }, icon('close')));
  document.body.append(box);
}

const spread = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);

// Two fingers change the text size; the text reflows instead of running off the screen.
let textPinch = null;
readingEl.addEventListener('touchstart', (e) => {
  textPinch = e.touches.length === 2 ? { last: spread(e.touches) } : null;
}, { passive: true });
readingEl.addEventListener('touchmove', (e) => {
  if (!textPinch || e.touches.length !== 2) return;
  e.preventDefault();
  const factor = spread(e.touches) / textPinch.last;
  if (factor > 1.1 || factor < 0.91) {
    textPinch.last = spread(e.touches);
    setTextSize(textSize + (factor > 1 ? 1 : -1));
  }
}, { passive: false });
readingEl.addEventListener('touchend', () => { textPinch = null; }, { passive: true });
readingEl.addEventListener('touchcancel', () => { textPinch = null; }, { passive: true });

// Pinch / ctrl+wheel zoom around the pointer.
let wheelAcc = 1;
container.addEventListener('wheel', (e) => {
  if (!e.ctrlKey && !e.metaKey) return;
  e.preventDefault();
  wheelAcc *= Math.exp(-e.deltaY / 100);
  if (Math.abs(wheelAcc - 1) < 0.03) return;
  viewer.updateScale({ scaleFactor: Math.max(0.7, Math.min(1.4, wheelAcc)), origin: [e.clientX, e.clientY], drawingDelay: 250 });
  wheelAcc = 1;
}, { passive: false });

// Two-finger pinch on touch screens. The browser's own page zoom is switched off for the
// viewer (touch-action in reader.css), so the PDF is re-rendered sharp at the new size.
let pinch = null;
container.addEventListener('touchstart', (e) => {
  pinch = e.touches.length === 2 ? { last: spread(e.touches) } : null;
}, { passive: true });
container.addEventListener('touchmove', (e) => {
  if (!pinch || e.touches.length !== 2) return;
  e.preventDefault();
  const now = spread(e.touches);
  const factor = now / pinch.last;
  if (Math.abs(factor - 1) < 0.02) return;
  pinch.last = now;
  const origin = [(e.touches[0].clientX + e.touches[1].clientX) / 2, (e.touches[0].clientY + e.touches[1].clientY) / 2];
  viewer.updateScale({ scaleFactor: Math.max(0.8, Math.min(1.25, factor)), origin, drawingDelay: 350 });
}, { passive: false });
container.addEventListener('touchend', () => { pinch = null; }, { passive: true });
container.addEventListener('touchcancel', () => { pinch = null; }, { passive: true });

// --- highlights: drawing ------------------------------------------------------------------

const pct = (v) => `${(v * 100).toFixed(3)}%`;

function paintPage(n) {
  const pv = pageViewOf(n);
  if (!pv?.div || !pv.viewport || !paper) return;
  const textLayer = pv.div.querySelector(':scope > .textLayer');
  let layer = pv.div.querySelector(':scope > .ps-highlights');
  if (!layer) layer = h('div.ps-highlights');
  // Directly below the text layer: above the canvas, under the selectable text.
  if (textLayer) {
    if (layer.nextElementSibling !== textLayer) pv.div.insertBefore(layer, textLayer);
  } else if (!layer.parentNode) {
    pv.div.append(layer);
  }
  const vp = pv.viewport;
  const now = Date.now();
  const marks = [];
  for (const hl of paper.highlights) {
    if (hl.page !== n) continue;
    const flashing = flash?.id === hl.id && now < flash.until;
    for (const r of hl.rects) {
      const [a, b] = vp.convertToViewportPoint(r[0], r[1]);
      const [c, d] = vp.convertToViewportPoint(r[2], r[3]);
      marks.push(h(`div${flashing ? '.flash' : ''}`, {
        dataset: { id: hl.id },
        style: {
          '--c': colorCss(hl.color),
          left: pct(Math.min(a, c) / vp.width),
          top: pct(Math.min(b, d) / vp.height),
          width: pct(Math.abs(c - a) / vp.width),
          height: pct(Math.abs(d - b) / vp.height),
        },
      }));
    }
  }
  layer.replaceChildren(...marks);
}

function paintAll() {
  for (let n = 1; n <= viewer.pagesCount; n++) {
    const pv = pageViewOf(n);
    if (pv?.div?.querySelector(':scope > .textLayer, :scope > .ps-highlights')) paintPage(n);
  }
}

// --- highlights: from a text selection ------------------------------------------------------

/** Client rects of the selected text, one per text node, merged into one box per line. */
function lineRects(range) {
  const root = range.commonAncestorContainer;
  const nodes = [];
  if (root.nodeType === Node.TEXT_NODE) {
    nodes.push(root);
  } else {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) if (range.intersectsNode(n)) nodes.push(n);
  }
  const raw = [];
  for (const n of nodes) {
    if (!n.data.trim() || !n.parentElement?.closest('.textLayer')) continue;
    const sub = document.createRange();
    sub.selectNodeContents(n);
    if (n === range.startContainer) sub.setStart(n, range.startOffset);
    if (n === range.endContainer) sub.setEnd(n, range.endOffset);
    if (sub.collapsed || !sub.toString().trim()) continue;
    for (const cr of sub.getClientRects()) {
      if (cr.width > 0.5 && cr.height > 0.5) raw.push({ left: cr.left, right: cr.right, top: cr.top, bottom: cr.bottom });
    }
  }
  return mergeLines(raw);
}

function mergeLines(rects) {
  const mid = (r) => (r.top + r.bottom) / 2;
  rects.sort((a, b) => mid(a) - mid(b) || a.left - b.left);
  const lines = [];
  for (const r of rects) {
    const line = lines[lines.length - 1];
    if (line && Math.abs(mid(r) - mid(line)) < (line.bottom - line.top) * 0.5) {
      line.items.push(r);
      line.top = Math.min(line.top, r.top);
      line.bottom = Math.max(line.bottom, r.bottom);
    } else {
      lines.push({ top: r.top, bottom: r.bottom, items: [r] });
    }
  }
  const out = [];
  for (const line of lines) {
    // Runs on the same line merge unless the gap is as wide as a column gutter.
    const maxGap = (line.bottom - line.top) * 0.9;
    line.items.sort((a, b) => a.left - b.left);
    let cur = null;
    for (const r of line.items) {
      if (cur && r.left - cur.right <= maxGap) {
        cur.right = Math.max(cur.right, r.right);
        cur.top = Math.min(cur.top, r.top);
        cur.bottom = Math.max(cur.bottom, r.bottom);
      } else {
        cur = { ...r };
        out.push(cur);
      }
    }
  }
  return out;
}

/** The current selection split by page: [{page, pageDiv, range, rects}] or null. */
function selectionParts() {
  const sel = getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const range = sel.getRangeAt(0);
  if (!$('viewer').contains(range.commonAncestorContainer)) return null;
  const parts = [];
  for (const textLayer of $('viewer').querySelectorAll('.page > .textLayer')) {
    if (!range.intersectsNode(textLayer)) continue;
    const r = document.createRange();
    r.selectNodeContents(textLayer);
    if (r.compareBoundaryPoints(Range.START_TO_START, range) < 0) r.setStart(range.startContainer, range.startOffset);
    if (r.compareBoundaryPoints(Range.END_TO_END, range) > 0) r.setEnd(range.endContainer, range.endOffset);
    const rects = lineRects(r);
    const pageDiv = textLayer.parentElement;
    if (rects.length) parts.push({ page: Number(pageDiv.dataset.pageNumber), pageDiv, range: r, rects });
  }
  return parts.length ? parts : null;
}

function pagePoint(pageDiv, clientX, clientY) {
  const box = pageDiv.getBoundingClientRect();
  const pv = pageViewOf(Number(pageDiv.dataset.pageNumber));
  return pv.viewport.convertToPdfPoint(clientX - box.left - pageDiv.clientLeft, clientY - box.top - pageDiv.clientTop);
}

/** Stored in PDF coordinates so highlights survive zooming and stay portable. */
function toPdfRects(pageDiv, rects) {
  const round = (v) => Math.round(v * 100) / 100;
  return rects.map((r) => {
    const [x1, y1] = pagePoint(pageDiv, r.left, r.top);
    const [x2, y2] = pagePoint(pageDiv, r.right, r.bottom);
    return [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)].map(round);
  });
}

// On touch screens the selection can vanish the moment a toolbar button is touched, so the
// last one is remembered for a moment and put back.
let lastRange = null;
function restoreSelection() {
  const sel = getSelection();
  if (!sel.isCollapsed || !lastRange || Date.now() - lastRange.at > 4000) return;
  sel.removeAllRanges();
  sel.addRange(lastRange.range);
}

/** Where the selection in the showing view ends: {right, bottom} on screen, or null. */
function selectionAnchor() {
  if (view === 'read') return reading?.selection()?.rect || null;
  const parts = selectionParts();
  return parts ? parts[parts.length - 1].rects.at(-1) : null;
}

async function highlightSelection(colorId = color) {
  restoreSelection();
  if (view === 'read') {
    // In the reading view a highlight is its words and where in the paper they stand.
    // The PDF view finds the same words on a page later (placeOnPage).
    const picked = reading?.selection();
    if (!picked) return;
    getSelection().removeAllRanges();
    lastRange = null;
    hideSelTool();
    await mutateHighlights((list) => [...list, {
      id: db.newId(), page: 0, rects: [], color: colorId, text: picked.text, at: picked.at, createdAt: Date.now(),
    }]);
    return;
  }
  const parts = selectionParts();
  if (!parts) return;
  const sel = getSelection();
  const created = [];
  for (const part of parts) {
    sel.removeAllRanges();
    sel.addRange(part.range);
    const text = tidyText(sel.toString());
    if (!text) continue;
    created.push({
      id: db.newId(),
      page: part.page,
      rects: toPdfRects(part.pageDiv, part.rects),
      color: colorId,
      text,
      createdAt: Date.now(),
    });
  }
  sel.removeAllRanges();
  lastRange = null;
  hideSelTool();
  if (created.length) await mutateHighlights((list) => [...list, ...created]);
}

async function mutateHighlights(fn) {
  const next = await db.updatePaper(paperId, (cur) => { cur.highlights = fn(cur.highlights || []); });
  if (!next) return;
  paper = next;
  paintAll();
  if (reading?.ready) reading.paint();
  renderHighlights();
}

// --- highlights made in the reading view, shown on the PDF ------------------------------------
//
// Such a highlight has its words but no place on a page yet. When a page's text has been
// laid out, the words are looked for in it; if they are there, the highlight gets that
// page and its rectangles and is from then on an ordinary PDF highlight as well.

const placing = new Set();

function textLayerOf(n) {
  const layer = pageViewOf(n)?.div?.querySelector(':scope > .textLayer');
  return layer?.childElementCount ? layer : null;
}

async function placeOnPage(n, onlyId = null) {
  if (!paper || placing.has(n)) return;
  const todo = paper.highlights.filter((hl) => !hl.rects?.length && hl.text && (!onlyId || hl.id === onlyId));
  const layer = todo.length ? textLayerOf(n) : null;
  if (!layer) return;
  placing.add(n);
  try {
    const nodes = [];
    const starts = [];
    let text = '';
    const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      nodes.push(node);
      starts.push(text.length);
      text += node.data;
    }
    const { s, map } = squash(text);
    const total = viewer.pagesCount;
    const pageDiv = pageViewOf(n).div;
    const placed = new Map();
    for (const hl of todo) {
      const needle = squash(hl.text).s;
      if (needle.length < 8) continue;
      // A short passage can occur on several pages: only near where it was made.
      if (!onlyId && needle.length < 60 && typeof hl.at === 'number'
        && Math.abs(n - (hl.at * total + 0.5)) > Math.max(1.5, total * 0.2)) continue;
      const span = findSpan(s, needle);
      if (!span) continue;
      const last = map[span.end - 1];
      const [a, b] = widen(text, map[span.start], last + (text.codePointAt(last) > 0xffff ? 2 : 1), hl.text);
      const i = lowerBound(starts, a + 1) - 1;
      const j = lowerBound(starts, b) - 1;
      const range = document.createRange();
      range.setStart(nodes[i], a - starts[i]);
      range.setEnd(nodes[j], Math.min(b - starts[j], nodes[j].length));
      const rects = lineRects(range);
      if (rects.length) placed.set(hl.id, toPdfRects(pageDiv, rects));
    }
    if (placed.size) {
      await mutateHighlights((list) => list.map((hl) => (placed.has(hl.id) && !hl.rects?.length
        ? { ...hl, page: n, rects: placed.get(hl.id) } : hl)));
    }
  } finally {
    placing.delete(n);
  }
}

function whenTextLayer(n, ms = 6000) {
  if (textLayerOf(n)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = (ok) => { eventBus.off('textlayerrendered', seen); clearTimeout(timer); resolve(ok); };
    const seen = (e) => { if (e.pageNumber === n) done(true); };
    const timer = setTimeout(() => done(false), ms);
    eventBus.on('textlayerrendered', seen);
  });
}

const pageWords = new Map(); // page number -> its text, squashed

/** The PDF page that has a reading-view highlight's words, nearest to where it was made; 0 if none. */
async function pdfPageOf(hl) {
  const needle = squash(hl.text || '').s;
  if (needle.length < 8 || !pdfDoc) return 0;
  const total = pdfDoc.numPages;
  const guess = Math.min(total, Math.max(1, Math.ceil((hl.at ?? 0) * total)));
  const order = Array.from({ length: total }, (_, i) => i + 1).sort((a, b) => Math.abs(a - guess) - Math.abs(b - guess));
  for (const n of order) {
    if (!pageWords.has(n)) {
      const content = await (await pdfDoc.getPage(n)).getTextContent();
      pageWords.set(n, squash(content.items.map((item) => item.str || '').join(' ')).s);
    }
    if (findSpan(pageWords.get(n), needle)) return n;
  }
  return 0;
}

const deleteHighlight = (id) => { hidePop(); return mutateHighlights((list) => list.filter((hl) => hl.id !== id)); };
const recolorHighlight = (id, colorId) => mutateHighlights((list) => list.map((hl) => (hl.id === id ? { ...hl, color: colorId } : hl)));

// --- highlights: floating controls ------------------------------------------------------------

function placeFloaty(el, x, y) {
  el.hidden = false;
  const w = el.offsetWidth;
  const hgt = el.offsetHeight;
  let top = y + 8;
  if (top + hgt > innerHeight - 6) top = y - hgt - 28;
  el.style.left = `${Math.max(6, Math.min(innerWidth - w - 6, x - w / 2))}px`;
  el.style.top = `${Math.max(52, top)}px`;
}

function hideSelTool() { $('seltool').hidden = true; }
function hidePop() { $('hlpop').hidden = true; popFor = null; }

function showSelTool(last) {
  $('seltool').replaceChildren(
    ...HIGHLIGHT_COLORS.map((c) => swatch(c, (id) => { setColor(id); highlightSelection(id); }, { current: c.id === color })),
    h('span.sep'),
    press(h('button.icon-btn', { title: 'Copy text', 'aria-label': 'Copy text' }, icon('copy')), async () => {
      restoreSelection();
      await navigator.clipboard.writeText(tidyText(getSelection().toString()));
      getSelection().removeAllRanges();
      hideSelTool();
      toast('Copied.');
    }));
  if (IS_TOUCH) {
    // Docked at the bottom: the space next to the selection belongs to the system's own menu.
    $('seltool').classList.add('docked');
    $('seltool').hidden = false;
  } else {
    placeFloaty($('seltool'), last.right, last.bottom);
  }
}

function showPop(hl, x, y) {
  popFor = hl.id;
  $('hlpop').replaceChildren(
    ...HIGHLIGHT_COLORS.map((c) => swatch(c, (id) => { recolorHighlight(hl.id, id); hidePop(); }, { current: c.id === hl.color })),
    h('span.sep'),
    h('button.icon-btn', { title: 'Copy text', 'aria-label': 'Copy text', onclick: async () => { await navigator.clipboard.writeText(hl.text); hidePop(); toast('Copied.'); } }, icon('copy')),
    h('button.icon-btn', { title: 'Delete highlight', 'aria-label': 'Delete highlight', onclick: () => deleteHighlight(hl.id) }, icon('trash')));
  placeFloaty($('hlpop'), x, y);
}

function onMouseUp(e) {
  if (e.button !== 0 || IS_TOUCH) return; // touch screens are handled through selectionchange below
  // Let the browser finish updating the selection first.
  setTimeout(() => {
    const at = selectionAnchor();
    if (!at) { hideSelTool(); return; }
    hidePop();
    if (penMode) highlightSelection(); else showSelTool(at);
  }, 0);
}
container.addEventListener('mouseup', onMouseUp);
readingEl.addEventListener('mouseup', onMouseUp);

readingEl.addEventListener('click', (e) => {
  if (!getSelection().isCollapsed || !paper) return;
  if (e.target.closest?.('a')) { hidePop(); return; }
  const id = reading?.markId(e.target);
  const hit = id && paper.highlights.find((hl) => hl.id === id);
  if (hit) { showPop(hit, e.clientX, e.clientY); return; }
  hidePop();
  if (e.target.localName === 'img' && e.target.closest('.ps-article')) showFigure(e.target);
});

container.addEventListener('click', (e) => {
  if (!getSelection().isCollapsed) return;
  // A link in the PDF is not a tap on the highlight it may lie in.
  if (e.target.closest?.('.annotationLayer a')) { hidePop(); return; }
  const pageDiv = e.target.closest?.('.page');
  if (!pageDiv || !paper) { hidePop(); return; }
  const n = Number(pageDiv.dataset.pageNumber);
  const [x, y] = pagePoint(pageDiv, e.clientX, e.clientY);
  const hit = paper.highlights.find((hl) => hl.page === n
    && hl.rects.some((r) => x >= r[0] - 1 && x <= r[2] + 1 && y >= r[1] - 1 && y <= r[3] + 1));
  if (hit) showPop(hit, e.clientX, e.clientY); else hidePop();
});

if (IS_TOUCH) {
  // A finger selects by long-press and drags handles; there is no mouseup to wait for.
  let hideTimer = null;
  document.addEventListener('selectionchange', debounce(() => {
    const at = selectionAnchor();
    clearTimeout(hideTimer);
    if (at) {
      lastRange = { range: getSelection().getRangeAt(0).cloneRange(), at: Date.now() };
      hidePop();
      showSelTool(at);
    } else {
      // Not at once: touching a color clears the selection just before the color is applied.
      hideTimer = setTimeout(hideSelTool, 500);
    }
  }, 180));
  container.addEventListener('scroll', hidePop, { passive: true });
  readingEl.addEventListener('scroll', hidePop, { passive: true });
} else {
  document.addEventListener('selectionchange', () => { if (getSelection().isCollapsed) hideSelTool(); });
  container.addEventListener('scroll', () => { hideSelTool(); hidePop(); }, { passive: true });
  readingEl.addEventListener('scroll', () => { hideSelTool(); hidePop(); }, { passive: true });
}
readingEl.addEventListener('scroll', saveReadPos, { passive: true });

// --- side panel ----------------------------------------------------------------------------

function jumpOnPdf(hl) {
  const top = Math.max(...hl.rects.map((r) => r[3]));
  flash = { id: hl.id, until: Date.now() + 2500 };
  viewer.scrollPageIntoView({ pageNumber: hl.page, destArray: [null, { name: 'XYZ' }, null, top + 90, null] });
  paintPage(hl.page);
}

/** Shows a highlight where it is: in the view on screen if it is there, else in the other one. */
async function jumpTo(hl) {
  if (NARROW) setSide(false);
  if (view === 'read') {
    if (reading.jump(hl.id)) return;
    if (!hl.rects?.length) { toast('This highlight could not be found in the reading view.'); return; }
    if (!(await showPdf())) return; // it is on the PDF only
  }
  if (!pdfDoc) return;
  if (hl.rects?.length) { jumpOnPdf(hl); return; }

  // Made in the reading view and not yet placed on a page.
  const n = await pdfPageOf(hl);
  if (n) {
    viewer.currentPageNumber = n;
    if (await whenTextLayer(n)) await placeOnPage(n, hl.id);
    const now = paper.highlights.find((x) => x.id === hl.id);
    if (now?.rects?.length) jumpOnPdf(now);
    else toast(`That passage is on page ${n}, but its exact place could not be marked.`);
    return;
  }
  if (canRead() && await showReading() && reading.jump(hl.id)) return;
  toast('This highlight was made in the reading view and could not be found on the PDF pages.');
}

function renderHighlights() {
  const panel = $('panel-highlights');
  const hs = sortHighlights(paper.highlights);
  $('md-copy').disabled = $('md-download').disabled = !hs.length;
  if (!hs.length) {
    panel.replaceChildren(h('div.hint', 'Select text in the paper and pick a color to highlight it. Turn on the highlighter in the toolbar to mark text as soon as you select it.'));
    return;
  }
  const nodes = [];
  let page = null;
  for (const hl of hs) {
    // Highlights made in the reading view have no page until the PDF view has placed them.
    if ((hl.page || 0) !== page) { page = hl.page || 0; nodes.push(h('div.page-label', highlightPlace(hl))); }
    nodes.push(h('div.hl', {
      style: { '--c': colorCss(hl.color) }, role: 'button', tabIndex: 0,
      onclick: () => jumpTo(hl),
      onkeydown: (e) => { if (e.key === 'Enter') jumpTo(hl); },
    },
      h('div.txt', hl.text),
      h('button.icon-btn.del', { title: 'Delete highlight', 'aria-label': 'Delete highlight', onclick: (e) => { e.stopPropagation(); deleteHighlight(hl.id); } }, icon('trash', { size: 14 }))));
  }
  panel.replaceChildren(...nodes);
}

async function renderOutline() {
  const panel = $('panel-outline');
  if (view === 'read') {
    const list = reading?.sections || [];
    panel.replaceChildren(...(list.length ? list.map((s) => h('button.outline-item', {
      title: s.title,
      style: { paddingLeft: `${8 + (s.level - 1) * 14}px`, fontWeight: s.level > 1 ? 400 : 600 },
      onclick: () => { if (NARROW) setSide(false); reading.goTo(s.id); },
    }, s.title)) : [h('div.hint', 'This paper has no sections.')]));
    return;
  }
  if (!pdfDoc) { panel.replaceChildren(); return; }
  const doc = pdfDoc;
  let outline = null;
  try { outline = await doc.getOutline(); } catch {}
  if (view !== 'pdf' || doc !== pdfDoc) return; // the view changed while the outline was read
  if (!outline?.length) {
    panel.replaceChildren(h('div.hint', 'This PDF has no outline.'));
    return;
  }
  const build = (items, depth) => items.flatMap((item) => [
    h('button.outline-item', {
      title: item.title,
      style: { paddingLeft: `${8 + depth * 14}px`, fontWeight: depth ? 400 : 600 },
      onclick: () => { if (NARROW) setSide(false); if (item.dest) linkService.goToDestination(item.dest); },
    }, item.title),
    ...(item.items?.length ? build(item.items, depth + 1) : []),
  ]);
  panel.replaceChildren(...build(outline, 0));
}

// --- find ------------------------------------------------------------------------------------

function dispatchFind(type = '', findPrevious = false) {
  if (view === 'read') {
    const step = type === 'again' ? (findPrevious ? -1 : 1) : 0;
    const result = reading.find($('find-input').value, step);
    setFindCount(result, !result.total);
    return;
  }
  eventBus.dispatch('find', {
    source: window, type, query: $('find-input').value,
    caseSensitive: false, entireWord: false, highlightAll: true, findPrevious, matchDiacritics: false,
  });
}

function setFindCount(matches, notFound = false) {
  const el = $('find-count');
  const query = $('find-input').value;
  el.classList.toggle('none', notFound && !!query);
  if (!query) el.textContent = '';
  else if (notFound || !matches?.total) el.textContent = notFound ? 'No matches' : '';
  else el.textContent = `${matches.current} / ${matches.total}`;
}

eventBus.on('updatefindmatchescount', ({ matchesCount }) => setFindCount(matchesCount));
eventBus.on('updatefindcontrolstate', ({ state, matchesCount }) => setFindCount(matchesCount, state === FindState.NOT_FOUND));

function openFind() {
  $('findbar').hidden = false;
  const selected = tidyText(getSelection().toString());
  if (selected && selected.length < 80) $('find-input').value = selected;
  $('find-input').focus();
  $('find-input').select();
  if ($('find-input').value) dispatchFind();
}

function closeFind() {
  if ($('findbar').hidden) return;
  $('findbar').hidden = true;
  if (view === 'read') { reading?.clearFind(); readingEl.focus({ preventScroll: true }); return; }
  eventBus.dispatch('findbarclose', { source: window });
  container.focus();
}

$('find-toggle').addEventListener('click', () => ($('findbar').hidden ? openFind() : closeFind()));
$('find-input').addEventListener('input', () => dispatchFind());
$('find-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); dispatchFind('again', e.shiftKey); }
});
$('find-next').addEventListener('click', () => dispatchFind('again', false));
$('find-prev').addEventListener('click', () => dispatchFind('again', true));
$('find-close').addEventListener('click', closeFind);

// --- size of the side panel ---------------------------------------------------------------------
//
// ⌘+ / ⌘− / ⌘0 belong to the pane that was last clicked or typed in. In the side panel
// they make the whole panel larger or smaller (its text, its controls and, up to a share
// of the window, its width); the size is remembered on this device.

const SIDE_ZOOMS = [0.85, 1, 1.15, 1.3, 1.5, 1.75, 2];
let sideZoom = 1;
let activePane = 'paper';

function setSideZoom(z, { quiet = false } = {}) {
  sideZoom = SIDE_ZOOMS.includes(z) ? z : 1;
  const side = $('side');
  // Phones show the panel full-screen and have no zoom keys.
  const on = !NARROW && sideZoom !== 1;
  side.style.zoom = on ? String(sideZoom) : '';
  // Lengths inside a zoomed element are multiplied by the zoom: this keeps the panel
  // within 60% of the window however large its text gets.
  side.style.maxWidth = on ? `${60 / sideZoom}vw` : '';
  try { localStorage.setItem('ps-side-zoom', String(sideZoom)); } catch {}
  if (!quiet) toast(`Side panel ${Math.round(sideZoom * 100)}%`);
}

function stepSideZoom(dir) {
  const i = SIDE_ZOOMS.indexOf(sideZoom);
  setSideZoom(SIDE_ZOOMS[Math.max(0, Math.min(SIDE_ZOOMS.length - 1, (i === -1 ? 1 : i) + dir))]);
}

const sideIsActive = () => !NARROW && activePane === 'side' && !$('side').hidden;

setSideZoom(Number(localStorage.getItem('ps-side-zoom')), { quiet: true });
document.addEventListener('pointerdown', (e) => { activePane = e.target.closest?.('#side') ? 'side' : 'paper'; }, true);
document.addEventListener('focusin', (e) => {
  if (e.target.closest?.('#side')) activePane = 'side';
  else if (e.target.closest?.('#stage')) activePane = 'paper';
}, true);

// --- keyboard ----------------------------------------------------------------------------------

document.addEventListener('keydown', (e) => {
  const mod = e.metaKey || e.ctrlKey;
  const read = view === 'read';
  // In the reading view the browser's own find works on the page when ours cannot mark matches.
  if (mod && e.key === 'f' && !(read && !reading?.canFind)) { e.preventDefault(); openFind(); return; }
  // Zoom keys act on the pane last clicked or typed in: the paper, or the side panel
  // (highlights, outline, Ask).
  const side = sideIsActive();
  if (mod && (e.key === '=' || e.key === '+')) { e.preventDefault(); if (side) stepSideZoom(1); else if (read) setTextSize(textSize + 1); else viewer.increaseScale(); return; }
  if (mod && e.key === '-') { e.preventDefault(); if (side) stepSideZoom(-1); else if (read) setTextSize(textSize - 1); else viewer.decreaseScale(); return; }
  if (mod && e.key === '0') { e.preventDefault(); if (side) setSideZoom(1); else if (read) setTextSize(SIZE.normal); else viewer.currentScaleValue = 'auto'; return; }
  if (e.key === 'Escape') { closeFind(); hidePop(); hideSelTool(); setLook(false); $('figbox')?.remove(); return; }
  if (mod || e.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName)) return;
  if (e.key === 'h') {
    if (selectionAnchor()) highlightSelection(); else setPen(!penMode);
  } else if (/^[1-5]$/.test(e.key) && selectionAnchor()) {
    const c = HIGHLIGHT_COLORS[Number(e.key) - 1];
    setColor(c.id);
    highlightSelection(c.id);
  } else if ((e.key === 'Backspace' || e.key === 'Delete') && popFor) {
    deleteHighlight(popFor);
  }
});

// --- misc ----------------------------------------------------------------------------------------

let toastTimer = null;
function toast(message) {
  const el = $('toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3200);
}

// Edits made in the library (or another reader tab) while this paper is open.
db.onChange(async (msg, isLocal) => {
  if (isLocal || msg.what !== 'paper' || (msg.id && msg.id !== paperId) || !paper) return;
  const fresh = await db.getPaper(paperId);
  if (!fresh) {
    notice({ title: 'This paper was deleted', text: 'It is no longer in your library.', action: { label: 'Open library', fn: openLibrary } });
    return;
  }
  fresh.highlights ||= [];
  paper = fresh;
  renderHeader();
  renderHighlights();
  paintAll();
  if (reading?.ready) reading.paint();
});

// Highlights and status changes made here reach Drive (and the other device) on their own.
if (await clientId()) startAutoSync(platform);

if (paperId) load();
else notice({ title: 'No paper selected', text: 'Open a paper from your library.', action: { label: 'Open library', fn: openLibrary } });
