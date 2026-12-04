// The reading view: an arXiv paper as a one-column page built from arXiv's own HTML
// version (lib/arxivhtml.js), with the same highlights as the PDF.
//
// Highlights are not tied to this rendering. Each one is a passage of text; it is found
// again in the page by its words (lib/textmatch.js) and wrapped in <mark>. That way a
// highlight made on the PDF shows up here, and one made here can be placed on the PDF.
//
// The page is modeled as one long string: every text node in reading order, with a
// formula (<math>) counted as a single unit that is either inside a passage or not.

import { colorCss } from '../lib/util.js';
import { loadArticle } from '../lib/arxivhtml.js';
import { squash, findSpan, widen, lowerBound } from '../lib/textmatch.js';

const BLOCK = new Set([
  'p', 'div', 'section', 'article', 'header', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'ul', 'ol', 'dl', 'dt', 'dd',
  'table', 'thead', 'tbody', 'tr', 'td', 'th', 'caption', 'figure', 'figcaption', 'blockquote', 'pre', 'br', 'hr',
]);
const ANCHORS = 'p, li, figure, h1, h2, h3, h4, h5, h6, .ltx_para, .ltx_bibitem, .ltx_equation';
const canMark = typeof Highlight === 'function' && !!globalThis.CSS?.highlights;

/**
 * @param container       the scrolling element the article is mounted in
 * @param getHighlights   () => the paper's current highlights
 * @param getPages        () => number of PDF pages (0 if unknown), to guess where a PDF highlight lies
 * @param onBack          (pending: boolean) => show or hide the "back to where you were" control
 */
export function createReading({ container, getHighlights, getPages, onBack }) {
  let article = null;
  let sections = [];
  let cached = null;       // model of the current DOM; dropped whenever marks change
  let squashed = null;     // {text, s, map}: survives repaints, the text does not change
  let anchorList = null;
  let backStack = [];
  let pinned = null;       // position being held while images above it load
  let found = { query: '', hits: [], index: -1 };
  const needles = new Map();

  // --- the page as text -------------------------------------------------------------

  function model() {
    if (cached) return cached;
    const units = [];
    const parts = [];
    let len = 0;
    let gap = false; // a block boundary was crossed since the last text
    const push = (node, text, math) => {
      if (gap && len && !/\s$/.test(parts[parts.length - 1]) && !/^\s/.test(text)) { parts.push(' '); len += 1; }
      gap = false;
      units.push({ node, math, start: len, len: text.length });
      parts.push(text);
      len += text.length;
    };
    (function walk(el) {
      for (let c = el.firstChild; c; c = c.nextSibling) {
        if (c.nodeType === Node.TEXT_NODE) { if (c.data) push(c, c.data, false); continue; }
        if (c.nodeType !== Node.ELEMENT_NODE) continue;
        const tag = c.localName;
        if (tag === 'math') { const t = c.textContent; if (t) push(c, t, true); continue; }
        // Footnote bodies sit in the middle of a sentence in the markup but not on the page.
        if (tag === 'svg' || c.classList.contains('ltx_note_outer')) continue;
        const block = BLOCK.has(tag);
        if (block) gap = true;
        walk(c);
        if (block) gap = true;
      }
    })(article);
    const text = parts.join('');
    if (!squashed || squashed.text !== text) squashed = { text, ...squash(text) };
    cached = { units, starts: units.map((u) => u.start), text, S: squashed.s, map: squashed.map };
    return cached;
  }

  /** [start, end) in the page text of what a DOM range covers, or null. */
  function rangeOffsets(range, M) {
    const { units } = M;
    let lo = 0;
    let hi = units.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const u = units[mid];
      if (range.comparePoint(u.node, u.math ? u.node.childNodes.length : u.node.length) < 0) lo = mid + 1; else hi = mid;
    }
    let a = -1;
    let b = -1;
    for (let k = Math.max(0, lo - 1); k < units.length; k++) {
      const u = units[k];
      if (!range.intersectsNode(u.node)) { if (a !== -1 || k > lo) break; continue; }
      let s = u.start;
      let e = u.start + u.len;
      if (!u.math) {
        if (u.node === range.startContainer) s = u.start + range.startOffset;
        if (u.node === range.endContainer) e = u.start + range.endOffset;
      }
      if (e > s) { if (a === -1) a = s; b = e; }
    }
    return a === -1 ? null : [a, b];
  }

  /** A DOM range for [a, b) of the page text. */
  function rangeFor(M, a, b) {
    const { units, starts } = M;
    const range = document.createRange();
    let k = Math.max(0, lowerBound(starts, a + 1) - 1);
    if (a >= units[k].start + units[k].len && k + 1 < units.length) k += 1;
    let u = units[k];
    if (u.math) range.setStartBefore(u.node); else range.setStart(u.node, Math.min(Math.max(0, a - u.start), u.node.length));
    u = units[Math.max(0, lowerBound(starts, b) - 1)];
    if (u.math) range.setEndAfter(u.node); else range.setEnd(u.node, Math.min(Math.max(0, b - u.start), u.node.length));
    return range;
  }

  // --- highlights ---------------------------------------------------------------------

  function needleOf(hl) {
    const hit = needles.get(hl.id);
    if (hit && hit.text === hl.text) return hit.s;
    const s = squash(hl.text || '').s;
    needles.set(hl.id, { text: hl.text, s });
    return s;
  }

  /** [start, end) in the page text of a highlight, or null when its words are not here. */
  function locate(hl, M) {
    const needle = needleOf(hl);
    const size = M.S.length;
    if (!size) return null;
    const pages = getPages();
    let near = 0;
    if (typeof hl.at === 'number') near = hl.at * size;
    else if (hl.page && pages) near = ((hl.page - 0.5) / pages) * size;
    const span = findSpan(M.S, needle, Math.round(near));
    if (!span) return null;
    const last = M.map[span.end - 1];
    return widen(M.text, M.map[span.start], last + (M.text.codePointAt(last) > 0xffff ? 2 : 1), hl.text);
  }

  function wrapNode(node, hl) {
    const mark = document.createElement('mark');
    mark.className = 'ps-hl';
    mark.dataset.id = hl.id;
    mark.style.setProperty('--c', colorCss(hl.color));
    node.replaceWith(mark);
    mark.append(node);
  }

  // Works backwards through the page so that splitting a text node never moves text that
  // is still to be wrapped.
  function wrapSpan(M, a, b, hl) {
    const { units, starts } = M;
    for (let k = lowerBound(starts, b) - 1; k >= 0; k--) {
      const u = units[k];
      if (u.start + u.len <= a) break;
      if (u.math) { wrapNode(u.node, hl); continue; }
      const s = Math.max(a, u.start) - u.start;
      const e = Math.min(b, u.start + u.len) - u.start;
      if (e <= s) continue;
      let node = u.node;
      // White space alone is never wrapped: between table cells it is not allowed to be.
      if (!node.data.slice(s, e).trim()) continue;
      if (e < node.length) node.splitText(e);
      if (s > 0) node = node.splitText(s);
      wrapNode(node, hl);
    }
  }

  function unpaint() {
    const parents = new Set();
    for (const mark of article.querySelectorAll('mark.ps-hl')) {
      parents.add(mark.parentNode);
      mark.replaceWith(...mark.childNodes);
    }
    for (const p of parents) p.normalize();
    if (parents.size) cached = null;
  }

  /** Redraws every highlight whose words are found in the page. */
  function paint() {
    if (!article) return;
    unpaint();
    const M = model();
    const spans = [];
    for (const hl of getHighlights()) {
      const span = locate(hl, M);
      if (span) spans.push({ hl, a: span[0], b: span[1] });
    }
    spans.sort((x, y) => y.a - x.a);
    let limit = Infinity; // overlapping highlights: the later one in the page keeps its text
    for (const { hl, a, b } of spans) {
      const end = Math.min(b, limit);
      if (end > a) wrapSpan(M, a, end, hl);
      limit = Math.min(limit, a);
    }
    if (spans.length) cached = null;
    if (found.query) drawFind();
  }

  /** The selected passage: {text, at, rect} or null. `at` is its place in the paper, 0..1. */
  function selection() {
    const sel = getSelection();
    if (!article || !sel || sel.isCollapsed || !sel.rangeCount) return null;
    const range = sel.getRangeAt(0);
    if (!article.contains(range.commonAncestorContainer)) return null;
    const M = model();
    const off = rangeOffsets(range, M);
    if (!off) return null;
    let [a, b] = off;
    while (a < b && /\s/.test(M.text[a])) a += 1;
    while (b > a && /\s/.test(M.text[b - 1])) b -= 1;
    if (b <= a) return null;
    const rects = range.getClientRects();
    const last = rects[rects.length - 1] || range.getBoundingClientRect();
    return {
      text: M.text.slice(a, b).replace(/\s+/g, ' '),
      at: Math.round((lowerBound(M.map, a) / Math.max(1, M.S.length)) * 1e6) / 1e6,
      rect: { right: last.right, bottom: last.bottom },
    };
  }

  const marksOf = (id) => (article ? article.querySelectorAll(`mark.ps-hl[data-id="${CSS.escape(id)}"]`) : []);

  // --- moving around --------------------------------------------------------------------

  function scrollToEl(el, where = 'top') {
    const box = el.getBoundingClientRect();
    const view = container.getBoundingClientRect();
    const offset = where === 'center' ? Math.max(12, (view.height - box.height) / 2) : 12;
    container.scrollTop += box.top - view.top - offset;
  }

  function pulse(els) {
    for (const el of els) {
      el.classList.remove('flash');
      void el.offsetWidth; // restart the animation
      el.classList.add('flash');
    }
  }

  function jump(id) {
    const marks = marksOf(id);
    if (!marks.length) return false;
    unpin();
    scrollToEl(marks[0], 'center');
    pulse(marks);
    return true;
  }

  const byId = (id) => { try { return article.querySelector(`#${CSS.escape(id)}`); } catch { return null; } };

  function goTo(id) {
    const el = article && byId(id);
    if (!el) return false;
    unpin();
    scrollToEl(el);
    return true;
  }

  function onClick(e) {
    const link = e.target.closest?.('a[href^="#"]');
    if (!link || !getSelection().isCollapsed) return;
    e.preventDefault();
    let id = link.getAttribute('href').slice(1);
    try { id = decodeURIComponent(id); } catch {}
    const target = id && byId(id);
    if (!target) return;
    unpin();
    backStack.push(container.scrollTop);
    if (backStack.length > 20) backStack.shift();
    // A reference or equation is small: show it mid-screen. A section starts at the top.
    scrollToEl(target, target.getBoundingClientRect().height < container.clientHeight * 0.6 ? 'center' : 'top');
    pulse([target]);
    onBack?.(true);
  }

  function back() {
    if (!backStack.length) return;
    container.scrollTop = backStack.pop();
    onBack?.(backStack.length > 0);
  }

  // --- place in the paper -----------------------------------------------------------------

  const anchors = () => (anchorList ||= [...article.querySelectorAll(ANCHORS)]);

  /** Where the reader is: the first block reaching below the top edge, and how far above it starts. */
  function position() {
    if (!article) return null;
    const list = anchors();
    const top = container.getBoundingClientRect().top;
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid].getBoundingClientRect().bottom <= top + 1) lo = mid + 1; else hi = mid;
    }
    const el = list[lo];
    if (!el) return null;
    return { i: lo, dy: Math.round(top - el.getBoundingClientRect().top) };
  }

  function applyPosition(pos) {
    const el = anchors()[pos.i];
    if (!el) return;
    container.scrollTop += el.getBoundingClientRect().top - container.getBoundingClientRect().top + (pos.dy || 0);
  }

  function unpin() {
    if (!pinned) return;
    clearTimeout(pinned.timer);
    pinned = null;
  }

  /** Goes back to a saved position and holds it while pictures above it load. */
  function restore(pos) {
    if (!article || !pos || typeof pos.i !== 'number') return;
    applyPosition(pos);
    unpin();
    pinned = { pos, timer: setTimeout(unpin, 6000) };
  }

  function setSize(px) {
    const pos = position();
    container.style.setProperty('--article-size', `${px}px`);
    if (pos) applyPosition(pos);
  }

  // --- find -----------------------------------------------------------------------------------

  function clearFind() {
    found = { query: '', hits: [], index: -1 };
    if (canMark) { CSS.highlights.delete('ps-find'); CSS.highlights.delete('ps-find-cur'); }
  }

  function drawFind({ reveal = false } = {}) {
    if (!canMark) return;
    const M = model();
    const ranges = found.hits.slice(0, 400).map(([a, b]) => rangeFor(M, a, b));
    CSS.highlights.set('ps-find', new Highlight(...ranges));
    const cur = found.hits[found.index];
    if (!cur) { CSS.highlights.delete('ps-find-cur'); return; }
    const range = rangeFor(M, cur[0], cur[1]);
    const mark = new Highlight(range);
    mark.priority = 1;
    CSS.highlights.set('ps-find-cur', mark);
    if (reveal) {
      const box = range.getBoundingClientRect();
      const view = container.getBoundingClientRect();
      if (box.top < view.top + 60 || box.bottom > view.bottom - 60) container.scrollTop += box.top - view.top - view.height / 3;
    }
  }

  /** Looks for `query`; step +1 / -1 moves to the next or previous match. → {current, total} */
  function find(query, step = 0) {
    if (!article || !canMark) return { current: 0, total: 0 };
    const q = query.trim();
    if (!q) { clearFind(); return { current: 0, total: 0 }; }
    if (q !== found.query) {
      const M = model();
      const pattern = new RegExp(q.split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+'), 'giu');
      const hits = [];
      for (const m of M.text.matchAll(pattern)) {
        hits.push([m.index, m.index + m[0].length]);
        if (hits.length >= 2000) break;
      }
      // Start at the first match on or below the screen.
      let index = hits.length ? 0 : -1;
      const pos = position();
      const here = pos && anchors()[pos.i];
      if (here && hits.length) {
        const r = document.createRange();
        r.selectNodeContents(here);
        const off = rangeOffsets(r, M);
        if (off) {
          const k = hits.findIndex((hit) => hit[0] >= off[0]);
          index = k === -1 ? 0 : k;
        }
      }
      found = { query: q, hits, index };
    } else if (found.hits.length && step) {
      found.index = (found.index + step + found.hits.length) % found.hits.length;
    }
    drawFind({ reveal: true });
    return { current: found.index + 1, total: found.hits.length };
  }

  // --- opening -------------------------------------------------------------------------------

  async function open(arxivId) {
    const loaded = await loadArticle(arxivId);
    article = loaded.article;
    sections = loaded.sections || [];
    cached = null;
    anchorList = null;
    backStack = [];
    container.replaceChildren(article);
    article.addEventListener('click', onClick);
    // A picture that finishes loading above the place being held pushes the text down.
    article.addEventListener('load', () => { if (pinned) applyPosition(pinned.pos); }, true);
    for (const type of ['touchstart', 'wheel', 'mousedown', 'keydown']) container.addEventListener(type, unpin, { passive: true });
    container.addEventListener('scroll', () => {
      if (backStack.length && Math.abs(container.scrollTop - backStack[backStack.length - 1]) < 80) { backStack.pop(); onBack?.(backStack.length > 0); }
    }, { passive: true });
  }

  return {
    open,
    get ready() { return !!article; },
    get sections() { return sections; },
    canFind: canMark,
    paint,
    selection,
    markId: (target) => target?.closest?.('mark.ps-hl')?.dataset.id || null,
    jump,
    goTo,
    back,
    position,
    restore,
    setSize,
    find,
    clearFind,
  };
}
