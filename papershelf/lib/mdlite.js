// A small Markdown renderer for model answers, and KaTeX typesetting of the math in them.
//
// The input is untrusted (a model that may be quoting paper text), so it is never parsed
// as HTML: every node is made with createElement/createTextNode, the set of elements is
// fixed, and the only URL that reaches an attribute is an <a href> checked to be http(s).

const el = (tag) => document.createElement(tag);
const text = (s) => document.createTextNode(s);
const blank = (s) => !/\S/.test(s);

const MAX_DEPTH = 12; // of nested quotes and lists; anything deeper stays a paragraph

const RE_FENCE = /^( *)(`{3,}|~{3,})[ \t]*([^\s`]*)[^`]*$/;
const RE_HEAD = /^ *(#{1,6})(?:[ \t]+|$)(.*)$/;
const RE_HR = /^ *([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const RE_QUOTE = /^ *> ?/;
const RE_ITEM = /^( *)([-*+]|\d{1,9}[.)])(?:([ \t]+)|$)/;
const RE_SEP = /^\|?(?:[ \t]*:?-+:?[ \t]*\|)+(?:[ \t]*:?-+:?[ \t]*)?$/;

const RE_SPECIAL = /[\\`$*_[\]!<:\n]/g;
const RE_ASCII_PUNCT = /[!-/:-@[-`{-~]/;
const RE_PUNCT = /[\p{P}\p{S}]/u;
const RE_CLOSE = /\\[^]|\$\$/g;
const RE_MATH_EDGE = /\\[^]|\$\$|`+/g;
const RE_BR = /<br\s*\/?>/iy;
const RE_ANGLE = /<(https?:\/\/[^\s<>]+)>/iy;
// A bare URL ends at whitespace, at a bracket or quote, or where CJK text or punctuation starts.
const RE_URL = /https?:\/\/[^\s<>"`[\]\u2e80-\u9fff\uac00-\ud7af\uff00-\uffef]{1,2000}/iy;
const RE_DEST = /\(\s*(?:<([^<>\n]{0,2000})>|((?:[^\s()\\]|\\[^]|\((?:[^\s()\\]|\\[^])*\)){0,2000}))(?:\s+(?:"[^"\n]{0,500}"|'[^'\n]{0,500}'))?\s*\)/y;

export function renderMarkdown(source) {
  const out = document.createDocumentFragment();
  blocks(String(source ?? '').replace(/\r\n?/g, '\n').split('\n'), out, 0);
  out.normalize();
  return out;
}

// --- blocks ------------------------------------------------------------------------

function blocks(lines, parent, depth) {
  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    let m;
    if (blank(line)) i++;
    else if ((m = RE_FENCE.exec(line))) i = fence(lines, i, parent, m);
    else if ((m = RE_HEAD.exec(line))) {
      inline(m[2].replace(/[ \t]+#+[ \t]*$/, '').trim(), parent.appendChild(el(`h${Math.min(m[1].length, 4)}`)));
      i++;
    } else if (RE_HR.test(line)) {
      parent.appendChild(el('hr'));
      i++;
    } else if (depth < MAX_DEPTH && RE_QUOTE.test(line)) {
      const inner = [];
      for (; i < lines.length && RE_QUOTE.test(lines[i]); i++) inner.push(lines[i].replace(RE_QUOTE, ''));
      blocks(inner, parent.appendChild(el('blockquote')), depth + 1);
    } else if (depth < MAX_DEPTH && (m = RE_ITEM.exec(line))) i = list(lines, i, parent, depth, m);
    else if (isTable(lines, i)) i = table(lines, i, parent);
    else i = paragraph(lines, i, parent);
  }
}

function fence(lines, i, parent, [, indent, marks, lang]) {
  const body = [];
  for (i++; i < lines.length; i++) {
    const line = lines[i];
    const t = line.trim();
    if (t[0] === marks[0] && t.length >= marks.length && t === marks[0].repeat(t.length)) { i++; break; }
    let k = 0;
    while (k < indent.length && line.charCodeAt(k) === 32) k++;
    body.push(line.slice(k));
  }
  const pre = parent.appendChild(el('pre'));
  if (lang) pre.dataset.lang = lang.slice(0, 32);
  pre.appendChild(el('code')).textContent = body.join('\n');
  return i;
}

function paragraph(lines, i, parent) {
  const buf = [];
  let open = '';
  do {
    open = mathOpen(lines[i], open);
    buf.push(lines[i++].trimStart());
  } while (i < lines.length && !blank(lines[i]) && (open || !interrupts(lines, i)));
  inline(buf.join('\n').trimEnd(), parent.appendChild(el('p')));
  return i;
}

function interrupts(lines, i) {
  const line = lines[i];
  if (RE_FENCE.test(line) || RE_HEAD.test(line) || RE_HR.test(line) || RE_QUOTE.test(line) || isTable(lines, i)) return true;
  const m = RE_ITEM.exec(line);
  // As in CommonMark, an empty item or a numbered one not starting at 1 does not cut a paragraph short.
  return !!m && line.length > m[0].length && (m[2].length === 1 || parseInt(m[2], 10) === 1);
}

// Whether a paragraph line leaves display math ($$ or \[) open. If so the next lines
// belong to the formula even when they look like a list item or a heading ("+ b", "- c").
function mathOpen(line, open) {
  if (!open && !line.includes('$$') && !line.includes('\\[')) return '';
  RE_MATH_EDGE.lastIndex = 0;
  for (let m; (m = RE_MATH_EDGE.exec(line));) {
    const t = m[0];
    if (open) {
      if (t === open) open = '';
    } else if (t === '$$') open = '$$';
    else if (t === '\\[') open = '\\]';
    else if (t[0] === '`') {
      const j = closeTicks(line, RE_MATH_EDGE.lastIndex, t.length);
      if (j >= 0) RE_MATH_EDGE.lastIndex = j + t.length;
    }
  }
  return open;
}

const untab = (line) => (/^ *\t/.test(line) ? line.replace(/^[ \t]+/, (w) => w.replace(/\t/g, '    ')) : line);

// Lenient about indentation: a line indented two or more spaces past the marker belongs
// to the item, whatever the marker's width (models indent nested lists by 2, 3 or 4).
function list(lines, i, parent, depth, m) {
  const ordered = m[2].length > 1;
  const base = m[1].length;
  const listEl = parent.appendChild(el(ordered ? 'ol' : 'ul'));
  if (ordered && parseInt(m[2], 10) !== 1) listEl.setAttribute('start', String(parseInt(m[2], 10)));
  let line = lines[i];
  while (m) {
    const width = m[1].length + m[2].length + (m[3] && m[3].length <= 4 ? m[3].length : 1);
    const item = [line.slice(m[0].length)];
    m = null;
    for (i++; i < lines.length; i++) {
      let j = i;
      while (j < lines.length && blank(lines[j])) j++;
      if (j === lines.length) { i = j; break; }
      line = untab(lines[j]);
      const indent = line.search(/\S/);
      if (indent >= base + 2) {
        for (; i < j; i++) item.push('');
        item.push(line.slice(Math.min(indent, width)));
        continue;
      }
      const next = RE_ITEM.exec(line);
      if (next && indent >= base && (next[2].length > 1) === ordered) { m = next; i = j; }
      break;
    }
    const li = listEl.appendChild(el('li'));
    blocks(item, li, depth + 1);
    // A single paragraph is shown without its <p>, so simple lists stay compact.
    const paras = [...li.children].filter((c) => c.tagName === 'P');
    if (paras.length === 1) paras[0].replaceWith(...paras[0].childNodes);
  }
  return i;
}

function isTable(lines, i) {
  return i + 1 < lines.length && lines[i].includes('|') && lines[i + 1].includes('|') && RE_SEP.test(lines[i + 1].trim());
}

function table(lines, i, parent) {
  const head = cells(lines[i]);
  const align = cells(lines[i + 1]).map((c) => {
    const t = c.trim();
    return t.endsWith(':') ? (t.startsWith(':') ? 'center' : 'right') : '';
  });
  const wrap = parent.appendChild(el('div'));
  wrap.className = 'md-table';
  const tableEl = wrap.appendChild(el('table'));
  const row = (into, tag, texts) => {
    const tr = into.appendChild(el('tr'));
    head.forEach((_, c) => {
      const cell = tr.appendChild(el(tag));
      if (align[c]) cell.dataset.align = align[c];
      inline((texts[c] || '').trim(), cell);
    });
  };
  row(tableEl.appendChild(el('thead')), 'th', head);
  const body = tableEl.appendChild(el('tbody'));
  for (i += 2; i < lines.length && lines[i].includes('|'); i++) row(body, 'td', cells(lines[i]));
  return i;
}

// Splits a table row on "|", except inside code, math and after a backslash.
function cells(line) {
  const src = line.trim();
  const out = [];
  const memo = {};
  let start = 0;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '|') {
      out.push(src.slice(start, i));
      start = i + 1;
    } else if (c === '\\' || c === '`' || c === '$') {
      const a = atom(src, i, memo);
      if (a) i = a.end - 1;
    }
  }
  out.push(src.slice(start));
  if (out.length > 1 && blank(out[0])) out.shift();
  if (out.length > 1 && blank(out[out.length - 1])) out.pop();
  return out;
}

// --- inline ------------------------------------------------------------------------

function closeTicks(src, from, n) {
  for (let j = from; (j = src.indexOf('`', j)) !== -1;) {
    let k = j + 1;
    while (src.charCodeAt(k) === 96) k++;
    if (k - j === n) return j;
    j = k;
  }
  return -1;
}

// The "$" that closes inline math opened at src[i], or -1. Written so that prices are
// left alone: no space after the opening "$", none before the closing one, no digit
// after it, and no other "$" or code in between ("$5 and $10", "$5-$10", "US$5 and A$7").
function closeDollar(src, i) {
  if (blank(src[i + 1] || '')) return -1;
  for (let j = i + 1; j < src.length; j++) {
    const c = src.charCodeAt(j);
    if (c === 92) j++;
    else if (c === 96) return -1;
    else if (c === 36) return /\s/.test(src[j - 1]) || /\d/.test(src[j + 1] || '') ? -1 : j;
  }
  return -1;
}

// Where `close` ($$, \) or \]) next appears unescaped. A failed search is remembered in
// `memo`, so text full of unmatched openers is still scanned only once.
function findClose(src, from, close, memo) {
  if (memo[close]) return -1;
  RE_CLOSE.lastIndex = from;
  for (let m; (m = RE_CLOSE.exec(src));) if (m[0] === close) return m.index;
  memo[close] = true;
  return -1;
}

// The escape, code span or math starting at src[i] (a backslash, backtick or dollar), or
// null when that character is ordinary text. kind: t(ext), c(ode), m(ath), d(isplay
// math), b(reak). Shared with the table splitter, so both agree on what a span is.
function atom(src, i, memo) {
  const c = src[i];
  const next = src[i + 1];
  if (c === '`') {
    let n = 1;
    while (src[i + n] === '`') n++;
    const j = closeTicks(src, i + n, n);
    return j < 0 ? { end: i + n, kind: 't', text: src.slice(i, i + n) } : { end: j + n, kind: 'c', text: src.slice(i + n, j) };
  }
  if (c === '$') {
    if (next !== '$') {
      const j = closeDollar(src, i);
      return j < 0 ? null : { end: j + 1, kind: 'm', text: src.slice(i + 1, j) };
    }
    const j = findClose(src, i + 2, '$$', memo);
    // An unclosed $$ is usually a formula still being streamed: the rest stays literal.
    if (j < 0) return { end: i + 2, kind: 't', text: '$$', rest: true };
    const tex = src.slice(i + 2, j);
    return blank(tex) ? { end: j + 2, kind: 't', text: src.slice(i, j + 2) } : { end: j + 2, kind: 'd', text: tex };
  }
  if (next === '(' || next === '[') {
    const j = findClose(src, i + 2, next === '(' ? '\\)' : '\\]', memo);
    const tex = j < 0 ? '' : src.slice(i + 2, j);
    // "\[12\]" is an escaped citation, not an equation.
    if (!blank(tex) && !(next === '[' && /^[\d\s,;\u2013-]+$/.test(tex))) return { end: j + 2, kind: next === '(' ? 'm' : 'd', text: tex };
  }
  if (next === '\n') return { end: i + 2, kind: 'b' };
  return next && RE_ASCII_PUNCT.test(next) ? { end: i + 2, kind: 't', text: next } : null;
}

function atomNode(a) {
  if (a.kind === 't') return text(a.text);
  if (a.kind === 'b') return el('br');
  if (a.kind === 'c') {
    const code = el('code');
    const s = a.text.replace(/\n/g, ' ');
    code.textContent = !blank(s) && s.startsWith(' ') && s.endsWith(' ') ? s.slice(1, -1) : s;
    return code;
  }
  const span = el('span');
  const tex = a.text.trim();
  span.className = 'md-math';
  span.dataset.tex = tex;
  if (a.kind === 'd') span.dataset.display = '';
  span.textContent = tex;
  return span;
}

function safeUrl(raw) {
  if (!/^https?:\/\//i.test(raw)) return null;
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

function linkEl(href, label) {
  const a = el('a');
  a.href = href;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  if (label) a.textContent = label;
  return a;
}

// Trailing punctuation is not part of a bare URL, nor is a ")" that closes a "(" before it.
function bareUrl(src, from) {
  RE_URL.lastIndex = from;
  const url = RE_URL.exec(src)?.[0] || '';
  let end = url.length;
  let extra = url.split(')').length - url.split('(').length;
  for (; end > 0; end--) {
    const c = url[end - 1];
    if (c === ')' && extra > 0) extra--;
    else if (!/[.,;:!?*_~'"]/.test(c)) break;
  }
  return url.slice(0, end);
}

// Emphasis markers and "[" are first written out as plain text nodes and remembered;
// once their partner turns up, the nodes in between are moved into the new element.
// Markers that never find a partner are already what they should be: literal text.
function inline(src, parent) {
  const delims = [];
  const brackets = [];
  const memo = {};
  let start = 0; // start of the plain text not yet written out
  const put = (node, from, to) => {
    if (from > start) parent.appendChild(text(src.slice(start, from)));
    start = to;
    return node && parent.appendChild(node);
  };

  for (let i = 0; i < src.length;) {
    RE_SPECIAL.lastIndex = i;
    const hit = RE_SPECIAL.exec(src);
    if (!hit) break;
    i = hit.index;
    const c = src[i];
    let m;
    let href;
    if (c === '\\' || c === '`' || c === '$') {
      const a = atom(src, i, memo);
      if (a?.rest) {
        put(text(src.slice(i).replace(/\n/g, ' ')), i, src.length);
        break;
      }
      if (a) put(atomNode(a), i, a.end);
      i = a ? a.end : i + 1;
    } else if (c === '*' || c === '_') {
      let n = 1;
      while (src[i + n] === c) n++;
      const before = src[i - 1] || ' ';
      const after = src[i + n] || ' ';
      const wsB = /\s/.test(before);
      const wsA = /\s/.test(after);
      // "*" only needs a non-space on its inner side, which is looser than CommonMark and
      // lets "**标题：**正文" work. "_" follows CommonMark, so snake_case stays as it is.
      let open = !wsA;
      let close = !wsB;
      if (c === '_') {
        const pB = RE_PUNCT.test(before);
        const pA = RE_PUNCT.test(after);
        const left = open && (!pA || wsB || pB);
        const right = close && (!pB || wsA || pA);
        open = left && (!right || pB);
        close = right && (!left || pA);
      }
      const node = put(text(src.slice(i, i + n)), i, i + n);
      if (open || close) delims.push({ node, ch: c, n, orig: n, open, close, prev: delims.length - 1, dead: false });
      i += n;
    } else if (c === '[' || (c === '!' && src[i + 1] === '[')) {
      const image = c === '!';
      const to = i + (image ? 2 : 1);
      brackets.push({ node: put(text(src.slice(i, to)), i, to), base: delims.length, image, dead: false });
      i = to;
    } else if (c === ']') {
      const open = brackets.pop();
      const dest = open && !open.dead && src[i + 1] === '(' ? linkDest(src, i + 1) : null;
      if (!dest) { i++; continue; }
      put(null, i, dest.end);
      emphasis(delims, open.base);
      delims.length = open.base;
      href = open.image ? null : safeUrl(dest.url);
      const box = href ? linkEl(href) : document.createDocumentFragment();
      while (open.node.nextSibling) box.appendChild(open.node.nextSibling);
      if (open.image) open.node.replaceWith(box.textContent); // an image is shown as its alt text
      else {
        if (href) {
          // no links inside links: neither a bare URL used as the label, nor an enclosing "["
          for (const a of box.querySelectorAll('a')) a.replaceWith(...a.childNodes);
          for (const b of brackets) if (!b.image) b.dead = true;
          if (!box.textContent) box.textContent = dest.url;
        }
        open.node.replaceWith(box); // without an http(s) address, just the label
      }
      i = dest.end;
    } else if (c === '<') {
      RE_BR.lastIndex = RE_ANGLE.lastIndex = i;
      if (RE_BR.test(src)) {
        put(el('br'), i, RE_BR.lastIndex);
        i = RE_BR.lastIndex;
      } else if ((m = RE_ANGLE.exec(src)) && (href = safeUrl(m[1]))) {
        put(linkEl(href, m[1]), i, i + m[0].length);
        i += m[0].length;
      } else i++;
    } else if (c === ':') {
      m = src.startsWith('://', i) && /https?$/i.exec(src.slice(Math.max(start, i - 5), i));
      const from = m ? i - m[0].length : -1;
      const url = from < 0 || /[A-Za-z0-9]/.test(src[from - 1] || '') ? '' : bareUrl(src, from);
      if ((href = safeUrl(url))) {
        put(linkEl(href, url), from, from + url.length);
        i = from + url.length;
      } else i++;
    } else if (c === '\n') {
      // two spaces before the line end make a hard break; otherwise the lines are joined
      let k = i;
      while (k > start && src[k - 1] === ' ') k--;
      put(i - k >= 2 ? el('br') : text(' '), k, i + 1);
      i++;
    } else i++;
  }
  put(null, src.length, src.length);
  emphasis(delims, 0);
}

function linkDest(src, i) {
  RE_DEST.lastIndex = i;
  const m = RE_DEST.exec(src);
  return m && { url: (m[1] ?? m[2]).replace(/\\([!-/:-@[-`{-~])/g, '$1'), end: RE_DEST.lastIndex };
}

// CommonMark's emphasis pass over the markers from `base` up: each closing run takes the
// nearest opening run of the same character. `prev` links skip what is already settled
// and `bottom` records failed searches, which keeps this linear on hostile input.
function emphasis(delims, base) {
  const bottom = {};
  for (let ci = base; ci < delims.length; ci++) {
    const c = delims[ci];
    if (c.dead || !c.close) continue;
    const key = `${c.ch}${c.open}${c.orig % 3}`;
    const floor = bottom[key] ?? base - 1;
    let oi = c.prev;
    let o = null;
    for (; oi > floor; oi = o.prev) {
      o = delims[oi];
      if (o.dead || o.ch !== c.ch || !o.open) continue;
      // the "rule of three", which keeps **a*b** from pairing the lone star with the bold marker
      if ((o.close || c.open) && (o.orig + c.orig) % 3 === 0 && (o.orig % 3 || c.orig % 3)) continue;
      break;
    }
    if (oi <= floor) {
      bottom[key] = ci - 1;
      if (!c.open) c.dead = true;
      continue;
    }
    const use = o.n >= 2 && c.n >= 2 ? 2 : 1;
    const wrap = el(use === 2 ? 'strong' : 'em');
    for (let x; (x = o.node.nextSibling) !== c.node;) wrap.appendChild(x);
    c.node.before(wrap);
    o.node.data = o.node.data.slice(use);
    c.node.data = c.node.data.slice(use);
    o.n -= use;
    c.n -= use;
    c.prev = o.n ? oi : o.prev;
    if (!o.n) o.dead = true;
    if (c.n) ci--;
    else c.dead = true;
  }
}

// --- math --------------------------------------------------------------------------

let katexReady = null;
const typeset = new Map(); // "D" or "I" + TeX -> { node } to copy, or { error }

function loadKatex() {
  katexReady ||= (async () => {
    try {
      // Without its stylesheet KaTeX output is unreadable, so wait for both.
      const css = new Promise((resolve, reject) => {
        const link = el('link');
        link.rel = 'stylesheet';
        link.href = new URL('../third_party/katex/katex.min.css', import.meta.url).href;
        link.onload = resolve;
        link.onerror = reject;
        document.head.appendChild(link);
      });
      const [mod] = await Promise.all([import(new URL('../third_party/katex/katex.mjs', import.meta.url).href), css]);
      return mod.default;
    } catch {
      return null;
    }
  })();
  return katexReady;
}

function renderTex(katex, tex, display) {
  const box = el('span');
  try {
    // With throwOnError off KaTeX prints an unknown command in errorColor and carries on;
    // the app's own red is used so that it stays readable in the dark scheme.
    katex.render(tex, box, { displayMode: display, throwOnError: false, trust: false, strict: 'ignore', errorColor: 'var(--danger, #cc0000)' });
    const failed = box.querySelector('.katex-error');
    return failed ? { error: failed.getAttribute('title') || 'This formula could not be typeset' } : { node: box };
  } catch (e) {
    return { error: String(e?.message || e) };
  }
}

/**
 * Typesets the math placeholders under `root`. Never throws: if KaTeX cannot be loaded,
 * or cannot parse a formula, that formula stays as its TeX source.
 * Results are kept, so calling this again after every streamed chunk is cheap.
 */
export async function typesetMath(root) {
  try {
    const pending = '.md-math:not(.md-math-done, .md-math-error)';
    if (!root?.querySelector?.(pending)) return;
    const katex = await loadKatex();
    if (!katex) return;
    for (const span of root.querySelectorAll(pending)) {
      const display = span.hasAttribute('data-display');
      const tex = span.dataset.tex ?? span.textContent;
      const key = (display ? 'D' : 'I') + tex;
      let made = typeset.get(key);
      if (!made) {
        made = renderTex(katex, tex, display);
        if (typeset.size >= 2000) typeset.clear();
        typeset.set(key, made);
      }
      if (made.node) {
        span.replaceChildren(...made.node.cloneNode(true).childNodes);
        span.classList.add('md-math-done');
      } else {
        span.title = made.error;
        span.classList.add('md-math-error');
      }
    }
  } catch {
    // whatever was not typeset keeps showing its TeX
  }
}
