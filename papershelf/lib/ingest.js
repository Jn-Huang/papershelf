// The save pipeline: page info -> metadata -> PDF download -> library record.
// Runs in the offscreen document (one-click save) and the library page (import).

import { listPapers, getPaper, putPaper, updatePaper, deletePaper, putFulltext } from './db.js';
import { storePdf } from './files.js';
import { findDuplicate, isPdf, blankPaper } from './paper.js';
import { analyzePdf } from './pdf.js';
import {
  parseArxivId, cleanDoi, doiFromUrl, looksLikePdfUrl, landingPageFor, fromCitation,
  mergeMeta, fetchArxiv, fetchCrossref, fetchLandingMeta, titleFromUrl, fileNameFor, enrichFromPdf,
} from './meta.js';

// ACM pages do not always link their PDF, but it sits at a fixed address.
const onAcm = (url) => /(^|\.)acm\.org$/.test(new URL(url).hostname);

async function downloadPdf(url) {
  const res = await fetch(url, { credentials: 'include', signal: AbortSignal.timeout(90000) });
  if (!res.ok) throw new Error(`The server answered ${res.status}.`);
  const bytes = await res.arrayBuffer();
  if (!isPdf(bytes)) throw new Error('The link returned a web page instead of a PDF (login or paywall?).');
  return bytes;
}

/**
 * Creates the library record (or attaches the PDF to an existing metadata-only one).
 * `bytes` may be null: the paper is then saved without a PDF.
 */
function finalize(meta, bytes, opts = {}) {
  // One at a time, across the offscreen document and library tabs: two saves of the same
  // paper that finish together must not both pass the duplicate check and take one file name.
  return navigator.locks.request('papershelf-ingest', () => finalizeLocked(meta, bytes, opts));
}

async function finalizeLocked(meta, bytes, { existing = null, fallbackTitle = 'Untitled', note = '' } = {}) {
  let analysis = null;
  if (bytes) {
    try {
      analysis = await analyzePdf(bytes);
    } catch (e) {
      return { ok: false, error: 'This file could not be read as a PDF.' };
    }
    meta = await enrichFromPdf(meta, analysis, fallbackTitle);
  }
  if (!meta.title) meta.title = fallbackTitle;
  if (!meta.url && meta.arxivId) meta.url = `https://arxiv.org/abs/${meta.arxivId}`;

  // Looked up again here: `existing` was read before the download and may be out of date.
  existing = (await findDuplicate(meta)) || (existing && (await getPaper(existing.id)));
  if (existing && (existing.fileName || !bytes)) {
    return { ok: true, status: 'duplicate', paper: existing };
  }

  let file = { fileName: null, fileLoc: null };
  if (bytes) file = await storePdf(fileNameFor(existing ? { ...meta, ...pickBib(existing) } : meta), bytes);
  const fileFields = bytes
    ? { ...file, fileSize: bytes.byteLength, pages: analysis.pages, indexed: true }
    : {};

  let paper;
  if (existing) {
    paper = await updatePaper(existing.id, (cur) => {
      Object.assign(cur, fileFields);
      if (!cur.pdfUrl && meta.pdfUrl) cur.pdfUrl = meta.pdfUrl;
      if (!cur.abstract && meta.abstract) cur.abstract = meta.abstract;
    });
  } else {
    paper = { ...blankPaper(meta), ...fileFields };
    await putPaper(paper);
  }
  if (analysis) await putFulltext(paper.id, analysis.text);

  if (!bytes) return { ok: true, status: 'metadata-only', paper, note };
  return { ok: true, status: existing ? 'attached' : 'saved', paper };
}

const pickBib = (p) => ({ title: p.title, authors: p.authors, year: p.year });

/** One-click save of whatever paper the tab is showing. */
export async function ingestFromTab(tab, page) {
  const url = page?.url || tab?.url || '';
  if (!/^https?:/i.test(url)) return { ok: false, error: 'This page cannot be saved.' };

  // No page info means the script could not be injected: Chrome's PDF viewer or a restricted page.
  const isPdfTab = page?.contentType === 'application/pdf' || looksLikePdfUrl(url) || !page;
  const scraped = fromCitation(page?.citation);
  let meta = {};
  let pdfUrl = '';
  let pageUrl = url;

  const arxivId = parseArxivId(url) || scraped.arxivId;
  if (arxivId) {
    try { meta = await fetchArxiv(arxivId); } catch { meta = { arxivId }; }
    meta = mergeMeta(meta, scraped);
    meta.arxivId = arxivId;
    pdfUrl = isPdfTab ? url : `https://arxiv.org/pdf/${arxivId}`;
    pageUrl = `https://arxiv.org/abs/${arxivId}`;
  } else if (scraped.title && !isPdfTab) {
    meta = scraped;
    pdfUrl = scraped.pdfUrl || '';
    if (!pdfUrl && meta.doi && onAcm(url)) pdfUrl = `https://dl.acm.org/doi/pdf/${meta.doi}`;
  } else if (isPdfTab) {
    pdfUrl = url;
    const landing = landingPageFor(url);
    if (landing) {
      try { meta = await fetchLandingMeta(landing); pageUrl = landing; } catch {}
    }
    const doi = doiFromUrl(url);
    if (!meta.title && doi) {
      try { meta = await fetchCrossref(doi); } catch {}
    }
  } else {
    const doi = doiFromUrl(url);
    if (doi) {
      try { meta = await fetchCrossref(doi); } catch {}
      if (onAcm(url)) pdfUrl = `https://dl.acm.org/doi/pdf/${doi}`;
    }
    if (!meta.title) return { ok: false, error: 'No paper found on this page. Open the paper or its PDF and try again.' };
  }
  meta.doi = cleanDoi(meta.doi);
  meta.url = pageUrl;
  meta.pdfUrl = pdfUrl;

  const existing = await findDuplicate(meta);
  if (existing?.fileName) return { ok: true, status: 'duplicate', paper: existing };

  let bytes = null;
  let note = pdfUrl ? '' : 'This page does not link a PDF.';
  if (pdfUrl) {
    try { bytes = await downloadPdf(pdfUrl); } catch (e) { note = e.message || 'The PDF could not be downloaded.'; }
  }
  if (!bytes && !meta.title) {
    // A page we could not look into and that is not a PDF either: nothing to save.
    const knownPdf = page?.contentType === 'application/pdf' || looksLikePdfUrl(url);
    return { ok: false, error: knownPdf ? note : 'No paper found on this page. Open the paper or its PDF and try again.' };
  }

  return finalize(meta, bytes, { existing, fallbackTitle: tab?.title?.replace(/\.pdf$/i, '') || titleFromUrl(url), note });
}

/** Import of a PDF file the user dropped or picked in the library. */
export async function ingestFile(file, { folderId = null } = {}) {
  const bytes = await file.arrayBuffer();
  if (!isPdf(bytes)) return { ok: false, error: `${file.name} is not a PDF.` };
  const meta = { folderIds: folderId ? [folderId] : [] };
  return finalize(meta, bytes, { fallbackTitle: file.name.replace(/\.pdf$/i, '').replace(/[_+]+/g, ' ') });
}

const sameFileName = (a, b) => (a || '').normalize('NFC').toLowerCase() === (b || '').normalize('NFC').toLowerCase();

/**
 * Registers a PDF that already sits in the papers folder (put there by hand or by a
 * script). The file stays where it is, under its own name; the paper is identified
 * from the PDF itself.
 */
export async function adoptFolderFile(name, file) {
  const bytes = await file.arrayBuffer();
  if (!isPdf(bytes)) return { ok: false, error: `${name} is not a PDF.` };
  let analysis;
  try { analysis = await analyzePdf(bytes); } catch { return { ok: false, error: `${name} could not be read as a PDF.` }; }

  // "Vaswani et al. 2017 - Attention Is All You Need.pdf" still tells us something if the PDF does not.
  const stem = name.replace(/\.pdf$/i, '');
  const named = stem.match(/^(.+?) ((?:19|20)\d{2}) - (.+)$/);
  const meta = await enrichFromPdf({}, analysis, named ? named[3] : stem.replace(/[_+]+/g, ' '));
  if (named && !meta.year) meta.year = Number(named[2]);
  if (!meta.url && meta.arxivId) meta.url = `https://arxiv.org/abs/${meta.arxivId}`;

  const papers = await listPapers();
  if (papers.some((p) => p.fileLoc === 'folder' && sameFileName(p.fileName, name))) return { ok: true, status: 'known' };
  const dup = await findDuplicate(meta, papers);
  if (dup?.fileName) return { ok: true, status: 'duplicate', paper: dup };

  const fileFields = { fileName: name, fileLoc: 'folder', fileSize: bytes.byteLength, pages: analysis.pages, indexed: true };
  let paper;
  if (dup) {
    paper = await updatePaper(dup.id, (cur) => Object.assign(cur, fileFields));
  } else {
    paper = { ...blankPaper(meta), ...fileFields };
    await putPaper(paper);
  }
  await putFulltext(paper.id, analysis.text);
  return { ok: true, status: dup ? 'attached' : 'saved', paper };
}

/**
 * A paper saved on a phone from a link the phone could not read itself (most sites do
 * not let a web page fetch them) arrives here as a stub: a record with stub.url and
 * little else. The Mac fetches the details and the PDF and fills the record in.
 * Returns 'done' | 'duplicate' | 'failed'.
 */
export async function completeStub(paper) {
  const url = paper.stub?.url || paper.url;
  let meta = {};
  let pdfUrl = '';
  let pageUrl = url;
  const arxivId = parseArxivId(url) || paper.arxivId;
  try {
    if (arxivId) {
      try { meta = await fetchArxiv(arxivId); } catch { meta = { arxivId }; }
      pdfUrl = `https://arxiv.org/pdf/${arxivId}`;
      pageUrl = `https://arxiv.org/abs/${arxivId}`;
    } else if (looksLikePdfUrl(url)) {
      pdfUrl = url;
      const landing = landingPageFor(url);
      if (landing) { try { meta = await fetchLandingMeta(landing); pageUrl = landing; } catch {} }
    } else if (/^https?:/i.test(url || '')) {
      try { meta = await fetchLandingMeta(url); } catch {}
      pdfUrl = meta.pdfUrl || '';
    }
    const doi = cleanDoi(meta.doi) || doiFromUrl(url) || paper.doi;
    if (!meta.title && doi) { try { meta = mergeMeta(await fetchCrossref(doi), meta); } catch {} }
    if (!pdfUrl && doi && onAcm(url)) pdfUrl = `https://dl.acm.org/doi/pdf/${doi}`;
  } catch {}

  let bytes = null;
  let analysis = null;
  if (pdfUrl) {
    try { bytes = await downloadPdf(pdfUrl); analysis = await analyzePdf(bytes); } catch { bytes = null; analysis = null; }
  }
  if (analysis) meta = await enrichFromPdf(meta, analysis, '');
  if (!meta.title && !bytes) {
    const tries = (paper.stub?.tries || 0) + 1;
    await updatePaper(paper.id, (cur) => { cur.stub = tries >= 3 ? null : { ...cur.stub, tries }; });
    return 'failed';
  }
  meta.doi = cleanDoi(meta.doi);
  if (arxivId) meta.arxivId = arxivId;

  const others = (await listPapers()).filter((p) => p.id !== paper.id);
  const dup = await findDuplicate({ ...meta, url: pageUrl, pdfUrl }, others);
  if (dup && (dup.fileName || !bytes)) {
    await deletePaper(paper.id); // the phone saved something the library already has
    return 'duplicate';
  }

  const bib = { title: meta.title || paper.title, authors: meta.authors?.length ? meta.authors : paper.authors, year: meta.year || paper.year };
  const file = bytes ? await storePdf(fileNameFor(bib), bytes) : null;
  await updatePaper(paper.id, (cur) => {
    Object.assign(cur, bib);
    for (const k of ['venue', 'abstract', 'doi', 'arxivId']) if (meta[k]) cur[k] = meta[k];
    cur.url = pageUrl || cur.url;
    if (pdfUrl) cur.pdfUrl = pdfUrl;
    if (file) Object.assign(cur, file, { fileSize: bytes.byteLength, pages: analysis.pages, indexed: true });
    cur.stub = null;
  });
  if (analysis) await putFulltext(paper.id, analysis.text);
  return 'done';
}

/** Attach a PDF to a paper that was saved without one. */
export async function attachFile(paperId, file) {
  const paper = await getPaper(paperId);
  if (!paper) return { ok: false, error: 'Paper not found.' };
  const bytes = await file.arrayBuffer();
  if (!isPdf(bytes)) return { ok: false, error: `${file.name} is not a PDF.` };
  let analysis;
  try { analysis = await analyzePdf(bytes); } catch { return { ok: false, error: 'This file could not be read as a PDF.' }; }
  const stored = await storePdf(fileNameFor(paper), bytes);
  const updated = await updatePaper(paperId, (cur) => {
    Object.assign(cur, stored, { fileSize: bytes.byteLength, pages: analysis.pages, indexed: true });
  });
  await putFulltext(paperId, analysis.text);
  return { ok: true, status: 'attached', paper: updated };
}
