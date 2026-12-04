// pdf.js setup shared by the reader, the library indexer and the save pipeline.
// DOM contexts only.

import { IS_EXT } from './env.js';

// The extension always runs in a current Chrome. The phone page may meet an older
// browser engine (an iPhone that has not been updated), so it loads pdf.js's
// compatibility build of the same version.
const base = new URL('../third_party/pdfjs/', import.meta.url).href;
const flavor = IS_EXT ? '' : 'legacy/';

await import(`${base}${flavor}build/pdf.min.mjs`);

export const pdfjsLib = globalThis.pdfjsLib;
pdfjsLib.GlobalWorkerOptions.workerSrc = `${base}${flavor}build/pdf.worker.min.mjs`;

/** The viewer component that matches the build above. */
export const viewerUrl = `${base}${flavor}web/pdf_viewer.mjs`;

/** getDocument() parameters. pdf.js takes ownership of the buffer, so it gets a copy. */
export function docParams(bytes) {
  return {
    data: new Uint8Array(bytes.slice(0)),
    verbosity: 0, // errors only: font quirks in real-world PDFs are not worth a console line each
    cMapUrl: `${base}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${base}standard_fonts/`,
    wasmUrl: `${base}wasm/`,
    iccUrl: `${base}iccs/`,
  };
}

const MAX_INDEX_PAGES = 400;
const MAX_INDEX_CHARS = 2_000_000;

function pageText(content) {
  let out = '';
  for (const item of content.items) {
    if (typeof item.str !== 'string') continue;
    out += item.str;
    if (item.hasEOL) out += '\n';
  }
  return out;
}

/** Joins words hyphenated across lines ("left-to-\nright" keeps its hyphen) and collapses whitespace. */
export function tidyText(text) {
  return text
    .replace(/([\p{L}\p{N}-]*\p{L})-\n(\p{Ll})/gu, (m, head, tail) => (head.includes('-') ? `${head}-${tail}` : `${head}${tail}`))
    .replace(/\s+/g, ' ')
    .trim();
}

/** The largest text near the top of page one is almost always the title. */
function guessTitle(content, pageHeight) {
  const items = content.items
    .filter((it) => typeof it.str === 'string' && it.str.trim().length > 1 && it.transform)
    // Upright text only: the arXiv stamp in the margin is rotated and large.
    .filter((it) => Math.abs(it.transform[1]) < 0.01 && Math.abs(it.transform[2]) < 0.01)
    .map((it) => ({
      str: it.str,
      size: Math.round(Math.hypot(it.transform[2], it.transform[3]) * 10) / 10,
      y: it.transform[5],
      eol: it.hasEOL,
    }))
    .filter((it) => it.y > pageHeight * 0.45); // top part of the page (PDF y grows upward)
  if (!items.length) return '';
  const bySize = new Map();
  for (const it of items) {
    const g = bySize.get(it.size) || { chars: 0 };
    g.chars += it.str.trim().length;
    bySize.set(it.size, g);
  }
  // Largest size that carries a plausible amount of text (skips drop caps, logos, stamps).
  const sizes = [...bySize.entries()].filter(([, g]) => g.chars >= 10).map(([s]) => s).sort((a, b) => b - a);
  if (!sizes.length) return '';
  const size = sizes[0];
  const title = items.filter((it) => Math.abs(it.size - size) < 0.2).map((it) => it.str).join(' ');
  const tidy = title.replace(/\s+/g, ' ').replace(/(\p{L})-\s(\p{Ll})/gu, '$1$2').trim();
  return tidy.length >= 8 && tidy.length <= 300 ? tidy : '';
}

/**
 * Extracts what the library needs from a PDF: page count, searchable text and
 * hints for metadata when the web page gave none.
 */
export async function analyzePdf(bytes) {
  const task = pdfjsLib.getDocument(docParams(bytes));
  const doc = await task.promise;
  try {
    const result = { pages: doc.numPages, text: '', info: {}, titleGuess: '', arxivId: '', doi: '' };
    try {
      const meta = await doc.getMetadata();
      result.info = {
        title: (meta.info?.Title || '').trim(),
        author: (meta.info?.Author || '').trim(),
      };
    } catch {}
    const chunks = [];
    let total = 0;
    const limit = Math.min(doc.numPages, MAX_INDEX_PAGES);
    for (let n = 1; n <= limit && total < MAX_INDEX_CHARS; n++) {
      const page = await doc.getPage(n);
      const content = await page.getTextContent();
      const raw = pageText(content);
      if (n === 1) {
        const height = page.getViewport({ scale: 1 }).height;
        result.titleGuess = guessTitle(content, height);
        const ax = raw.match(/arXiv:\s?(\d{4}\.\d{4,5})(v\d+)?/i);
        if (ax) result.arxivId = ax[1];
        const doi = raw.match(/\b(?:doi:\s?|doi\.org\/)(10\.\d{4,9}\/[^\s"<>]+)/i);
        if (doi) result.doi = doi[1].replace(/[.,;)\]]+$/, '').toLowerCase();
      }
      const tidy = tidyText(raw);
      chunks.push(tidy);
      total += tidy.length;
      page.cleanup();
    }
    result.text = chunks.join('\n');
    return result;
  } finally {
    await task.destroy().catch(() => {});
  }
}
