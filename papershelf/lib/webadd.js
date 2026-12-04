// Adding a paper from a phone. A web page may only fetch from sites that allow it
// (arXiv's PDFs, Crossref, DataCite do; most publishers do not), so:
//  - an arXiv paper is saved completely, PDF included;
//  - a PDF picked from the phone's files is saved completely;
//  - anything else is saved as a link, and the Mac fetches details and PDF the next
//    time Papershelf is open there (lib/ingest.js, completeStub).

import { putPaper } from './db.js';
import { findDuplicate, isPdf, blankPaper } from './paper.js';
import {
  parseArxivId, cleanDoi, doiFromUrl, looksLikePdfUrl, fetchArxiv,
  fetchCrossref, titleFromUrl, fileNameFor, enrichFromPdf,
} from './meta.js';
import { cachePdf } from './webstore.js';

const ARXIV_ID = /^(?:arxiv:)?\s*(\d{4}\.\d{4,5})(v\d+)?$/i;
const DOI = /^(?:doi:)?\s*(10\.\d{4,9}\/\S+)$/i;

async function fetchPdf(url) {
  const res = await fetch(url, { credentials: 'omit', signal: AbortSignal.timeout(120000) });
  if (!res.ok) throw new Error(`The server answered ${res.status}.`);
  const bytes = await res.arrayBuffer();
  if (!isPdf(bytes)) throw new Error('That link did not return a PDF.');
  return bytes;
}

async function saveWithPdf(meta, bytes, fallbackTitle) {
  const { analyzePdf } = await import('./pdf.js');
  let analysis;
  try { analysis = await analyzePdf(bytes); } catch { return { ok: false, error: 'This file could not be read as a PDF.' }; }
  meta = await enrichFromPdf(meta, analysis, fallbackTitle);
  if (!meta.url && meta.arxivId) meta.url = `https://arxiv.org/abs/${meta.arxivId}`;
  const dup = await findDuplicate(meta);
  if (dup) return { ok: true, status: 'duplicate', paper: dup };
  const paper = { ...blankPaper(meta), fileName: fileNameFor(meta), fileSize: bytes.byteLength, pages: analysis.pages };
  delete paper.fileLoc; // where the file sits is each device's own business
  delete paper.indexed;
  await cachePdf(paper.id, bytes);
  await putPaper(paper);
  return { ok: true, status: 'saved', paper };
}

async function saveLink(meta, url) {
  const dup = await findDuplicate({ ...meta, url });
  if (dup) return { ok: true, status: 'duplicate', paper: dup };
  const paper = { ...blankPaper({ ...meta, title: meta.title || titleFromUrl(url), url: meta.url || url }), stub: { url, at: Date.now() } };
  delete paper.fileLoc;
  delete paper.indexed;
  await putPaper(paper);
  return { ok: true, status: 'link', paper };
}

/** `text` is whatever the user pasted: a link, an arXiv number or a DOI. */
export async function addFromText(text) {
  const input = (text || '').trim();
  if (!input) return { ok: false, error: 'Paste a link, an arXiv number or a DOI.' };

  let url = /^https?:\/\//i.test(input) ? input : '';
  if (!url && /^[\w-]+(\.[\w-]+)+\/\S*$/.test(input) && !DOI.test(input)) url = `https://${input}`;
  const arxivId = input.match(ARXIV_ID)?.[1] || (url && parseArxivId(url)) || '';
  const doi = cleanDoi(input.match(DOI)?.[1] || (url && doiFromUrl(url)) || '');

  if (arxivId) {
    const dup = await findDuplicate({ arxivId });
    if (dup) return { ok: true, status: 'duplicate', paper: dup };
    let meta = { arxivId };
    try { meta = await fetchArxiv(arxivId); } catch {}
    meta.arxivId = arxivId;
    meta.url = `https://arxiv.org/abs/${arxivId}`;
    meta.pdfUrl = `https://arxiv.org/pdf/${arxivId}`;
    let bytes = null;
    try { bytes = await fetchPdf(meta.pdfUrl); } catch {}
    if (bytes) return saveWithPdf(meta, bytes, `arXiv ${arxivId}`);
    return saveLink({ ...meta, title: meta.title || `arXiv ${arxivId}` }, meta.url);
  }

  if (doi) {
    const dup = await findDuplicate({ doi });
    if (dup) return { ok: true, status: 'duplicate', paper: dup };
    let meta = { doi };
    try { meta = await fetchCrossref(doi); } catch {}
    return saveLink({ ...meta, doi, title: meta.title || doi }, url || `https://doi.org/${doi}`);
  }

  if (!url) return { ok: false, error: 'That does not look like a link, an arXiv number or a DOI.' };
  try { new URL(url); } catch { return { ok: false, error: 'That link is not valid.' }; }

  if (looksLikePdfUrl(url)) {
    let bytes = null;
    try { bytes = await fetchPdf(url); } catch {}
    if (bytes) return saveWithPdf({ pdfUrl: url }, bytes, titleFromUrl(url));
  }
  return saveLink({}, url);
}

/** A PDF chosen from the phone's files. */
export async function addFromFile(file) {
  const bytes = await file.arrayBuffer();
  if (!isPdf(bytes)) return { ok: false, error: `${file.name} is not a PDF.` };
  return saveWithPdf({}, bytes, file.name.replace(/\.pdf$/i, '').replace(/[_+]+/g, ' '));
}
