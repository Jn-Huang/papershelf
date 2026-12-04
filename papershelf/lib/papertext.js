// A paper as text for a language model.
//
// Two sources, best first:
//   1. arXiv's own HTML rendition (LaTeXML output), converted to Markdown: sections keep
//      their numbers, formulas come out as their LaTeX source, tables as pipe tables.
//   2. The PDF, read with pdf.js: one block per page under a "--- Page N ---" marker,
//      lines joined back into paragraphs where the layout shows how.
//
// DOM contexts only. Nothing heavy happens on import: pdf.js and the storage layer are
// loaded the first time they are needed.

const MAX_CHARS = 1_500_000;   // of returned text; a model's context is the real limit
const MAX_PAGES = 400;
const MIN_HTML_CHARS = 2000;   // shorter than this and the HTML rendition is a stub
const MIN_CHARS_PER_PAGE = 250;  // a page of a paper has ten times that
const HTML_TIMEOUT_MS = 25_000;

const OMITTED_NOTE = '[The rest of the paper was omitted here: it is too long to include in full.]';

/**
 * The text of `paper` for a model.
 * Returns {text, source: 'arxiv-html' | 'pdf', pages, chars, truncated}. `pages` is the
 * PDF's page count (for arXiv HTML: what the library record says, 0 if unknown).
 * `readPdf` replaces how the PDF bytes are obtained (tests); by default they come from
 * the papers folder, whose errors (NeedsAccessError, MissingFileError) pass through.
 */
export async function paperText(paper, { signal, readPdf } = {}) {
  throwIfAborted(signal);
  if (paper?.arxivId) {
    const md = await arxivMarkdown(paper.arxivId, signal);
    // Some renditions are a one-line stub ("See pages 1-last of main.pdf") or lost most
    // of the paper to conversion errors: the PDF is the better source then.
    const whole = md && md.length >= MIN_HTML_CHARS && !(paper.pages > 0 && md.length < paper.pages * MIN_CHARS_PER_PAGE);
    if (whole) {
      const { text, truncated } = capMarkdown(md, MAX_CHARS);
      return { text, source: 'arxiv-html', pages: paper.pages || 0, chars: text.length, truncated };
    }
  }
  throwIfAborted(signal);
  const read = readPdf || (await import('./platform.js')).readPdf;
  const bytes = await read(paper);
  if (!bytes) throw new Error('This paper has no PDF on this device.');
  const res = await pdfBytesToText(bytes, { signal });
  return { text: res.text, source: 'pdf', pages: res.pages, chars: res.text.length, truncated: res.truncated };
}

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  throw signal.reason || new DOMException('The operation was aborted.', 'AbortError');
}

// What arxiv.org answered for the papers asked about lately. A conversation asks for the
// same paper again and again; that should not be a download each time.
const arxivSeen = new Map(); // arXiv id -> {at, md}; md is null when arXiv has no HTML
const ARXIV_KEEP = 4;
const ARXIV_FRESH_MS = 6 * 3600 * 1000;
const ARXIV_RETRY_MS = 10 * 60 * 1000;

/** arXiv's HTML rendition as Markdown, or null when there is none (or none to be had now). */
async function arxivMarkdown(arxivId, signal) {
  const seen = arxivSeen.get(arxivId);
  if (seen && Date.now() - seen.at < (seen.md ? ARXIV_FRESH_MS : ARXIV_RETRY_MS)) return seen.md;
  const md = await fetchArxivMarkdown(arxivId, signal);
  if (md === undefined) return null; // arxiv.org could not be asked: try again next time
  arxivSeen.delete(arxivId);
  arxivSeen.set(arxivId, { at: Date.now(), md });
  while (arxivSeen.size > ARXIV_KEEP) arxivSeen.delete(arxivSeen.keys().next().value);
  return md;
}

/** Markdown, null for "this paper has no HTML rendition", undefined when the request failed. */
async function fetchArxivMarkdown(arxivId, signal) {
  const ctl = new AbortController();
  const onAbort = () => ctl.abort(signal.reason);
  signal?.addEventListener('abort', onAbort);
  const timer = setTimeout(() => ctl.abort(), HTML_TIMEOUT_MS);
  let html;
  try {
    const res = await fetch('https://arxiv.org/html/' + encodeURI(arxivId), { credentials: 'omit', signal: ctl.signal });
    if (!res.ok) return res.status === 404 ? null : undefined;
    html = await res.text();
  } catch (e) {
    // The caller gave up: that is not a reason to go and read the PDF.
    if (signal?.aborted) throw e;
    return undefined;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
  try {
    const doc = parseArxivHtml(html);
    return doc.querySelector('article.ltx_document') ? arxivHtmlToMarkdown(doc) : null;
  } catch (e) {
    console.warn('Papershelf: could not convert the arXiv HTML of', arxivId, e);
    return null;
  }
}

/**
 * An arXiv HTML page as a Document holding just the paper. The page around the paper is
 * left out before parsing: it is not needed, and its inline event handlers would each
 * log a Content Security Policy error in an extension page.
 */
export function parseArxivHtml(html) {
  const start = html.search(/<article\b/i);
  const end = html.toLowerCase().lastIndexOf('</article>');
  const body = start >= 0 && end > start ? html.slice(start, end + '</article>'.length) : '';
  return new DOMParser().parseFromString(`<!doctype html><meta charset="utf-8"><body>${body}`, 'text/html');
}

/** Cuts Markdown at the last heading (else paragraph) that fits. */
function capMarkdown(text, limit) {
  if (text.length <= limit) return { text, truncated: false };
  const head = text.slice(0, limit);
  let cut = -1;
  const re = /\n#{1,6} /g;
  for (let m = re.exec(head); m; m = re.exec(head)) cut = m.index;
  if (cut < limit * 0.6) cut = head.lastIndexOf('\n\n');
  if (cut < limit * 0.3) cut = head.lastIndexOf('\n');
  if (cut <= 0) cut = limit;
  return { text: `${head.slice(0, cut).trimEnd()}\n\n${OMITTED_NOTE}`, truncated: true };
}

// =====================================================================================
// arXiv HTML (LaTeXML) -> Markdown
// =====================================================================================

const TEXT = 3;
const ELEMENT = 1;

const SKIP_TAGS = new Set([
  'script', 'style', 'nav', 'button', 'img', 'object', 'embed', 'iframe', 'video', 'audio', 'canvas', 'picture',
  'source', 'input', 'select', 'textarea', 'form', 'link', 'meta', 'head', 'template', 'noscript', 'hr',
]);

// Page furniture, marks that only make sense on screen, and text that repeats content.
const SKIP_CLASS = new RegExp(`(?:^|\\s)(?:${[
  'ltx_TOC', 'ltx_toclist', 'ltx_pagination', 'ltx_rule', 'ltx_page_navbar', 'ltx_page_header', 'ltx_page_footer',
  'ltx_page_logo', 'ltx_listing_data', 'ltx_note_mark', 'ltx_tag_note', 'ltx_note_type', 'ltx_author_before',
  'ltx_bib_cited', 'ltx_nodisplay', 'sr-only', 'package-alerts', 'ltx_role_footnotemark',
].join('|')})(?:\\s|$)`);

const BLOCK_TAGS = new Set([
  'p', 'div', 'section', 'article', 'li', 'dd', 'dt', 'figcaption', 'caption', 'tr', 'td', 'th', 'tbody', 'thead',
  'tfoot', 'details', 'summary', 'address', 'main', 'aside', 'center', 'header', 'footer',
]);

// LaTeX layout commands LaTeXML did not know: shown in red on the page, noise in text.
const LAYOUT_MACRO = /^\\(?:xspace|noindent|par|centering|small|footnotesize|scriptsize|normalsize|large|vspace|hspace|vfill|hfill|looseness|sloppy|raggedright|raggedleft|newpage|clearpage|pagebreak|linebreak|nobreak|allowbreak|phantom|vskip|hskip|bigskip|medskip|smallskip|toprule|midrule|bottomrule|cmidrule|hline|cline)\b/;

// Stand-ins that survive the tidying of white space inside a listing.
const VERBATIM_SPACE = '\u0001';
const VERBATIM_BREAK = '\u0002';

/** Collects the output of the walk: inline text gathers in `buf` until a block ends it. */
class Out {
  constructor() {
    this.blocks = [];
    this.kinds = [];
    this.buf = '';
    this.runin = ''; // a run-in title ("Theorem 1.") waiting for the paragraph it opens
    this.rev = 0;    // bumps whenever a block is closed
  }

  text(s) { if (s) this.buf += s; }

  flush() {
    // A line of the paper's own text that begins like a heading ("## Question", in a
    // prompt it quotes) must not read as one.
    const t = tidyInline(this.buf).replace(/^(#{1,6} )/gm, '\\$1');
    this.buf = '';
    if (!t) return;
    this.push(this.runin ? `${this.runin} ${t}` : t, 'p');
    this.runin = '';
  }

  block(s, kind = 'block') {
    this.flush();
    if (this.runin) { this.push(this.runin, 'p'); this.runin = ''; }
    if (s) this.push(s, kind);
  }

  push(s, kind) {
    this.blocks.push(s);
    this.kinds.push(kind);
    this.rev++;
  }

  end() {
    this.block('');
    return this;
  }

  /** Everything as one line. */
  inline() {
    return joinBold(this.end().blocks.join(' ').replace(/\s*\n\s*/g, ' ').replace(/ {2,}/g, ' ')).trim();
  }
}

/** Two bold runs side by side are one: "**a****b**" is "**ab**", "**a** **b**" is "**a b**". */
function joinBold(s) {
  return s.replace(/\*\*\*\*/g, '').replace(/(\S)\*\* \*\*(?=\S)/g, '$1 ');
}

function tidyInline(s) {
  return joinBold(s
    .replace(/[\u200b\u200c\u2060\ufeff\u00ad]/g, '')
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{2,}/g, '\n'))
    .trim();
}

const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();

/**
 * Markdown for a model from a parsed arXiv HTML page (LaTeXML output). '' when the
 * document is not one.
 */
export function arxivHtmlToMarkdown(doc) {
  const article = doc.querySelector('article.ltx_document') || doc.querySelector('.ltx_document');
  if (!article) return '';
  const out = new Out();
  const ctx = { flat: false, table: false, code: false, noEmph: false, noNotes: false, skip: null, bold: false, italic: false, figure: false };
  // The title leads, also when the paper prints a notice above it.
  const title = article.querySelector('h1.ltx_title_document, .ltx_title_document');
  if (title) heading(title, out, ctx);
  kids(article, out, { ...ctx, skip: title });
  out.end();
  return out.blocks.join('\n\n').replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
}

function kids(el, out, ctx) {
  for (let c = el.firstChild; c; c = c.nextSibling) walk(c, out, ctx);
}

/** The content of `el` as one line of text. */
function flat(el, ctx, over) {
  const out = new Out();
  kids(el, out, { ...ctx, flat: true, ...over });
  return out.inline();
}

function walk(node, out, ctx) {
  if (node.nodeType === TEXT) { emitText(node.data, out, ctx); return; }
  if (node.nodeType !== ELEMENT || node === ctx.skip) return;
  const el = node;
  const tag = el.localName;
  if (SKIP_TAGS.has(tag)) return;
  const cls = el.getAttribute('class') || '';
  if (cls && SKIP_CLASS.test(cls)) return;
  const has = (name) => cls.includes(name) && el.classList.contains(name);

  if (tag === 'math') { math(el, out, ctx); return; }
  if (tag === 'svg') { picture(el, out, ctx); return; }
  if (tag === 'br') { out.text(ctx.flat ? ' ' : '\n'); return; }
  if (has('ltx_note')) { note(el, out, ctx); return; }
  if (tag === 'table' && /ltx_eqn_table|ltx_equation/.test(cls)) { equation(el, out, ctx); return; }
  if (tag === 'table' || has('ltx_tabular')) { tabular(el, out, ctx); return; }
  if (tag === 'figure' || has('ltx_float')) { figure(el, out, ctx); return; }
  if (/^h[1-6]$/.test(tag)) { heading(el, out, ctx); return; }
  if (has('ltx_abstract')) { abstract(el, out, ctx); return; }
  if (has('ltx_authors')) { authors(el, out, ctx); return; }
  if (has('ltx_dates')) {
    const t = flat(el, ctx);
    if (t && t.length < 100) out.block(`Date: ${t}`, 'p');
    return;
  }
  if (has('ltx_biblist')) { bibList(el, out, ctx); return; }
  if (tag === 'ul' || tag === 'ol' || tag === 'dl') { list(el, out, ctx); return; }
  if (has('ltx_listing')) { listing(el, out, ctx); return; }
  if (tag === 'pre') { codeBlock(el.textContent.replace(/\u00a0/g, ' ').split('\n'), out, ctx); return; }
  if (tag === 'blockquote') { quote(el, out, ctx); return; }
  if (has('ltx_ERROR')) {
    const t = clean(el.textContent);
    if (t && !LAYOUT_MACRO.test(t)) emitText(t, out, ctx);
    return;
  }

  if (BLOCK_TAGS.has(tag)) {
    out.flush();
    kids(el, out, ctx);
    out.flush();
    return;
  }

  // A paragraph inside a box that sits in running text (\parbox, \makecell); the parts
  // of a reference (authors, title, where it appeared).
  if (has('ltx_p') || has('ltx_bibblock')) {
    out.text(ctx.flat ? ' ' : '\n');
    kids(el, out, ctx);
    out.text(ctx.flat ? ' ' : '\n');
    return;
  }
  if (tag === 'a') { link(el, out, ctx); return; }
  if (tag === 'sup' || tag === 'sub') { script(el, out, ctx, tag === 'sup' ? '^' : '_'); return; }
  if (tag === 'code' && !ctx.code) {
    const t = clean(el.textContent);
    if (t) out.text(t.includes('`') ? t : `\`${t}\``);
    return;
  }
  if (!ctx.noEmph && !ctx.code) {
    if (!ctx.bold && (tag === 'b' || tag === 'strong' || has('ltx_font_bold'))) { emphasis(el, out, ctx, '**', 'bold'); return; }
    if (!ctx.italic && !ctx.bold && tag === 'em') { emphasis(el, out, ctx, '*', 'italic'); return; }
    if (ctx.table && !ctx.underline && has('ltx_underline')) { emphasis(el, out, ctx, '_', 'underline'); return; }
  }
  kids(el, out, ctx);
}

function emitText(data, out, ctx) {
  if (ctx.code) {
    // In a listing, a run of spaces inside a span is indentation; white space with a
    // line break in it is only the layout of the HTML source.
    if (/^[ \u00a0]+$/.test(data)) { out.text(VERBATIM_SPACE.repeat(data.length)); return; }
    out.text(data.replace(/\s+/g, ' '));
    return;
  }
  let s = data.replace(/\s+/g, ' ');
  if (s.includes('$')) s = s.replace(/\$/g, '\\$');
  if (ctx.table && s.includes('|')) s = s.replace(/\|/g, '\\|');
  out.text(s);
}

// --- formulas ------------------------------------------------------------------------

/** The LaTeX source of a <math> element. */
function texOf(el) {
  let tex = '';
  const ann = el.querySelector('annotation[encoding="application/x-tex"]');
  if (ann) tex = ann.textContent || '';
  if (!tex.trim()) tex = el.getAttribute('alttext') || '';
  // LaTeXML wraps long sources with a comment sign at the line end.
  tex = tex.replace(/(^|[^\\])%[ \t]*\n\s*/g, '$1').replace(/\s+/g, ' ').trim();
  tex = tex.replace(/^(?:\\(?:displaystyle|textstyle)(?![a-zA-Z])\s*)+/, '');
  // Names LaTeXML uses inside for signs that have a common one.
  if (tex.includes('\\lx@')) tex = tex.replace(/\\lx@sectionsign(?![a-zA-Z@])/g, '\\S').replace(/\\lx@paragraphsign(?![a-zA-Z@])/g, '\\P');
  if (!tex) {
    // No source recorded: the characters of the formula are better than nothing.
    const copy = el.cloneNode(true);
    for (const a of copy.querySelectorAll('annotation, annotation-xml')) a.remove();
    tex = clean(copy.textContent);
  }
  return tex;
}

/** A pipe ends a table cell in Markdown, so inside tables formulas spell theirs out. */
const tablePipes = (tex) => tex.replace(/\\\|/g, '\\Vert ').replace(/\|/g, '\\vert ');

function math(el, out, ctx) {
  let tex = texOf(el);
  if (!tex) return;
  if (ctx.table) tex = tablePipes(tex);
  const display = el.getAttribute('display') === 'block';
  if (display && !ctx.flat && !ctx.code) out.block(`$$${tex}$$`, 'math');
  else out.text(display ? `$$${tex}$$` : `$${tex}$`);
}

/**
 * A numbered or multi-line display formula. LaTeXML lays these out as a table: one row
 * per line, one cell per alignment column, the number in a cell of its own.
 */
function equation(el, out, ctx) {
  const rows = [];
  for (const tr of tableRows(el)) {
    const cells = [];
    let num = '';
    for (const td of tr.children) {
      const c = td.getAttribute('class') || '';
      if (/ltx_eqn_eqno/.test(c)) { num = clean(td.textContent) || num; continue; }
      if (/ltx_eqn_\w*pad(?:left|right)/.test(c)) continue;
      cells.push(equationCell(td, ctx));
    }
    while (cells.length && !cells[cells.length - 1]) cells.pop();
    if (cells.some(Boolean)) rows.push({ cells, num });
    else if (num && rows.length && !rows[rows.length - 1].num) rows[rows.length - 1].num = num;
  }
  if (!rows.length) return;

  let tex;
  let tail = '';
  if (rows.length === 1) {
    tex = rows[0].cells.filter(Boolean).join(' ');
    tail = rows[0].num;
  } else {
    const nums = rows.map((r) => r.num).filter(Boolean);
    const aligned = rows.some((r) => r.cells.length > 1);
    const env = aligned ? 'aligned' : 'gathered';
    const tagEach = nums.length > 1;
    if (!tagEach) tail = nums[0] || '';
    const lines = rows.map((r) => {
      const line = aligned ? r.cells.join(' &').trim() : r.cells[0];
      return tagEach && r.num ? `${line} \\tag{${r.num.replace(/^\((.*)\)$/, '$1')}}` : line;
    });
    tex = `\\begin{${env}}\n${lines.join(' \\\\\n')}\n\\end{${env}}`;
  }
  if (ctx.table) tex = tablePipes(tex);
  const s = `$$${tex}$$${tail ? ` ${tail}` : ''}`;
  if (ctx.code) out.text(`${VERBATIM_BREAK}${s.replace(/\n/g, VERBATIM_BREAK)}${VERBATIM_BREAK}`);
  else if (ctx.flat) out.text(` ${s.replace(/\n/g, ' ')} `);
  else out.block(s, 'math');
}

function equationCell(td, ctx) {
  const parts = [];
  for (let c = td.firstChild; c; c = c.nextSibling) {
    if (c.nodeType === ELEMENT && c.localName === 'math') {
      const tex = texOf(c);
      if (tex) parts.push(tex);
    } else if (c.nodeType === ELEMENT || c.nodeType === TEXT) {
      // Words between formulas ("where", "and") or a nested layout table.
      const holder = new Out();
      walk(c, holder, { ...ctx, flat: true, table: false, noEmph: true, eqText: true });
      const t = holder.inline();
      if (t) parts.push(`\\text{${t}}`);
    }
  }
  return parts.join(' ');
}

// --- structure -----------------------------------------------------------------------

function heading(el, out, ctx) {
  if (el.classList.contains('ltx_title_document')) {
    // A note hung on the title (\thanks) goes under it, not into it.
    const title = flat(el, ctx, { noEmph: true, noNotes: true });
    if (title) out.block(`# ${title}`, 'h');
    for (const n of el.querySelectorAll('.ltx_note')) {
      const t = noteText(n, ctx);
      if (t) out.block(`Note on the title: ${t}`, 'p');
    }
    return;
  }
  const text = flat(el, ctx, { noEmph: true });
  if (!text) return;
  const parent = el.parentElement;
  const sectional = parent && parent.localName === 'section' && !el.classList.contains('ltx_runin');
  if (sectional) {
    const level = Math.min(6, Math.max(2, Number(el.localName[1])));
    out.block(`${'#'.repeat(level)} ${text}`, 'h');
    return;
  }
  // "Theorem 1.", "Proof.", "Keywords": the title of a block, set in front of its text.
  out.flush();
  out.runin = `**${/[.:!?)]$/.test(text) ? text : `${text}:`}**`;
}

function abstract(el, out, ctx) {
  out.block('## Abstract', 'h');
  const title = [...el.children].find((c) => c.classList.contains('ltx_title'));
  kids(el, out, { ...ctx, skip: title || ctx.skip });
  out.flush();
}

/** Names on one line; affiliations and e-mail follow each name as LaTeXML recorded them. */
function authors(el, out, ctx) {
  const people = [];
  const notes = [];
  const tidyName = (s) => s.replace(/\s*\n\s*/g, ', ').replace(/\s+/g, ' ').replace(/(?:\s*,)+/g, ',').replace(/^[\s,;]+|[\s,;]+$/g, '');
  for (const creator of el.querySelectorAll('.ltx_creator')) {
    const nameEl = creator.querySelector('.ltx_personname');
    const holder = new Out();
    if (nameEl) kids(nameEl, holder, { ...ctx, noEmph: true, noNotes: true });
    holder.end();
    const name = tidyName(holder.blocks.join('\n'));
    const pieces = name ? [name] : [];
    for (const contact of creator.querySelectorAll('.ltx_contact')) {
      const label = contact.querySelector('.ltx_contact_name');
      const plain = /ltx_role_(?:affiliation|email|address|institute|institutetext|department|organization)/.test(contact.getAttribute('class') || '');
      const t = tidyName(flat(contact, ctx, { noEmph: true, noNotes: true, skip: plain ? label : null }));
      if (t) pieces.push(t);
    }
    if (pieces.length) people.push(pieces.join(', '));
    for (const n of creator.querySelectorAll('.ltx_note')) {
      const t = noteText(n, ctx);
      if (t && !notes.some((x) => x.text === t)) notes.push({ who: name.split(',')[0], text: t });
    }
  }
  if (!people.length) {
    const t = flat(el, ctx, { noEmph: true });
    if (t) out.block(`Authors: ${t}`, 'p');
    return;
  }
  const sep = people.some((p) => /[,;]/.test(p)) ? '; ' : ', ';
  out.block(`Authors: ${people.join(sep)}`, 'p');
  if (notes.length) out.block(`Author notes:\n${notes.map((n) => `- ${n.who ? `${n.who}: ` : ''}${n.text}`).join('\n')}`, 'list');
}

function bibList(el, out, ctx) {
  const lines = [];
  for (const item of el.querySelectorAll('.ltx_bibitem')) {
    const tagEl = item.querySelector('.ltx_tag');
    const label = tagEl ? clean(tagEl.textContent) : '';
    const body = flat(item, ctx, { noEmph: true, skip: tagEl });
    if (!label && !body) continue;
    // "[12]" as it is; "(12)" and "Vaswani et al. (2017)" get the brackets a citation is known by.
    const shown = !label ? '' : /^\[.*\]$/.test(label) ? label : /^\([^()]*\)$/.test(label) ? `[${label.slice(1, -1)}]` : `[${label}]`;
    lines.push(`- ${shown ? `${shown} ` : ''}${body}`);
  }
  if (!lines.length) return;
  if (ctx.flat) out.text(` ${lines.join(' ')} `);
  else out.block(lines.join('\n'), 'list');
}

function list(el, out, ctx) {
  const ordered = el.localName === 'ol';
  const lines = [];
  let term = '';
  let n = 0;
  for (const li of el.children) {
    const tag = li.localName;
    if (tag === 'dt') { term = flat(li, ctx, { noEmph: true }); continue; }
    if (tag !== 'li' && tag !== 'dd') continue;
    n++;
    const tagEl = [...li.children].find((c) => c.classList.contains('ltx_tag'));
    let label = tagEl ? clean(tagEl.textContent) : '';
    if (tag === 'dd') { label = term; term = ''; }
    const body = new Out();
    kids(li, body, { ...ctx, skip: tagEl || ctx.skip });
    body.end();
    let marker = '-';
    let lead = '';
    if (tag === 'dd') lead = label ? `**${label}** ` : '';
    else if (ordered && /^\(?\d+[.)]?$/.test(label)) marker = `${label.replace(/\D/g, '')}.`;
    else if (ordered && !label) marker = `${n}.`;
    else if (label && !/^[^\p{L}\p{N}]{1,3}$/u.test(label)) lead = `${label} `;
    const pad = ' '.repeat(marker.length + 1);
    const blocks = body.blocks.length ? body.blocks : [''];
    const text = blocks.map((b, i) => (i ? b.replace(/^/gm, pad) : b.replace(/\n/g, `\n${pad}`))).join('\n');
    lines.push(`${marker} ${lead}${text}`.trimEnd());
  }
  if (!lines.length) return;
  if (ctx.flat) out.text(` ${lines.map((l) => l.replace(/\s*\n\s*/g, ' ')).join(' ')} `);
  else out.block(lines.join('\n'), 'list');
}

function quote(el, out, ctx) {
  if (ctx.flat) { kids(el, out, ctx); return; }
  const body = new Out();
  kids(el, body, ctx);
  body.end();
  if (body.blocks.length) out.block(body.blocks.map((b) => b.replace(/^/gm, '> ')).join('\n>\n'), 'quote');
}

// --- notes, links, emphasis ----------------------------------------------------------

function noteText(el, ctx) {
  if (el.classList.contains('ltx_role_footnotemark')) return '';
  const content = el.querySelector('.ltx_note_content') || el;
  return flat(content, ctx, { noNotes: true, noEmph: true, skip: null });
}

/** A footnote, said where the paper refers to it. */
function note(el, out, ctx) {
  if (ctx.noNotes) return;
  const t = noteText(el, ctx);
  if (!t) return;
  const kind = /ltx_role_thanks|ltx_note_frontmatter/.test(el.getAttribute('class') || '') ? 'note' : 'footnote';
  out.text(` (${kind}: ${t})`);
}

function link(el, out, ctx) {
  const href = el.getAttribute('href') || '';
  const start = out.buf.length;
  const rev = out.rev;
  kids(el, out, ctx);
  if (!/^https?:\/\//i.test(href) || ctx.code || out.rev !== rev) return;
  const inner = out.buf.slice(start);
  const shown = inner.trim();
  const norm = (s) => s.replace(/\\([$|])/g, '$1').replace(/^[a-z]+:\/\//i, '').replace(/[\s/]+$/, '').replace(/\s+/g, '').toLowerCase();
  if (!shown) { out.text(href); return; }
  // Nothing to add when the address is what the reader sees already: the address
  // itself, or the identifier it ends in ("doi:10.1109/5.726791", "arXiv:1607.06450").
  const id = norm(shown.replace(/^(?:doi|arxiv|url|https?)\s*:\s*/i, ''));
  if (norm(shown).includes(norm(href)) || (id.length >= 8 && /[./]/.test(id) && norm(href).includes(id))) return;
  const target = ctx.table ? href.replace(/\|/g, '%7C') : href;
  out.buf = `${out.buf.slice(0, start)}${inner.replace(shown, () => `[${shown}](${target})`)}`;
}

function script(el, out, ctx, mark) {
  const t = flat(el, ctx, { noEmph: true });
  if (!t) return;
  out.text(/^[\p{L}\p{N}*†‡§¶+\-−]+$/u.test(t) ? `${mark}${t}` : `${mark}{${t}}`);
}

function emphasis(el, out, ctx, mark, key) {
  const start = out.buf.length;
  const rev = out.rev;
  kids(el, out, { ...ctx, [key]: true });
  if (out.rev !== rev) return; // a block ended inside: nothing sensible to wrap
  const inner = out.buf.slice(start);
  const core = inner.trim();
  if (!core || core.includes('\n') || /^\$[^$]*\$$/.test(core)) return;
  if (key !== 'bold' && core.length > 80) return;
  if (core.includes(mark)) return;
  const lead = inner.slice(0, inner.length - inner.trimStart().length);
  const trail = inner.slice(inner.trimEnd().length);
  out.buf = `${out.buf.slice(0, start)}${lead}${mark}${core}${mark}${trail}`;
}

// --- figures, tables, listings -------------------------------------------------------

function captionText(cap, ctx) {
  const tagEl = cap.querySelector('.ltx_tag');
  const tag = tagEl ? clean(tagEl.textContent).replace(/\s*[:.]$/, '') : '';
  const rest = flat(cap, ctx, { noEmph: true, skip: tagEl });
  if (!tag) return rest;
  if (!rest) return tag;
  return `${tag}${/[)\]]$/.test(tag) ? ' ' : ': '}${rest}`;
}

function figure(el, out, ctx) {
  const caps = [...el.children].filter((c) => c.localName === 'figcaption' || c.classList.contains('ltx_caption'));
  const caption = caps.map((c) => captionText(c, ctx)).filter(Boolean).join(' ');
  const body = new Out();
  for (let c = el.firstChild; c; c = c.nextSibling) if (!caps.includes(c)) walk(c, body, { ...ctx, figure: true });
  body.end();

  if (ctx.flat) {
    out.text(` ${[caption, ...body.blocks].join(' ').replace(/\s*\n\s*/g, ' ')} `);
    return;
  }
  const cls = el.getAttribute('class') || '';
  const isTable = /(?:^|\s)ltx_table(?:\s|$)/.test(cls) || /^Table\b/i.test(caption);
  const isCode = /ltx_float_(?:algorithm|lstlisting|listing)|ltx_algorithm|ltx_lstlisting/.test(cls) || /^(?:Algorithm|Listing|Procedure)\b/i.test(caption);
  const emitBody = () => body.blocks.forEach((b, i) => {
    if (body.kinds[i] === 'labels') out.block(`[Labels in the figure: ${b}]`, 'p');
    else out.block(b, body.kinds[i]);
  });

  if (!caption) { emitBody(); return; }
  if (isTable || isCode) {
    // The caption is the title of what follows. With nothing to follow, the table was an image.
    out.block(body.blocks.length ? caption : `[${caption}]`, 'caption');
    emitBody();
    return;
  }
  const plain = body.kinds.every((k) => k === 'p' || k === 'labels');
  const words = body.blocks.join(' / ').replace(/\s*\n\s*/g, ' / ');
  if (body.blocks.length && plain && words.length <= 400) {
    const what = body.kinds.every((k) => k === 'labels') ? 'labels' : 'text';
    out.block(`[${caption}] (${what} in the figure: ${words})`, 'caption');
    return;
  }
  out.block(`[${caption}]`, 'caption');
  emitBody();
}

function tableRows(el) {
  const rows = [];
  const isRow = (c) => c.localName === 'tr' || c.classList.contains('ltx_tr');
  for (const c of el.children) {
    if (isRow(c)) rows.push(c);
    else for (const r of c.children) if (isRow(r)) rows.push(r);
  }
  return rows;
}

function tabular(el, out, ctx) {
  const rows = tableRows(el);
  const plain = rows.map(() => []); // a spanning cell's text sits in its top-left corner
  const grid = rows.map(() => []);  // ... and a short label is said again in each row it spans
  const above = rows.map(() => []); // ... or repeated across the columns it spans
  const ruled = [];                 // rows with a rule drawn above them
  const span = (cell, name) => Math.min(Math.max(parseInt(cell.getAttribute(name), 10) || 1, 1), 500);
  let headRows = 1;
  let grouped = false;
  rows.forEach((row, r) => {
    let c = 0;
    let cells = 0;
    let rules = 0;
    for (const cell of row.children) {
      const tag = cell.localName;
      if (tag !== 'td' && tag !== 'th' && !cell.classList.contains('ltx_td')) continue;
      while (plain[r][c] !== undefined) c++;
      const text = flat(cell, ctx, { table: !ctx.eqText });
      const rs = Math.min(span(cell, 'rowspan'), rows.length - r);
      const cs = span(cell, 'colspan');
      const label = text.length <= 40 ? text : '';
      for (let i = 0; i < rs; i++) {
        for (let j = 0; j < cs; j++) {
          plain[r + i][c + j] = i || j ? '' : text;
          grid[r + i][c + j] = j ? '' : i ? label : text;
          above[r + i][c + j] = i ? '' : text;
        }
      }
      if (r === 0 && text) {
        if (rs > 1) headRows = Math.max(headRows, rs);
        if (cs > 1) grouped = true;
      }
      cells++;
      if (/ltx_border_tt?(?:\s|$)/.test(cell.getAttribute('class') || '')) rules++;
      c += cs;
    }
    ruled.push(cells > 0 && rules * 2 > cells);
  });
  const width = Math.max(0, ...plain.map((g) => g.length));
  const lines = plain.map((g) => g.filter(Boolean).join(' ')).filter(Boolean);
  if (!lines.length) return;
  if (ctx.flat) {
    // A table inside a cell or a caption: usually just a cell with line breaks.
    out.text(` ${lines.join(' ')} `);
    return;
  }

  // Markdown has one header row; papers often use two or three (a group title above
  // the column names, units below them). They are the rows a cell of the first row
  // spans, the row under a group title, and rows before the first rule that only add
  // to the columns (their first cell is empty).
  if (grouped) headRows = Math.max(headRows, 2);
  const firstRule = ruled.indexOf(true, 1);
  while (headRows < firstRule && headRows < 4 && !plain[headRows][0]) headRows++;
  headRows = Math.max(1, Math.min(headRows, 4, rows.length - 1));
  let table;
  if (headRows > 1) {
    const head = [];
    for (let c = 0; c < width; c++) {
      const parts = [];
      for (let r = 0; r < headRows; r++) {
        const t = above[r][c];
        if (t && parts[parts.length - 1] !== t) parts.push(t);
      }
      head.push(joinBold(parts.join(' ')));
    }
    table = [head, ...grid.slice(headRows)];
  } else {
    table = grid;
  }
  const cols = [];
  for (let c = 0; c < width; c++) if (table.some((g) => g[c])) cols.push(c);
  const data = table.map((g) => cols.map((c) => g[c] || '')).filter((g, i) => (i === 0 && headRows > 1) || g.some(Boolean));
  if (cols.length < 2) {
    out.block(lines.join('\n'), 'p');
    return;
  }
  const line = (g) => `| ${g.join(' | ')} |`;
  out.block([line(data[0]), line(cols.map(() => '---')), ...data.slice(1).map(line)].join('\n'), 'table');
}

function codeBlock(lines, out, ctx) {
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  while (lines.length && !lines[0].trim()) lines.shift();
  if (!lines.length) return;
  if (ctx.flat) { out.text(` ${lines.map((l) => l.trim()).join(' ')} `); return; }
  const text = lines.map((l) => l.replace(/\s+$/, '')).join('\n');
  const fence = text.includes('```') ? '~~~~' : '```';
  out.block(`${fence}\n${text}\n${fence}`, 'code');
}

/** Program code or pseudocode: one element per line. */
function listing(el, out, ctx) {
  const lineEls = [...el.querySelectorAll('.ltx_listingline')];
  if (!lineEls.length) {
    out.flush();
    kids(el, out, ctx);
    out.flush();
    return;
  }
  const lines = lineEls.map((ln) => {
    const holder = new Out();
    kids(ln, holder, { ...ctx, flat: true, code: true, table: false, noEmph: true });
    return holder.inline().split(VERBATIM_SPACE).join(' ');
  });
  // A displayed formula inside a step goes on lines of its own, indented under the step.
  const split = [];
  for (const l of lines) {
    l.split(VERBATIM_BREAK).forEach((part, i) => {
      if (!i) split.push(part.replace(/\s+$/, ''));
      else if (part.trim()) split.push(`    ${part.trim()}`);
    });
  }
  codeBlock(split, out, ctx);
}

/**
 * A drawing (TikZ and friends). Its text is all that can be said of it: boxed prose is
 * kept as prose, the labels of a diagram are listed, axis ticks are dropped.
 */
function picture(el, out, ctx) {
  const pieces = [];
  for (const fo of el.querySelectorAll('foreignObject')) {
    if (fo.parentElement && fo.parentElement.closest('foreignObject')) continue;
    const holder = new Out();
    kids(fo, holder, ctx);
    holder.end();
    if (holder.blocks.length) pieces.push(holder);
  }
  for (const t of el.querySelectorAll('text')) {
    const s = clean(t.textContent);
    if (s) { const holder = new Out(); holder.push(s, 'p'); pieces.push(holder); }
  }
  if (!pieces.length) return;
  const prose = pieces.some((p) => p.blocks.some((b) => b.length >= 80));
  if (prose && !ctx.flat) {
    for (const p of pieces) p.blocks.forEach((b, i) => out.block(b, p.kinds[i]));
    return;
  }
  const labels = [];
  for (const p of pieces) {
    const s = p.blocks.join(' ').replace(/\s*\n\s*/g, ' ');
    if (/[\p{L}]/u.test(s.replace(/\\[a-zA-Z]+/g, '')) && !labels.includes(s)) labels.push(s);
  }
  if (!labels.length) return;
  let s = labels.join('; ');
  if (s.length > 500) s = `${s.slice(0, 500).replace(/\s+\S*$/, '')} …`;
  if (ctx.flat) out.text(` [diagram: ${s}] `);
  else if (ctx.figure) out.block(s, 'labels');
  else out.block(`[Diagram with the labels: ${s}]`, 'p');
}

// =====================================================================================
// PDF -> text
// =====================================================================================

/**
 * The text of a PDF, page by page: "--- Page N ---" and then the page's paragraphs.
 * Returns {text, pages, truncated}; `pages` is the number of pages in the file. The
 * limits can be lowered (tests): text stops at the last page that fits.
 */
export async function pdfBytesToText(bytes, { signal, maxChars = MAX_CHARS, maxPages = MAX_PAGES } = {}) {
  const { pdfjsLib, docParams } = await import('./pdf.js');
  const task = pdfjsLib.getDocument(docParams(bytes));
  const doc = await task.promise;
  try {
    const total = doc.numPages;
    const limit = Math.min(total, maxPages);
    const pages = [];
    for (let n = 1; n <= limit; n++) {
      throwIfAborted(signal);
      const page = await doc.getPage(n);
      const content = await page.getTextContent();
      pages.push(pageLines(content));
      page.cleanup();
    }
    const words = wordCounts(pages);
    const parts = [];
    let chars = 0;
    let cut = false; // a single page longer than everything allowed
    for (let i = 0; i < pages.length; i++) {
      const body = pageText(pages[i], words) || '[No text on this page.]';
      let chunk = `--- Page ${i + 1} ---\n${body}`;
      if (chars + chunk.length > maxChars) {
        if (parts.length) break;
        chunk = chunk.slice(0, maxChars).replace(/\n[^\n]*$/, '');
        cut = true;
      }
      parts.push(chunk);
      chars += chunk.length + 2;
    }
    const left = total - parts.length;
    let text = parts.join('\n\n');
    if (left === 1) text += `\n\n[Page ${total} was omitted here: the paper is too long to include in full.]`;
    else if (left) text += `\n\n[Pages ${parts.length + 1}–${total} were omitted here: the paper is too long to include in full.]`;
    else if (cut) text += `\n\n${OMITTED_NOTE}`;
    return { text, pages: total, truncated: cut || left > 0 };
  } finally {
    await task.destroy().catch(() => {});
  }
}

/** The most frequent key of a Map of counts. */
function topKey(counts) {
  let best;
  let max = -1;
  for (const [k, v] of counts) if (v > max) { max = v; best = k; }
  return best;
}

/**
 * The lines of a page in content order: {text, x0, x1, y, size, font, cells, upright}.
 * pdf.js marks where a line ends; position, font and size come from the pieces that
 * make up the line, and `cells` says it has the wide gaps of a table row.
 */
function pageLines(content) {
  const lines = [];
  let cur = null;
  const close = () => {
    const line = cur;
    cur = null;
    if (!line) return;
    const text = line.parts.join('').replace(/\s+/g, ' ').trim();
    if (!text || !line.runs.length) {
      if (text) lines.push({ text, x0: 0, x1: 0, y: 0, size: 0, font: '', cells: false, upright: false });
      return;
    }
    const sizes = new Map();
    const fonts = new Map();
    for (const r of line.runs) {
      sizes.set(r.size, (sizes.get(r.size) || 0) + r.n);
      fonts.set(r.font, (fonts.get(r.font) || 0) + r.n);
    }
    const size = topKey(sizes);
    // The baseline is that of the line's main font: sub- and superscripts sit off it.
    const ys = new Map();
    for (const r of line.runs) if (r.size === size) ys.set(r.y, (ys.get(r.y) || 0) + r.n);
    const y = topKey(ys);
    let x0 = Infinity;
    let x1 = -Infinity;
    let gap = 0; // the widest hole in the line: wide ones separate the cells of a table row
    line.runs.forEach((r, i) => {
      x0 = Math.min(x0, r.x);
      x1 = Math.max(x1, r.x + r.w);
      const p = line.runs[i - 1];
      if (p && Math.abs(p.y - r.y) < 1) gap = Math.max(gap, r.x - (p.x + p.w));
    });
    lines.push({ text, x0, x1, y, size, font: topKey(fonts), cells: gap > size * 1.5, upright: line.upright });
  };
  for (const it of content.items) {
    if (typeof it.str !== 'string') continue;
    const t = it.transform;
    if (it.str) {
      const upright = !!t && Math.abs(t[1]) < 0.01 && Math.abs(t[2]) < 0.01 && t[0] > 0;
      if (cur && it.str.trim() && cur.runs.length && t) {
        // Not every break is marked: text that turns, or lands far above or below
        // (further than any fraction or index reaches), starts a line of its own.
        const last = cur.runs[cur.runs.length - 1];
        const em = Math.max(last.size, it.height || 0, 4);
        const far = Math.abs(last.y - t[5]) > em * 2.5;
        if (cur.upright !== upright || (upright && far)) close();
        // Text that starts again to the left of where the line had got to is a new
        // piece (a label printed over a heading), not the next letters of a word.
        else if (upright && t[4] < last.x + last.w - em && !/\s$/.test(cur.parts[cur.parts.length - 1]) && !/^\s/.test(it.str)) cur.parts.push(' ');
      }
      if (!cur) cur = { parts: [], runs: [], upright };
      cur.parts.push(it.str);
      if (it.str.trim() && t) {
        if (!cur.runs.length) cur.upright = upright;
        cur.runs.push({
          x: t[4],
          y: Math.round(t[5] * 2) / 2,
          w: it.width || 0,
          size: Math.round((it.height || Math.hypot(t[2], t[3])) * 2) / 2,
          font: it.fontName || '',
          n: it.str.trim().length,
        });
      }
    }
    if (it.hasEOL) close();
  }
  close();
  return lines;
}

const WORD = /\p{L}[\p{L}\p{N}]*(?:-[\p{L}\p{N}]+)*/gu;

/** How often each word occurs within lines: tells "self-attention" from "trans-formation". */
function wordCounts(pages) {
  const counts = new Map();
  for (const lines of pages) {
    let cut = false; // the line before ended in a hyphen: this one starts with half a word
    for (const line of lines) {
      const found = line.text.match(WORD) || [];
      const from = cut ? 1 : 0;
      cut = /\p{L}-$/u.test(line.text);
      const to = found.length - (cut ? 1 : 0);
      for (let i = from; i < to; i++) {
        const k = found[i].toLowerCase();
        counts.set(k, (counts.get(k) || 0) + 1);
      }
    }
  }
  return counts;
}

// Endings a word is broken before: what follows the hyphen is then no word of its own.
const SUFFIX = /^(?:i[sz]ations?|ations?|tions?|sions?|ments?|ness|abl[ey]|ibl[ey]|[ai]bility|ically|ally|ually|i[sz]ed|i[sz]es|i[sz]ing|ities|[ae]nces?|ively|ously|fully|less|wards?|ularl?y?|ical|ists?)$/;

// A web address broken after a slash or a dot carries on without a space.
const URL_CUT = /(?:https?:\/\/|www\.)\S*[/._\-=&?#]$/i;
const URL_REST = /^[a-z0-9][^\s]*[/._\-=&?#\d]/;

/** Appends a line to the text before it, undoing a hyphen that only broke the line. */
function joinLines(prev, next, words) {
  if (URL_CUT.test(prev) && URL_REST.test(next)) return prev + next;
  if (/\d[–-]$/.test(prev) && /^\d/.test(next)) return prev + next; // "pages 1914–" + "1925"
  const head = prev.match(/([\p{L}\p{N}-]*\p{L})-$/u);
  if (!head) return `${prev} ${next}`;
  const tail = next.match(/^[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*/u);
  if (!tail) return `${prev} ${next}`;
  const glued = (head[1] + tail[0]).toLowerCase();
  const dashed = `${head[1]}-${tail[0]}`.toLowerCase();
  const nGlued = words.get(glued) || 0;
  const nDashed = words.get(dashed) || 0;
  let keep;
  if (nDashed !== nGlued) {
    // Written with a hyphen elsewhere in the paper, or as one word: go with the paper.
    keep = nDashed > nGlued;
  } else if (/^[\p{Lu}\p{N}]/u.test(tail[0])) {
    keep = true; // "GPT-" + "3", "pre-" + "BERT"
  } else if (head[1].includes('-')) {
    keep = true; // "state-of-" + "the-art"
  } else {
    // Seen neither way. A word the paper uses on its own, followed by what could be
    // another ("sequence-aligned"), is a compound; a syllable ("outper-") or an ending
    // ("-ization") means the hyphen only broke the line.
    const first = tail[0].split('-')[0];
    keep = head[1].length >= 4 && (words.get(head[1].toLowerCase()) || 0) >= 2 && first.length >= 4 && !SUFFIX.test(first.toLowerCase());
  }
  return keep ? prev + next : prev.slice(0, -1) + next;
}

const ENDS_SENTENCE = /[.!?:]["'”’)\]]?$/;

/** The right margins on a page: where many long lines end. One per column. */
function rightMargins(lines) {
  const ends = lines.filter((l) => l.upright && l.text.length >= 40).map((l) => l.x1).sort((a, b) => a - b);
  const need = Math.max(4, Math.round(ends.length * 0.08));
  const margins = [];
  for (let i = 0; i < ends.length;) {
    let j = i;
    while (j + 1 < ends.length && ends[j + 1] - ends[i] <= 3) j++;
    if (j - i + 1 >= need) margins.push(ends[(i + j) >> 1]);
    i = j + 1;
  }
  return margins;
}

/** One page as text: lines joined into paragraphs, paragraphs separated by a blank line. */
function pageText(lines, words) {
  if (!lines.length) return '';
  const sizes = new Map();
  for (const l of lines) if (l.upright) sizes.set(l.size, (sizes.get(l.size) || 0) + l.text.length);
  const bodySize = topKey(sizes) || 10;
  // Line spacing of the body text.
  const steps = new Map();
  for (let i = 1; i < lines.length; i++) {
    const a = lines[i - 1];
    const b = lines[i];
    if (!a.upright || !b.upright || a.size !== bodySize || b.size !== bodySize) continue;
    const dy = a.y - b.y;
    if (dy > bodySize * 0.6 && dy < bodySize * 3) steps.set(Math.round(dy * 2) / 2, (steps.get(Math.round(dy * 2) / 2) || 0) + 1);
  }
  const lead = topKey(steps) || bodySize * 1.2;
  const margins = rightMargins(lines);
  const isFull = (x1) => margins.some((m) => Math.abs(x1 - m) <= 4);

  const JOIN = 0;    // the paragraph goes on
  const SAME = 1;    // still the same printed line
  const NEWLINE = 2;
  const PARA = 3;
  const between = (a, b) => {
    // Turned text is the labels of a figure, a word or two each: keep them together.
    if (!a.upright || !b.upright) return a.upright === b.upright ? SAME : PARA;
    const sameSize = Math.abs(a.size - b.size) <= 0.6;
    const size = Math.max(a.size, b.size) || bodySize;
    const dy = a.y - b.y;
    // Less than a line apart: one printed line, cut up by a subscript, a fraction or
    // the cells of a table row.
    if (Math.abs(dy) < size * 0.85 && b.x0 > a.x0 - size) return SAME;
    const broken = (/\p{L}-$/u.test(a.text) && /^[\p{L}\p{N}]/u.test(b.text)) || (URL_CUT.test(a.text) && URL_REST.test(b.text));
    if (dy < 0 || dy > size * 4) {
      // Somewhere else on the page: the next column, a float, a footnote. A sentence
      // that was cut off carries on there.
      if (sameSize && (broken || (a.full && !ENDS_SENTENCE.test(a.text) && /^\p{Ll}/u.test(b.text)))) return JOIN;
      return PARA;
    }
    if (!sameSize) return PARA;
    if (broken) return JOIN;
    const pitch = lead * (size / bodySize);
    // Another typeface at the same size: a heading above its text, a caption, a formula,
    // or just a line that is mostly a journal's name in italics.
    if (a.font !== b.font) {
      if (dy > pitch * 1.15 || !a.full) return PARA;
      return ENDS_SENTENCE.test(a.text) || a.cells || b.cells ? NEWLINE : JOIN;
    }
    if (dy > pitch * 1.4) {
      // A formula makes its line taller, which looks like the gap between paragraphs.
      // But a full line that stops in mid-sentence does not end a paragraph.
      if (dy < pitch * 2.2 && a.full && !a.cells && !ENDS_SENTENCE.test(a.text) && /^[\p{Ll}\p{N}(\[.,;]/u.test(b.text)) return JOIN;
      return PARA;
    }
    // The rows of a table keep their lines, however evenly they end.
    if (a.cells || b.cells) return NEWLINE;
    const shift = b.x0 - a.x0;
    const step = size * 0.6;
    if (Math.abs(shift) > step && Math.abs((a.x0 + a.x1) - (b.x0 + b.x1)) < 5) return NEWLINE; // centered lines
    if (shift > step) {
      if (!a.full) return PARA;
      if (a.start) return JOIN;                       // hanging indent: an entry of a list
      return ENDS_SENTENCE.test(a.text) ? PARA : JOIN; // first-line indent
    }
    if (shift < -step) {
      if (a.start) return a.full ? JOIN : NEWLINE;     // second line of an indented paragraph
      return ENDS_SENTENCE.test(a.text) || !a.full ? PARA : JOIN;
    }
    if (a.full) return JOIN;
    // A short line that ends a sentence, in justified text, ends a paragraph.
    return margins.length && ENDS_SENTENCE.test(a.text) && /^[\p{Lu}\p{N}[(•"“‘]/u.test(b.text) ? PARA : NEWLINE;
  };

  const paras = [];
  let cur = '';
  let a = null; // the printed line before, its pieces put together
  for (const line of lines) {
    const b = { ...line, full: line.upright && isFull(line.x1) };
    const how = a ? between(a, b) : PARA;
    if (how === SAME) {
      cur += ` ${b.text}`;
      const x1 = Math.max(a.x1, b.x1);
      a = {
        ...a,
        text: `${a.text} ${b.text}`,
        x0: Math.min(a.x0, b.x0),
        x1,
        y: a.size >= b.size ? a.y : b.y,
        size: Math.max(a.size, b.size),
        font: a.text.length >= b.text.length ? a.font : b.font,
        cells: a.cells || b.cells || b.x0 - a.x1 > Math.max(a.size, b.size) * 1.5,
        full: isFull(x1),
      };
      continue;
    }
    b.start = how === PARA;
    if (how === PARA) {
      if (cur) paras.push(cur);
      cur = b.text;
    } else if (how === NEWLINE) {
      cur += `\n${b.text}`;
    } else {
      // Join onto the last line only: what came before it is already settled.
      const at = cur.lastIndexOf('\n') + 1;
      cur = cur.slice(0, at) + joinLines(cur.slice(at), b.text, words);
    }
    a = b;
  }
  if (cur) paras.push(cur);
  return paras.join('\n\n');
}
