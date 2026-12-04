// Turning a URL / scraped page / PDF into bibliographic metadata.
// Runs in DOM contexts only (uses DOMParser).

import { scrapeDoc } from './scrape.js';
import { IS_EXT } from './env.js';

const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();

// --- identifiers ----------------------------------------------------------------

const ARXIV_NEW = /(\d{4}\.\d{4,5})(v\d+)?/;
const ARXIV_OLD = /([a-z-]+(?:\.[A-Z]{2})?\/\d{7})(v\d+)?/;

/** arXiv id (without version) from the URLs of arXiv and its common mirrors. */
export function parseArxivId(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  const host = u.hostname.replace(/^www\./, '');
  const path = decodeURIComponent(u.pathname);
  let m = null;
  if (/(^|\.)arxiv\.org$/.test(host)) {
    m = path.match(new RegExp(`^/(?:abs|pdf|html|format|ps|e-print)/${ARXIV_NEW.source}`))
      || path.match(new RegExp(`^/(?:abs|pdf|html|format|ps|e-print)/${ARXIV_OLD.source}`));
  } else if (host === 'alphaxiv.org') {
    m = path.match(new RegExp(`^/(?:abs|overview|pdf)/${ARXIV_NEW.source}`));
  } else if (host === 'huggingface.co') {
    m = path.match(new RegExp(`^/papers/${ARXIV_NEW.source}`));
  }
  return m ? m[1] : null;
}

export function cleanDoi(doi) {
  if (!doi) return '';
  const m = String(doi).match(/10\.\d{4,9}\/[^\s"<>]+/);
  return m ? m[0].replace(/[.,;)\]]+$/, '').toLowerCase() : '';
}

/** DOI embedded in a publisher URL such as dl.acm.org/doi/10.1145/... */
export function doiFromUrl(url) {
  try {
    const u = new URL(url);
    if (u.hostname === 'doi.org' || u.hostname === 'dx.doi.org' || /\/doi\//.test(u.pathname)) {
      return cleanDoi(decodeURIComponent(u.pathname).replace(/\/(pdf|epdf|full|abs)(?=\/|$)/, ''));
    }
  } catch {}
  return '';
}

export function looksLikePdfUrl(url) {
  try {
    const u = new URL(url);
    return /\.pdf$/i.test(u.pathname)
      || (/(^|\.)arxiv\.org$/.test(u.hostname) && u.pathname.startsWith('/pdf/'))
      || (u.hostname === 'openreview.net' && u.pathname === '/pdf')
      || /\/doi\/e?pdf\//.test(u.pathname);
  } catch {
    return false;
  }
}

/** For a direct PDF link on a known site, the HTML page that carries its metadata. */
export function landingPageFor(pdfUrl) {
  let u;
  try { u = new URL(pdfUrl); } catch { return null; }
  const host = u.hostname.replace(/^www\./, '');
  const path = u.pathname;
  if (host === 'aclanthology.org' && /\.pdf$/i.test(path)) {
    return `https://aclanthology.org${path.replace(/\.pdf$/i, '')}/`;
  }
  if (host === 'openreview.net' && path === '/pdf' && u.searchParams.get('id')) {
    return `https://openreview.net/forum?id=${encodeURIComponent(u.searchParams.get('id'))}`;
  }
  if ((host === 'proceedings.neurips.cc' || host === 'papers.nips.cc' || host === 'papers.neurips.cc') && /\/file\/[^/]+-Paper[^/]*\.pdf$/.test(path)) {
    return u.origin + path.replace('/file/', '/hash/').replace(/-Paper(-[^/.]*)?\.pdf$/, '-Abstract$1.html');
  }
  if (host === 'proceedings.mlr.press') {
    const m = path.match(/^\/(v\d+)\/([^/]+)\/\2\.pdf$/);
    if (m) return `${u.origin}/${m[1]}/${m[2]}.html`;
  }
  if (host === 'openaccess.thecvf.com' && /\/papers\/[^/]+\.pdf$/.test(path)) {
    return u.origin + path.replace('/papers/', '/html/').replace(/\.pdf$/, '.html');
  }
  return null;
}

// --- normalisation ----------------------------------------------------------------

/** "Vaswani, Ashish" -> "Ashish Vaswani" */
export function normalizeAuthor(name) {
  name = clean(name);
  const parts = name.split(',');
  if (parts.length === 2 && parts[0] && parts[1]) return clean(`${parts[1]} ${parts[0]}`);
  return name;
}

function yearFrom(date) {
  const m = String(date || '').match(/(19|20)\d{2}/);
  return m ? Number(m[0]) : null;
}

export function fromCitation(c) {
  if (!c) return {};
  return {
    title: clean(c.title),
    authors: (c.authors || []).map(normalizeAuthor).filter(Boolean),
    year: yearFrom(c.date),
    venue: clean(c.venue),
    doi: cleanDoi(c.doi),
    arxivId: clean(c.arxivId).replace(/^arxiv:/i, '').replace(/v\d+$/, ''),
    abstract: clean(c.abstract),
    pdfUrl: c.pdfUrl || '',
  };
}

/** Fills empty fields of `base` from `extra`. */
export function mergeMeta(base, extra) {
  const out = { ...base };
  for (const [k, v] of Object.entries(extra || {})) {
    const cur = out[k];
    const empty = cur == null || cur === '' || (Array.isArray(cur) && !cur.length);
    const has = !(v == null || v === '' || (Array.isArray(v) && !v.length));
    if (empty && has) out[k] = v;
  }
  return out;
}

// --- remote lookups ---------------------------------------------------------------

async function fetchText(url, timeoutMs = 15000) {
  // A web page may only read other sites that allow it, and those forbid cookies; the extension is exempt.
  const res = await fetch(url, { credentials: IS_EXT ? 'include' : 'omit', signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

async function fetchArxivApi(id) {
  const xml = await fetchText(`https://export.arxiv.org/api/query?id_list=${encodeURIComponent(id)}&max_results=1`);
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  const entry = doc.querySelector('entry');
  const title = clean(entry?.querySelector('title')?.textContent);
  if (!entry || !title || /^error$/i.test(title)) throw new Error('arXiv lookup failed');
  const byLocal = (name) => Array.from(entry.children).find((el) => el.localName === name);
  return {
    title,
    authors: Array.from(entry.querySelectorAll('author > name')).map((n) => clean(n.textContent)),
    year: yearFrom(entry.querySelector('published')?.textContent),
    venue: clean(byLocal('journal_ref')?.textContent) || 'arXiv',
    doi: cleanDoi(byLocal('doi')?.textContent),
    arxivId: id,
    abstract: clean(entry.querySelector('summary')?.textContent),
  };
}

/**
 * arXiv metadata. arXiv's own API is the richest source, but it turns requests away
 * when busy and cannot be called from a web page at all; DataCite, where every arXiv
 * paper is registered, covers both cases.
 */
export async function fetchArxiv(id) {
  if (IS_EXT) { try { return await fetchArxivApi(id); } catch {} }
  return fetchArxivViaDatacite(id);
}

/** arXiv metadata from DataCite, which (unlike arXiv's own API) a web page is allowed to call. */
async function fetchArxivViaDatacite(id) {
  const json = JSON.parse(await fetchText(`https://api.datacite.org/dois/${encodeURIComponent(`10.48550/arXiv.${id}`)}`));
  const a = json.data?.attributes || {};
  const title = clean((a.titles || [])[0]?.title);
  if (!title) throw new Error('arXiv lookup failed');
  const name = (c) => clean(c.givenName && c.familyName ? `${c.givenName} ${c.familyName}` : (c.name || '').split(',').reverse().join(' '));
  return {
    title,
    authors: (a.creators || []).map(name).filter(Boolean),
    year: a.publicationYear || yearFrom((a.dates || [])[0]?.date),
    venue: 'arXiv',
    doi: '',
    arxivId: id,
    abstract: clean((a.descriptions || []).find((d) => d.descriptionType === 'Abstract')?.description),
  };
}

function mapCrossref(w, doi = '') {
  const abstractDoc = w.abstract ? new DOMParser().parseFromString(w.abstract, 'text/html') : null;
  return {
    title: clean((w.title || [])[0]),
    authors: (w.author || []).map((a) => clean(`${a.given || ''} ${a.family || a.name || ''}`)).filter(Boolean),
    year: w.issued?.['date-parts']?.[0]?.[0] || w.published?.['date-parts']?.[0]?.[0] || null,
    venue: clean((w['container-title'] || [])[0] || w.event?.name || ''),
    doi: cleanDoi(w.DOI || doi),
    abstract: clean(abstractDoc?.body?.textContent).replace(/^Abstract\s*/i, ''),
  };
}

export async function fetchCrossref(doi) {
  const json = JSON.parse(await fetchText(`https://api.crossref.org/works/${encodeURIComponent(doi)}`));
  return mapCrossref(json.message || {}, doi);
}

/** Looks a paper up by its title. Only an exact title match is accepted. */
export async function fetchCrossrefByTitle(title) {
  const norm = (t) => (t || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  const want = norm(title);
  if (want.length < 15) return null;
  const url = `https://api.crossref.org/works?rows=5&query.bibliographic=${encodeURIComponent(title.slice(0, 300))}`;
  const json = JSON.parse(await fetchText(url));
  const hit = (json.message?.items || []).find((w) => norm((w.title || [])[0]) === want);
  return hit ? mapCrossref(hit) : null;
}

/** Fetches an HTML page and reads its citation meta tags. */
export async function fetchLandingMeta(url) {
  const html = await fetchText(url);
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const base = doc.createElement('base');
  base.href = url;
  doc.head.prepend(base);
  return fromCitation(scrapeDoc(doc).citation);
}

/** Uses what the PDF itself says (analysis from lib/pdf.js analyzePdf) when the web gave no title. */
export async function enrichFromPdf(meta, analysis, fallbackTitle) {
  if (meta.title) return meta;
  let out = { ...meta };
  if (analysis.arxivId) {
    try { out = mergeMeta(out, await fetchArxiv(analysis.arxivId)); } catch {}
  }
  if (!out.title && analysis.doi) {
    try { out = mergeMeta(out, await fetchCrossref(analysis.doi)); } catch {}
  }
  if (!out.title) {
    const infoTitle = analysis.info.title;
    const usableInfo = infoTitle && infoTitle.length > 8 && !/\.(pdf|docx?|tex|dvi)$/i.test(infoTitle) && !/^(untitled|microsoft word)/i.test(infoTitle);
    out.title = analysis.titleGuess || (usableInfo ? infoTitle : '') || fallbackTitle;
    if (!out.authors?.length && analysis.info.author) {
      out.authors = analysis.info.author.split(/\s*(?:;|,| and )\s*/).map(normalizeAuthor).filter(Boolean).slice(0, 30);
    }
    if (!out.doi && analysis.doi) out.doi = analysis.doi;
    if (!out.arxivId && analysis.arxivId) out.arxivId = analysis.arxivId;
    // A title alone is enough to find authors, year and venue for most published papers.
    if (out.title !== fallbackTitle) {
      try {
        const found = await fetchCrossrefByTitle(out.title);
        if (found) out = { ...mergeMeta(out, found), authors: found.authors.length ? found.authors : out.authors };
      } catch {}
    }
  }
  return out;
}

// --- file names -----------------------------------------------------------------------

export function titleFromUrl(url) {
  try {
    const u = new URL(url);
    const last = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || u.hostname);
    return clean(last.replace(/\.pdf$/i, '').replace(/[_+]+/g, ' ')) || u.hostname;
  } catch {
    return 'Untitled';
  }
}

function lastName(author) {
  const parts = clean(author).split(' ');
  return parts[parts.length - 1] || '';
}

/** "Vaswani et al. 2017 - Attention Is All You Need.pdf" */
export function fileNameFor(meta) {
  const authors = meta.authors || [];
  let who = authors.length ? lastName(authors[0]) : '';
  if (authors.length === 2) who += ` and ${lastName(authors[1])}`;
  else if (authors.length > 2) who += ' et al.';
  const head = [who, meta.year].filter(Boolean).join(' ');
  let name = [head, meta.title || 'Untitled'].filter(Boolean).join(' - ');
  name = name
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+/, '')
    .trim();
  if (name.length > 140) name = name.slice(0, 140).replace(/\s+\S*$/, '').trim();
  return `${name || 'Untitled'}.pdf`;
}
