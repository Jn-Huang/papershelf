// The reading view: arXiv's own HTML version of a paper (made by LaTeXML), fetched and
// turned into a clean <article> that is safe to put in the reader page.
//
// The page that shows the article holds a Google Drive token, so the fetched HTML is
// treated as hostile throughout:
//   1. it is parsed by DOMParser into a document that never runs scripts or loads anything;
//   2. only the paper itself (article.ltx_document) is taken, and everything that is not
//      plain content is thrown away before sanitizing;
//   3. DOMPurify removes every element and attribute that is not on its allowlists;
//   4. a second pass of our own keeps only the attributes we know, rebuilds every inline
//      style from an allowlist, and checks every URL: links must be http(s) or in-page,
//      images must come from the site the paper came from.
// The cleaned nodes are moved into the page as they are. They are never serialized and
// parsed again, so there is no second parse for a browser to read differently.
//
// Do not put the article back through innerHTML / outerHTML: append the node.

import DOMPurify from '../third_party/dompurify/purify.es.mjs';

const DEFAULT_BASE = 'https://arxiv.org/html';
const BASE_KEY = 'ps-arxiv-html-base';
const TIMEOUT_MS = 25000;
const PREFETCH_PARALLEL = 4;
const ID_PREFIX = 'ax-';

const SVG_NS = 'http://www.w3.org/2000/svg';
const MATH_NS = 'http://www.w3.org/1998/Math/MathML';
const HTML_NS = 'http://www.w3.org/1999/xhtml';

// A hostile page can name its elements after DOM properties (<img name="querySelector">,
// <input name="remove"> in a form), which hides the real ones on the document and on
// forms. Until the page is sanitized, the document and anything that may be a form are
// therefore only touched through the prototypes.
const getter = (Class, name) => Object.getOwnPropertyDescriptor(Class.prototype, name).get;
const parentOf = getter(Node, 'parentNode');
const find = (doc, selector) => Document.prototype.querySelector.call(doc, selector);
const create = (doc, tag) => Document.prototype.createElement.call(doc, tag);
const detach = (node) => { const parent = parentOf.call(node); if (parent) Node.prototype.removeChild.call(parent, node); };

/** There is no reading view to show. `reason` is 'none' (arXiv has no HTML for this
 *  paper, or the page holds no article) or 'offline' (network failure, timeout, 5xx). */
export class NoReadingViewError extends Error {
  constructor(reason = 'none', message) {
    const why = reason === 'offline' ? 'offline' : 'none';
    super(message || (why === 'offline'
      ? 'The reading view could not be loaded. Check the connection and try again.'
      : 'arXiv has no reading view for this paper.'));
    this.name = 'NoReadingViewError';
    this.reason = why;
  }
}

/** Address of the HTML version of a paper. 'arXiv:1706.03762v7' → …/html/1706.03762v7 */
export function htmlUrl(arxivId) {
  let base = DEFAULT_BASE;
  try {
    const custom = globalThis.localStorage?.getItem(BASE_KEY);
    if (custom) base = custom;
  } catch { /* storage can be unavailable; the default is right then */ }
  const id = String(arxivId ?? '').trim().replace(/^arxiv:\s*/i, '')
    .split('/').map((part) => encodeURIComponent(part)).join('/');
  return `${base.replace(/\/+$/, '')}/${id}`;
}

/** Fetches and cleans the paper. → { article, url, sections }
 *  A copy kept on this device is shown at once (and brought up to date behind the
 *  scenes), so a paper that has been opened before also opens without a connection. */
export async function loadArticle(arxivId, { signal } = {}) {
  if (signal?.aborted) throw abortError(signal);
  const requestUrl = htmlUrl(arxivId);
  const kept = await readKept(requestUrl);
  if (signal?.aborted) throw abortError(signal);
  if (kept) {
    let parsed = null;
    try { parsed = parseArticle(kept.text, kept.url); } catch { /* handled just below */ }
    if (parsed) {
      refreshKept(requestUrl);
      return { article: parsed.article, url: kept.url, sections: parsed.sections };
    }
    await forget(requestUrl); // a copy that no longer gives an article is no use: ask again
  }
  const page = await fetchPage(requestUrl, signal);
  const { article, sections } = parseArticle(page.text, page.url);
  keep(requestUrl, page.text, page.url); // only reached with a real article; not waited for
  return { article, url: page.url, sections };
}

/** Makes sure the paper is on this device: fetches the page from the network, keeps it,
 *  and fetches every image in it so the service worker can keep those.
 *  → { images, total, failed, stored }: `images` were fetched successfully, `stored`
 *  says whether the page's text could be kept. One failed image never rejects. */
export async function prefetchArticle(arxivId, { signal } = {}) {
  const requestUrl = htmlUrl(arxivId);
  const page = await fetchPage(requestUrl, signal);
  // The same cleaning as loadArticle, so exactly the addresses the reader will ask for.
  const { root } = cleanArticle(page.text, page.url);
  const stored = await keep(requestUrl, page.text, page.url);
  const urls = new Set();
  for (const img of root.querySelectorAll('img[src]')) urls.add(img.getAttribute('src'));
  for (const img of root.querySelectorAll('image[href]')) urls.add(img.getAttribute('href'));
  const queue = [...urls];
  let images = 0;
  let failed = 0;
  const worker = async () => {
    while (queue.length) {
      if (signal?.aborted) throw abortError(signal);
      const src = queue.shift();
      try {
        // What <img crossorigin="anonymous" referrerpolicy="no-referrer"> asks for.
        const res = await fetch(src, { mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer', signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        await res.arrayBuffer(); // to the end, so a copy being kept is complete
        images++;
      } catch {
        if (signal?.aborted) throw abortError(signal);
        failed++;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PREFETCH_PARALLEL, queue.length) }, worker));
  return { images, total: urls.size, failed, stored };
}

/** The pure step: the page's HTML text and its address → { article, sections }.
 *  `article` is a detached <article class="ps-article"> of the current document. */
export function parseArticle(htmlText, pageUrl) {
  const { root, sections, lang } = cleanArticle(htmlText, pageUrl);
  const article = document.createElement('article');
  article.className = 'ps-article';
  if (lang) article.lang = lang;
  // Focusable by a tap, but not a tab stop: a tap on plain text then takes the focus
  // away from an open footnote, which closes it. (iOS moves focus only to focusable things.)
  article.tabIndex = -1;
  // Moving the nodes here is what brings them into the live page. Images are already
  // marked lazy by now, so nothing is requested until the article is shown.
  while (root.firstChild) article.appendChild(root.firstChild);
  return { article, sections };
}

// ---------------------------------------------------------------------------------
// Fetching
// ---------------------------------------------------------------------------------

function abortError(signal) {
  const reason = signal?.reason;
  return reason instanceof Error ? reason : new DOMException('The operation was aborted.', 'AbortError');
}

/** The page from the network. `url` is the request address (see htmlUrl). → { text, url: final address } */
async function fetchPage(url, signal) {
  if (signal?.aborted) throw abortError(signal);
  // The caller's signal and our own time limit, as one signal.
  const control = new AbortController();
  let timedOut = false;
  const onAbort = () => control.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => { timedOut = true; control.abort(); }, TIMEOUT_MS);
  try {
    let res;
    try {
      res = await fetch(url, {
        mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'follow', signal: control.signal,
      });
    } catch {
      if (signal?.aborted) throw abortError(signal);
      if (timedOut) throw new NoReadingViewError('offline');
      // A fetch across origins fails the same way for "no network" and for "the answer
      // may not be read". arXiv's 404 for a paper without an HTML version is of the second
      // kind (only its 200 allows reading), so find out which of the two this was.
      const there = await reachable(url, control.signal);
      if (signal?.aborted) throw abortError(signal);
      throw new NoReadingViewError(there ? 'none' : 'offline');
    }
    if (!res.ok) {
      const temporary = res.status >= 500 || res.status === 408 || res.status === 429;
      throw new NoReadingViewError(temporary ? 'offline' : 'none');
    }
    const type = res.headers.get('content-type') || '';
    if (type && !/html|xml/i.test(type)) throw new NoReadingViewError('none');
    let text;
    try {
      text = await res.text();
    } catch {
      if (signal?.aborted) throw abortError(signal);
      throw new NoReadingViewError('offline'); // the connection broke while reading
    }
    return { text, url: res.url || url };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/** Does the site answer at all? Asked without the right to read the answer ("no-cors"):
 *  any answer, whatever its status, resolves; only a real network failure rejects. */
async function reachable(url, signal) {
  if (globalThis.navigator?.onLine === false) return false;
  try {
    await fetch(url, { mode: 'no-cors', credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store', signal });
    return true;
  } catch { return false; }
}

// ---------------------------------------------------------------------------------
// The copy kept for offline reading
// ---------------------------------------------------------------------------------
//
// The page's text is kept in Cache Storage under its request address (htmlUrl), in the
// cache where the service worker keeps the figures. Only pages that gave an article are
// ever kept. Where Cache Storage is missing or refuses (an insecure address, some private
// windows) all of this quietly does nothing and every load goes to the network.

const KEPT_CACHE = 'papershelf-reading-v1';
const KEPT_URL_HEADER = 'x-papershelf-url'; // the address the page finally came from

const writing = new Map();    // request address → a copy being written
const refreshing = new Map(); // request address → a refresh under way

async function keptCache() {
  try {
    return typeof caches === 'undefined' ? null : await caches.open(KEPT_CACHE);
  } catch { return null; }
}

/** → { text, url } of the kept copy, or null. */
async function readKept(requestUrl) {
  try {
    await writing.get(requestUrl);
    const cache = await keptCache();
    const res = await cache?.match(requestUrl);
    if (!res) return null;
    const text = await res.text();
    return text ? { text, url: res.headers.get(KEPT_URL_HEADER) || requestUrl } : null;
  } catch { return null; }
}

/** Keeps the page. Never rejects; → whether it was stored. */
function keep(requestUrl, text, finalUrl) {
  const job = (async () => {
    try {
      const cache = await keptCache();
      if (!cache) return false;
      await cache.put(requestUrl, new Response(text, {
        headers: { 'content-type': 'text/html; charset=utf-8', [KEPT_URL_HEADER]: finalUrl },
      }));
      return true;
    } catch { return false; }
  })();
  writing.set(requestUrl, job);
  job.then(() => { if (writing.get(requestUrl) === job) writing.delete(requestUrl); });
  return job;
}

async function forget(requestUrl) {
  try { await (await keptCache())?.delete(requestUrl); } catch { /* nothing to do */ }
}

/** Brings a kept copy up to date without making anyone wait. It has its own time limit
 *  and is not tied to the caller's signal; whatever goes wrong, the copy we have stays. */
function refreshKept(requestUrl) {
  if (refreshing.has(requestUrl)) return;
  const job = (async () => {
    try {
      const page = await fetchPage(requestUrl);
      if (hasArticle(page.text)) await keep(requestUrl, page.text, page.url);
    } catch { /* offline, gone, not an article: keep what we have */ }
    refreshing.delete(requestUrl);
  })();
  refreshing.set(requestUrl, job);
}

/** A quick look, without cleaning: is there a paper in this page? */
function hasArticle(text) {
  try {
    const picked = pickArticle(new DOMParser().parseFromString(String(text ?? ''), 'text/html'));
    return !!picked && (!!picked.querySelector('section, figure, math, img, table') || picked.textContent.trim().length >= 600);
  } catch { return false; }
}

// ---------------------------------------------------------------------------------
// Cleaning
// ---------------------------------------------------------------------------------

// Removed with everything inside them, before sanitizing. DOMPurify would drop most of
// these too, but it keeps the text inside some of them (a form's labels, say).
const DROP = [
  'script', 'style', 'link', 'meta', 'base', 'title', 'template', 'noscript', 'noembed', 'noframes',
  'iframe', 'frame', 'frameset', 'embed', 'applet', 'portal',
  'form', 'input', 'button', 'select', 'textarea', 'datalist', 'option', 'optgroup', 'fieldset', 'dialog',
  'audio', 'video', 'canvas', 'source', 'track', 'map', 'area', 'header', 'footer',
  'annotation', 'annotation-xml',
  // LaTeXML's and arXiv's page furniture, should the article ever be found around it.
  '.ltx_page_navbar', '.ltx_page_header', '.ltx_page_footer', '.ltx_page_logo', '.infobox',
  // Download links for listings (data: URLs), and labels LaTeXML adds that the paper does not have.
  '.ltx_listing_data', '.ltx_note_type', '.ltx_note_name', '.ltx_tag_note', '.ltx_contact_name',
].join(',');

// Must never be in the result. Checked once more at the very end.
const NEVER = 'script,style,link,meta,base,iframe,frame,frameset,object,embed,applet,form,input,button,select,textarea,'
  + 'dialog,audio,video,canvas,template,noscript,portal,animate,animatecolor,animatemotion,animatetransform,set,use';

const PURIFY = {
  USE_PROFILES: { html: true, svg: true, mathMl: true },
  // TikZ and pgfplots pictures carry their labels as HTML inside <foreignObject>.
  // DOMPurify leaves it out because of what a second HTML parse can do to it; this
  // module never parses its output again (see the top of the file).
  ADD_TAGS: ['foreignobject'],
  HTML_INTEGRATION_POINTS: { foreignobject: true },
  ADD_ATTR: ['alttext'],
  FORBID_TAGS: [
    'style', 'form', 'input', 'button', 'select', 'textarea', 'option', 'optgroup', 'datalist', 'fieldset', 'label', 'legend',
    'output', 'meter', 'progress', 'dialog', 'audio', 'video', 'source', 'track', 'picture', 'canvas', 'map', 'area',
    'nav', 'header', 'footer', 'aside', 'menu', 'menuitem', 'details', 'summary', 'template', 'slot', 'shadow', 'element',
    'content', 'decorator', 'marquee', 'mark', 'search', 'font',
    'animate', 'animatecolor', 'animatemotion', 'animatetransform', 'set', 'mpath', 'discard', 'use', 'switch',
    'filter', 'altglyph', 'altglyphdef', 'altglyphitem', 'glyph', 'glyphref', 'tref', 'view', 'mglyph',
  ],
  FORBID_ATTR: ['srcset', 'name', 'action', 'formaction', 'background', 'poster', 'ping', 'usemap', 'is'],
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
  RETURN_DOM_FRAGMENT: true,
};

// Attributes kept on HTML elements. Everything else goes.
const HTML_ATTRS = new Set([
  'id', 'class', 'style', 'href', 'src', 'alt', 'title', 'width', 'height', 'colspan', 'rowspan', 'span',
  'lang', 'dir', 'start', 'value', 'reversed', 'type',
]);
// SVG and MathML elements keep what DOMPurify allows, except anything that can point somewhere.
// (`filter` because filter primitives are not allowed, and a filter with nothing in it paints nothing.)
const NO_FOREIGN_ATTRS = new Set(['src', 'altimg', 'background', 'target', 'rel', 'tabindex', 'name', 'actiontype', 'xmlns', 'filter']);

/** → { root, sections, lang }. `root` is an element of an inert document holding the cleaned paper. */
function cleanArticle(htmlText, pageUrl) {
  // Without a working DOMPurify nothing may be shown at all.
  if (!DOMPurify.isSupported) throw new Error('This browser cannot clean the paper safely, so it is not shown.');

  const source = new DOMParser().parseFromString(String(htmlText ?? ''), 'text/html');
  const page = toUrl(pageUrl);
  const base = documentBase(source, page);
  const picked = pickArticle(source);
  if (!picked) throw new NoReadingViewError('none');
  const said = find(source, 'html')?.getAttribute('lang') || '';
  const lang = /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i.test(said) ? said : '';

  prepare(picked);
  const fragment = DOMPurify.sanitize(picked, PURIFY);
  const root = fragment?.firstElementChild;
  if (!root) throw new NoReadingViewError('none');

  applyPolicy(root, { page, base });
  for (const el of root.querySelectorAll(NEVER)) el.remove(); // nothing should match
  tidy(root);
  const sections = outline(root);

  // arXiv answers 200 with an empty shell for papers whose source is, say, one included PDF.
  const words = root.textContent.replace(/\s+/g, ' ').trim().length;
  if (!sections.length && words < 600 && !root.querySelector('img, svg, math, table')) throw new NoReadingViewError('none');

  return { root, sections, lang };
}

/** The paper inside a LaTeXML page, without arXiv's header, sidebar and footer around it. */
function pickArticle(doc) {
  const picked = find(doc, 'article.ltx_document')
    || find(doc, '.ltx_page_content > article, .ltx_page_main article')
    || find(doc, '.ltx_document')
    || find(doc, '.ltx_page_content');
  return picked && picked.localName !== 'form' ? picked : null;
}

function toUrl(value, base) {
  try { return new URL(String(value), base); } catch { return null; }
}

function documentBase(doc, page) {
  // Only a <base> in the page's head counts; one planted in the paper's text does not.
  const href = find(doc, 'head > base[href]')?.getAttribute('href');
  const url = href ? toUrl(href, page || undefined) : null;
  return url && /^https?:$/.test(url.protocol) ? url : page;
}

/** Work on the parsed page before sanitizing: structure only, nothing here is a safety measure. */
function prepare(article) {
  for (const el of article.querySelectorAll(DROP)) detach(el);

  const doc = getter(Node, 'ownerDocument').call(article);
  // Vector figures arrive as <object type="image/svg+xml" data="…">. As an <img> they
  // show the same picture, and an image can neither run scripts nor load anything else.
  for (const obj of article.querySelectorAll('object')) {
    const data = obj.getAttribute('data');
    if (data && /^image\//i.test(obj.getAttribute('type') || '')) {
      const img = create(doc, 'img');
      img.setAttribute('src', data);
      img.setAttribute('alt', '');
      for (const name of ['id', 'class', 'width', 'height', 'style']) {
        if (obj.hasAttribute(name)) img.setAttribute(name, obj.getAttribute(name));
      }
      obj.replaceWith(img);
    } else obj.remove();
  }

  // A table of contents the paper itself prints stays, as a plain block.
  for (const nav of article.querySelectorAll('nav')) {
    if (!nav.classList.contains('ltx_TOC')) { nav.remove(); continue; }
    const div = create(doc, 'div');
    div.className = nav.className;
    if (nav.id) div.id = nav.id;
    while (nav.firstChild) div.appendChild(nav.firstChild);
    nav.replaceWith(div);
  }

  const comments = Document.prototype.createTreeWalker.call(doc, article, NodeFilter.SHOW_COMMENT);
  const gone = [];
  while (comments.nextNode()) gone.push(comments.currentNode);
  for (const c of gone) c.remove();

  // Every id gets a prefix so that none can be the id of something in the host page.
  // (Done before sanitizing: DOMPurify removes ids such as "title" that shadow document properties.)
  if (article.id) article.id = ID_PREFIX + article.id;
  for (const el of article.querySelectorAll('[id]')) el.setAttribute('id', ID_PREFIX + el.getAttribute('id'));
}

/** Our own rules, applied to what DOMPurify let through. */
function applyPolicy(root, ctx) {
  const inSvg = new Set(root.querySelectorAll('svg, svg *'));
  const all = [root, ...root.querySelectorAll('*')];
  let removed = null;
  for (const el of all) {
    if (removed && removed.contains(el)) continue;
    const tag = el.localName.toLowerCase();
    const ns = el.namespaceURI;
    const foreign = ns === SVG_NS || ns === MATH_NS;
    const where = { svg: inSvg.has(el), img: tag === 'img', rule: el.classList.contains('ltx_rule') };
    let keep = true;

    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      const value = attr.value;
      let next = value; // null removes the attribute

      if (name.startsWith('on')) next = null;
      else if (name === 'id') next = value.startsWith(ID_PREFIX) ? value : ID_PREFIX + value;
      else if (name === 'class') next = value.split(/\s+/).filter((c) => /^ltx_[\w-]+$/.test(c)).join(' ') || null;
      else if (name === 'style') next = cleanStyle(value, where) || null;
      else if (name === 'href' || name === 'xlink:href') {
        if (tag === 'a') next = name === 'href' ? linkTarget(value, ctx) : null;
        else if (tag === 'image' && ns === SVG_NS) next = imageSource(value, ctx);
        // A gradient, pattern or text path may point at another element of the same picture.
        else if (ns === SVG_NS && /^(?:lineargradient|radialgradient|pattern|textpath)$/.test(tag) && /^#[^\s#]+$/.test(value.trim())) next = `#${ID_PREFIX}${value.trim().slice(1)}`;
        else next = null;
        if (tag === 'image' && next === null) keep = false;
      } else if (attr.namespaceURI) next = null; // xml:*, xlink:* other than the above
      else if (foreign) {
        if (NO_FOREIGN_ATTRS.has(name)) next = null;
        else if (/url\s*\(/i.test(value)) next = localUrlRefs(value);
        else if (/^\s*(javascript|data|vbscript)\s*:/i.test(value)) next = null;
        else if (name === 'mathcolor' || name === 'mathbackground') next = isColor(value) && !(name === 'mathcolor' && nearBlack(value)) ? value : null;
      } else if (!HTML_ATTRS.has(name)) next = null;
      else if (name === 'src') next = tag === 'img' ? imageSource(value, ctx) : null;
      else if (name === 'width' || name === 'height') next = /^\d+(\.\d+)?$/.test(value.trim()) ? value.trim() : null;
      else if (name === 'colspan' || name === 'rowspan' || name === 'span' || name === 'start' || name === 'value') next = /^-?\d{1,4}$/.test(value.trim()) ? value.trim() : null;
      else if (name === 'type') next = (tag === 'ol' || tag === 'li') && /^[1aAiI]$/.test(value) ? value : null;
      else if (name === 'dir') next = /^(ltr|rtl|auto)$/i.test(value) ? value : null;
      else if (name === 'lang') next = /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i.test(value) ? value : null;
      else if (name === 'title' || name === 'alt') next = value.trim() ? value : (name === 'alt' ? '' : null);

      if (next === null) el.removeAttributeNode(attr);
      else if (next !== value) attr.value = next;
    }

    if (tag === 'img' && ns === HTML_NS) {
      if (!el.hasAttribute('src')) keep = false;
      else {
        // An image is only ever a picture from the paper's own site: fetched without
        // cookies or a referrer, and only once it comes near the screen.
        el.setAttribute('loading', 'lazy');
        el.setAttribute('decoding', 'async');
        el.setAttribute('crossorigin', 'anonymous');
        el.setAttribute('referrerpolicy', 'no-referrer');
        if (!el.hasAttribute('alt')) el.setAttribute('alt', '');
        // Both or neither: together they only tell the browser the shape before loading.
        if (!el.hasAttribute('width') || !el.hasAttribute('height')) {
          el.removeAttribute('width');
          el.removeAttribute('height');
        }
      }
    } else if (tag === 'a') {
      const href = el.getAttribute('href');
      if (href && !href.startsWith('#')) {
        el.setAttribute('target', '_blank');
        el.setAttribute('rel', 'noopener noreferrer');
      }
    }

    if (!keep) { el.remove(); removed = el; }
  }
}

// ---- URLs --------------------------------------------------------------------------

const isArxivHost = (host) => host === 'arxiv.org' || host.endsWith('.arxiv.org');

/** Where a link may go: another place in the paper, or an http(s) page. Anything else → null. */
function linkTarget(raw, { page, base }) {
  const value = raw.trim();
  if (!value) return null;
  if (value.startsWith('#')) return value.length > 1 ? `#${ID_PREFIX}${value.slice(1)}` : null;
  const url = toUrl(value, base || undefined);
  if (!url || !/^https?:$/.test(url.protocol)) return null;
  // A full address of this same page (with or without its version) is still an in-page link.
  if (page && url.hash.length > 1 && url.origin === page.origin && url.search === page.search
    && url.pathname.replace(/v\d+$/, '') === page.pathname.replace(/v\d+$/, '')) {
    return `#${ID_PREFIX}${decodeHash(url.hash.slice(1))}`;
  }
  return url.href;
}

function decodeHash(hash) {
  try { return decodeURIComponent(hash); } catch { return hash; }
}

/** An image address, made absolute. Only the site the paper came from is accepted. */
function imageSource(raw, { page, base }) {
  const url = toUrl(raw.trim(), base || undefined);
  if (!url || !page || url.username || url.password) return null;
  if (url.origin === page.origin && /^https?:$/.test(url.protocol)) return url.href;
  if (url.protocol === 'https:' && page.protocol === 'https:' && isArxivHost(url.hostname) && isArxivHost(page.hostname)) return url.href;
  return null;
}

/** url(#x) in an SVG attribute (a clip path, a gradient) → url(#ax-x). Any other url() removes the attribute. */
function localUrlRefs(value) {
  // No real reference is this long, and on a long value full of unclosed url( the pattern
  // below rescans to the end from each one.
  if (value.length > 4096) return null;
  let ok = true;
  const out = value.replace(/url\s*\(\s*(['"]?)([^'")]*)\1\s*\)/gi, (m, q, ref) => {
    if (!/^#[^\s#]+$/.test(ref)) { ok = false; return ''; }
    return `url(#${ID_PREFIX}${ref.slice(1)})`;
  });
  return ok && !/url\s*\((?!#)/i.test(out) ? out : null;
}

// ---- inline styles -------------------------------------------------------------------
//
// A style attribute is rebuilt from scratch: each declaration is kept only if its
// property is listed here and its value matches that property's strict pattern.
// Nothing with a url(), an escape, a quote or a comment can match one.

const NUM = '[+-]?(?:\\d+\\.?\\d*|\\.\\d+)';
const LENGTH_RE = new RegExp(`^(${NUM})(px|pt|pc|in|cm|mm|em|ex|ch|%)?$`, 'i');
const COLOR_RE = /^(?:#[0-9a-f]{3,8}|[a-z]{3,30}|(?:rgb|hsl)a?\(\s*[-\d.%]+(?:\s*[,\s/]\s*[-\d.%]+){2,3}\s*\))$/i;
const WIDE_KEYWORDS = /^(?:inherit|initial|unset|revert|revert-layer)$/i;

const isColor = (v) => COLOR_RE.test(v.trim()) && !WIDE_KEYWORDS.test(v.trim());

function rgbOf(color) {
  const v = color.trim().toLowerCase();
  if (v === 'black') return [0, 0, 0];
  if (v === 'white') return [255, 255, 255];
  let m = /^#([0-9a-f])([0-9a-f])([0-9a-f])[0-9a-f]?$/.exec(v);
  if (m) return m.slice(1, 4).map((h) => parseInt(h + h, 16));
  m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})(?:[0-9a-f]{2})?$/.exec(v);
  if (m) return m.slice(1, 4).map((h) => parseInt(h, 16));
  m = /^rgba?\(\s*(\d+)\s*[, ]\s*(\d+)\s*[, ]\s*(\d+)/.exec(v);
  if (m) return m.slice(1, 4).map(Number);
  return null;
}
// Text the paper sets to black is meant to be "the normal colour": it follows the theme.
const nearBlack = (color) => { const c = rgbOf(color); return !!c && Math.max(...c) < 48; };
const nearWhite = (color) => { const c = rgbOf(color); return !!c && Math.min(...c) > 244; };

/** One length, checked and normalized. Outside pictures LaTeX points become em (10pt = 1em),
 *  so boxes keep their proportion to the text whatever size the reader chooses. */
function length(value, { svg }, { min = -Infinity, max = Infinity, units } = {}) {
  const m = LENGTH_RE.exec(value);
  if (!m) return null;
  let n = Number(m[1]);
  let unit = (m[2] || '').toLowerCase();
  if (!unit && n !== 0) return null;
  if (units && unit && !units.includes(unit)) return null;
  if (unit === 'pt' && !svg) { n /= 10; unit = 'em'; }
  // Compare in em: about 13px per em for absolute units, a percentage as it stands.
  const em = unit === 'em' || unit === 'ch' ? n : unit === 'ex' ? n / 2 : unit === '%' ? n / 100 : unit === 'px' ? n / 13.3
    : unit === 'pt' ? n / 10 : unit === 'pc' ? n * 1.2 : unit === 'in' ? n * 7.2 : unit === 'cm' ? n * 2.83 : unit === 'mm' ? n * 0.283 : 0;
  if (!(em >= min && em <= max)) return null;
  return `${Math.round(n * 1000) / 1000}${unit}`;
}

const lengths = (opts, extra) => (value, where) => {
  const parts = value.split(/\s+/);
  if (parts.length > 4) return null;
  const out = parts.map((p) => (extra?.test(p) ? p.toLowerCase() : length(p, where, opts)));
  return out.includes(null) ? null : out.join(' ');
};
const keyword = (re) => (value) => (re.test(value) ? value.toLowerCase() : null);
const color = (value) => (isColor(value) ? value : null);
const size = (value, where) => {
  if (where.img || /^(?:auto|none|min-content|max-content|fit-content)$/i.test(value)) return where.img ? null : value.toLowerCase();
  return length(value, where, { min: 0, max: 400 });
};
const BORDER_STYLE = /^(?:none|hidden|solid|dashed|dotted|double)$/i;
const border = (value, where) => {
  const out = [];
  for (const part of value.split(/\s+(?![^(]*\))/)) {
    if (BORDER_STYLE.test(part) || /^(?:thin|medium|thick)$/i.test(part)) out.push(part.toLowerCase());
    else if (length(part, where, { min: 0, max: 2 })) out.push(length(part, where, { min: 0, max: 2 }));
    else if (isColor(part)) out.push(part);
    else return null;
  }
  return out.length && out.length <= 3 ? out.join(' ') : null;
};
const fontSize = (value, where) => {
  if (/^(?:smaller|larger|(?:xx?-)?small|medium|(?:xx?-)?large)$/i.test(value)) return value.toLowerCase();
  const m = LENGTH_RE.exec(value);
  if (!m || !m[2]) return null;
  const unit = m[2].toLowerCase();
  if (where.svg) return length(value, where, { min: 0.2, max: 10 }); // inside a picture sizes are in its own units
  const n = Number(m[1]);
  // Relative to the surrounding text, and never so small that it cannot be read on a phone.
  const pct = unit === '%' ? n : unit === 'em' ? n * 100 : unit === 'ex' ? n * 50 : unit === 'pt' ? n * 10 : unit === 'px' ? n * 7.5 : NaN;
  if (!(pct > 0)) return null;
  return `${Math.round(Math.min(200, Math.max(80, pct)))}%`;
};

const SPACE = { min: -3, max: 60 };
const STYLE = {
  width: size, height: size, 'min-width': size, 'min-height': size, 'max-width': size, 'max-height': size,
  'text-align': keyword(/^(?:left|right|center|justify|start|end)$/i),
  'vertical-align': (v, w) => keyword(/^(?:baseline|sub|super|top|text-top|middle|bottom|text-bottom)$/i)(v) || length(v, w, { min: -5, max: 5 }),
  'font-size': fontSize,
  'font-style': keyword(/^(?:normal|italic|oblique)$/i),
  'font-weight': keyword(/^(?:normal|bold|bolder|lighter|[1-9]00)$/i),
  'font-variant': keyword(/^(?:normal|small-caps)$/i),
  'text-decoration': keyword(/^(?:none|underline|overline|line-through)(?:\s+(?:underline|overline|line-through)){0,2}$/i),
  'text-transform': keyword(/^(?:none|uppercase|lowercase|capitalize)$/i),
  'white-space': keyword(/^(?:normal|nowrap|pre|pre-wrap|pre-line|break-spaces)$/i),
  'letter-spacing': (v, w) => keyword(/^normal$/i)(v) || length(v, w, { min: -0.3, max: 2 }),
  'word-spacing': (v, w) => keyword(/^normal$/i)(v) || length(v, w, { min: -0.3, max: 3 }),
  'text-indent': (v, w) => length(v, w, { min: -5, max: 10 }),
  'line-height': (v, w) => keyword(/^normal$/i)(v) || (/^\d(?:\.\d+)?$/.test(v) ? v : length(v, w, { min: 0.5, max: 5 })),
  display: keyword(/^(?:inline|block|inline-block|none)$/i),
  'list-style-type': keyword(/^(?:none|disc|circle|square|decimal|(?:lower|upper)-(?:alpha|latin|roman)|lower-greek)$/i),
  'list-style': keyword(/^(?:none|disc|circle|square|decimal|(?:lower|upper)-(?:alpha|latin|roman)|lower-greek)$/i),
  'aspect-ratio': (v) => (/^\d+(?:\.\d+)?(?:\s*\/\s*\d+(?:\.\d+)?)?$/.test(v) ? v.replace(/\s+/g, '') : null),
  opacity: (v) => (/^(?:0|1|0?\.\d+)$/.test(v) ? v : null),
  margin: lengths(SPACE, /^auto$/i), 'margin-top': lengths(SPACE, /^auto$/i), 'margin-right': lengths(SPACE, /^auto$/i),
  'margin-bottom': lengths(SPACE, /^auto$/i), 'margin-left': lengths(SPACE, /^auto$/i),
  padding: lengths({ min: 0, max: 60 }), 'padding-top': lengths({ min: 0, max: 60 }), 'padding-right': lengths({ min: 0, max: 60 }),
  'padding-bottom': lengths({ min: 0, max: 60 }), 'padding-left': lengths({ min: 0, max: 60 }),
  border, 'border-top': border, 'border-right': border, 'border-bottom': border, 'border-left': border,
  'border-width': lengths({ min: 0, max: 2 }, /^(?:thin|medium|thick)$/i),
  'border-style': (v) => (v.split(/\s+/).every((p) => BORDER_STYLE.test(p)) && v.split(/\s+/).length <= 4 ? v.toLowerCase() : null),
  'border-color': color, '--ltx-border-color': color,
  'border-radius': lengths({ min: 0, max: 10 }),
  // Colours do not go straight into color / background-color: the stylesheet reads these
  // two variables, so it can keep them readable in the dark theme.
  color: 'fg', '--ltx-fg-color': 'fg', 'background-color': 'bg', background: 'bg', '--ltx-bg-color': 'bg',
};
const STYLE_OUT = { '--ltx-border-color': 'border-color' };
// Only inside pictures.
const SVG_STYLE = {
  fill: (v) => (/^(?:none|currentcolor)$/i.test(v) || isColor(v) ? v : null),
  stroke: (v) => (/^(?:none|currentcolor)$/i.test(v) || isColor(v) ? v : null),
  'stroke-width': (v, w) => (/^\d*\.?\d+$/.test(v) ? v : length(v, w, { min: 0, max: 50 })),
  'stroke-dasharray': (v) => (/^(?:none|[\d.]+(?:[\s,]+[\d.]+){0,11})$/i.test(v) ? v : null),
  'stroke-linecap': keyword(/^(?:butt|round|square)$/i),
  'stroke-linejoin': keyword(/^(?:miter|round|bevel)$/i),
  'stroke-miterlimit': (v) => (/^\d+(?:\.\d+)?$/.test(v) ? v : null),
  'stroke-opacity': (v) => (/^(?:0|1|0?\.\d+)$/.test(v) ? v : null),
  'fill-opacity': (v) => (/^(?:0|1|0?\.\d+)$/.test(v) ? v : null),
  'fill-rule': keyword(/^(?:nonzero|evenodd)$/i),
  'text-anchor': keyword(/^(?:start|middle|end)$/i),
  '--ltx-fo-width': (v, w) => length(v, w, { min: 0, max: 400 }),
  '--ltx-fo-height': (v, w) => length(v, w, { min: 0, max: 400 }),
  '--ltx-fo-depth': (v, w) => length(v, w, { min: 0, max: 400 }),
};

const styleCache = new Map();

function cleanStyle(text, where) {
  const key = `${where.svg ? 's' : ''}${where.img ? 'i' : ''}${where.rule ? 'r' : ''}|${text}`;
  const hit = styleCache.get(key);
  if (hit !== undefined) return hit;

  const out = new Map();
  for (const decl of text.split(';')) {
    const at = decl.indexOf(':');
    if (at < 1) continue;
    const prop = decl.slice(0, at).trim().toLowerCase();
    const value = decl.slice(at + 1).trim().replace(/\s*!\s*important$/i, '');
    if (!value || value.length > 100 || /[\\<>{}"'`@;!]|\/\*|url|expression|var\s*\(|attr\s*\(|env\s*\(|image/i.test(value)) continue;
    const rule = STYLE[prop] || (where.svg ? SVG_STYLE[prop] : null);
    if (!rule) continue;
    if (rule === 'fg') {
      if (isColor(value) && !nearBlack(value)) out.set('--ps-fg', value);
    } else if (rule === 'bg') {
      // A black rule is a rule in the text colour; a white background is the page.
      if (isColor(value) && !nearWhite(value) && !/^transparent$/i.test(value) && !(where.rule && nearBlack(value))) out.set('--ps-bg', value);
    } else {
      const clean = rule(value, where);
      if (clean) out.set(STYLE_OUT[prop] || prop, clean);
    }
  }
  const result = [...out].map(([p, v]) => `${p}:${v}`).join(';');
  if (styleCache.size > 5000) styleCache.clear();
  styleCache.set(key, result);
  return result;
}

// ---- finishing -----------------------------------------------------------------------

/** Last touches on the cleaned tree: no text is added, removed or moved. */
function tidy(root) {
  const doc = root.ownerDocument;

  // LaTeXML's scaled boxes (\resizebox and friends) carry sizes worked out for the scaled
  // content. The scaling itself is never allowed through, so those sizes go as well.
  for (const el of root.querySelectorAll('.ltx_transformed_outer, .ltx_transformed_inner')) {
    const kept = (el.getAttribute('style') || '').split(';')
      .filter((d) => d && !/^(?:(?:min-|max-)?(?:width|height)|vertical-align)$/.test(d.split(':')[0]));
    if (kept.length) el.setAttribute('style', kept.join(';')); else el.removeAttribute('style');
  }

  // \rule: one without width or height only pushed things apart on the printed page.
  // A long thin one is a divider, drawn as a hairline by the stylesheet.
  for (const rule of root.querySelectorAll('.ltx_rule')) {
    if (rule.textContent.trim() || rule.firstElementChild) continue;
    const size = {};
    for (const d of (rule.getAttribute('style') || '').split(';')) {
      const m = /^(width|height):(-?[\d.]+)(em|ex|ch|px|%)?$/.exec(d);
      if (m) size[m[1]] = { n: Number(m[2]), unit: m[3] || '' };
    }
    const flat = (v) => v && v.n === 0;
    if (flat(size.width) || flat(size.height)) { removeUp(rule, root); continue; }
    const long = size.width && (size.width.unit === '%' ? size.width.n >= 50 : size.width.unit === 'px' ? size.width.n >= 160 : size.width.n >= 12);
    const thin = !size.height || (size.height.unit === 'px' ? size.height.n <= 8 : size.height.unit === '%' ? false : size.height.n <= 0.8);
    if (long && thin) {
      rule.classList.add('ps-hr');
      rule.removeAttribute('style');
    }
  }
  // A table with nothing in it (it held only such spacing) goes too.
  for (const table of root.querySelectorAll('table, .ltx_tabular')) {
    if (!table.textContent.trim() && !table.querySelector('img, svg, math, .ltx_rule')) removeUp(table, root);
  }
  // Rules left standing alone before the first section are what is left of a title block
  // (the bars a conference style draws around the title): they are not shown.
  for (const block of [...root.children]) {
    if (block.matches('section, figure, .ltx_abstract, .ltx_authors, .ltx_title, .ltx_bibliography, .ltx_TOC')) {
      if (block.matches('section')) break;
      continue;
    }
    if (block.querySelector('.ps-hr') && !block.textContent.trim() && !block.querySelector('img, svg, math, table')) block.remove();
  }

  // A framed box of text (tcolorbox and the like) arrives as a picture: a frame drawn in
  // SVG with the text inside it as one wide <foreignObject>. Scaled to a phone that text
  // is far too small, so such a picture becomes an ordinary block holding the same text.
  for (const svg of root.querySelectorAll('svg.ltx_picture')) {
    const fos = [...svg.querySelectorAll('foreignObject')];
    const width = Number((svg.getAttribute('viewBox') || '').trim().split(/[\s,]+/)[2]) || Number(svg.getAttribute('width'));
    if (!fos.length || fos.length > 3 || !(width > 250) || svg.querySelectorAll('path').length > 8
      || svg.querySelector('line, circle, ellipse, polygon, polyline, rect, image, text, svg')
      || !fos.every((fo) => Number(fo.getAttribute('width')) >= 0.7 * width)
      || fos.reduce((n, fo) => n + fo.textContent.trim().length, 0) < 80) continue;
    // Top to bottom: LaTeXML draws with the y axis pointing up.
    // The sixth number of matrix( ): split rather than matched with repeated groups, which
    // backtrack without end on a long run of spaces.
    const height = (fo) => {
      const inner = /matrix\(([^()]*)\)\s*$/.exec(fo.parentElement?.getAttribute('transform') || '')?.[1];
      const nums = inner ? inner.trim().split(/[\s,]+/) : [];
      return nums.length === 6 && nums.every((n) => /^[-\d.e]+$/.test(n)) ? Number(nums[5]) : NaN;
    };
    if (fos.every((fo) => Number.isFinite(height(fo)))) fos.sort((a, b) => height(b) - height(a));
    const box = doc.createElement('div');
    box.className = 'ps-box';
    if (svg.id) box.id = svg.id;
    for (const fo of fos) {
      const part = doc.createElement('div');
      part.className = 'ps-box-part';
      const content = fo.querySelector('.ltx_foreignobject_content') || fo;
      while (content.firstChild) part.appendChild(content.firstChild);
      box.appendChild(part);
    }
    for (const el of box.querySelectorAll('[style]')) { // sizes that were meant for the picture
      const kept = el.getAttribute('style').split(';').filter((d) => d && !/^(?:(?:min-|max-)?(?:width|height)|vertical-align)$/.test(d.split(':')[0]));
      if (kept.length) el.setAttribute('style', kept.join(';')); else el.removeAttribute('style');
    }
    const holder = svg.parentElement;
    const alone = holder && holder !== root && holder.matches('span.ltx_inline-block') && holder.children.length === 1 && !holder.textContent.replace(svg.textContent, '').trim();
    (alone ? holder : svg).replaceWith(box);
  }

  // In a table a cell does not wrap (an l, c or r column). A cell holding a sentence or
  // more is allowed to, or the table would be one line thousands of pixels long.
  for (const cell of root.querySelectorAll('td.ltx_td, th.ltx_td, td.ltx_th, th.ltx_th')) {
    if (cell.textContent.length > 70 && !cell.querySelector('table, math[display="block"]') && cell.textContent.trim().length > 70) cell.classList.add('ps-cell-long');
  }

  // Wide things scroll sideways inside a box of their own instead of widening the page.
  for (const table of root.querySelectorAll('table')) {
    if (table.parentElement?.closest('table')) continue; // an inner table scrolls with the outer one
    const box = doc.createElement('div');
    box.className = table.matches('.ltx_eqn_table, .ltx_equation, .ltx_equationgroup') ? 'ps-scroll ps-eqn' : 'ps-scroll ps-table';
    table.replaceWith(box);
    box.appendChild(table);
  }

  // Panels that hold a table or a listing get a row to themselves on a phone (see the stylesheet).
  for (const cell of root.querySelectorAll('.ltx_flex_cell')) {
    if (cell.querySelector('table, .ltx_listing, pre')) cell.classList.add('ps-cell-wide');
  }

  // A footnote opens when its mark is tapped: the note takes focus, and the stylesheet
  // shows the text of a focused note. Notes without a mark to tap are simply shown.
  for (const note of root.querySelectorAll('.ltx_note')) {
    const content = note.querySelector('.ltx_note_content');
    if (!content) continue;
    const inner = content.cloneNode(true);
    for (const mark of inner.querySelectorAll('.ltx_note_mark')) mark.remove();
    if (!inner.textContent.trim() && !inner.querySelector('img, math, svg')) { note.classList.add('ps-note-empty'); continue; }
    const mark = [...note.children].find((c) => c.classList.contains('ltx_note_mark'));
    // (\footnotetext is the text of a note whose mark stands somewhere else: nothing to tap here.)
    if (mark && mark.textContent.trim() && !note.classList.contains('ltx_role_footnotetext')) note.setAttribute('tabindex', '0');
    else note.classList.add('ps-note-open');
  }
}

/** Removes a node, and then every wrapper that held nothing else. */
function removeUp(node, root) {
  let up = node.parentElement;
  node.remove();
  while (up && up !== root && !up.firstElementChild && !up.textContent.trim()
    && /\bltx_(?:para|p|block|logical-block|inline-block|text)\b/.test(up.getAttribute('class') || '')) {
    const next = up.parentElement;
    up.remove();
    up = next;
  }
}

const LEVELS = [
  ['ltx_subsubsection', 3], ['ltx_subsection', 2],
  ['ltx_part', 1], ['ltx_chapter', 1], ['ltx_section', 1], ['ltx_appendix', 1], ['ltx_bibliography', 1],
  ['ltx_abstract', 1], ['ltx_acknowledgements', 1], ['ltx_index', 1], ['ltx_glossary', 1],
];
const SECTIONAL = LEVELS.map(([c]) => `.${c}`).join(',');

/** The paper's sections in document order → [{ id, level, title }]. */
function outline(root) {
  const sections = [];
  let made = 0;
  for (const el of root.querySelectorAll(SECTIONAL)) {
    const heading = [...el.children].find((c) => c.classList.contains('ltx_title'));
    if (!heading) continue;
    const copy = heading.cloneNode(true);
    for (const extra of copy.querySelectorAll('.ltx_note, .ltx_ERROR')) extra.remove();
    const title = copy.textContent.replace(/\s+/g, ' ').trim();
    if (!title) continue;
    let level = LEVELS.find(([c]) => el.classList.contains(c))[1];
    // Under parts or chapters, sections are one step further down.
    let depth = 1;
    for (let up = el.parentElement?.closest(SECTIONAL); up; up = up.parentElement?.closest(SECTIONAL)) depth++;
    level = Math.min(3, Math.max(level, depth));
    if (!el.id) el.id = `${ID_PREFIX}section-${++made}`;
    sections.push({ id: el.id, level, title });
  }
  return sections;
}
