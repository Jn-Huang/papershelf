// How sync touches PDFs on a phone or tablet: only the ones the user opened or asked to
// keep are on the device (lib/webstore.js). The device never rewrites library.json in
// Drive; it uploads its own small change file and the PDFs of papers saved on it.

import { cachedIds, getCachedPdf, cachePdf, dropPdf, keepIds, keepReadingView } from './webstore.js';

let keep = new Set();

export const webPlatform = {
  hub: false,
  async localPdfIds() { keep = await keepIds(); return cachedIds(); },
  readPdf: (paper) => getCachedPdf(paper.id),
  async savePdf(paper, bytes) {
    await cachePdf(paper.id, bytes);
    // A paper kept for offline reading gets its reading view too, in the background.
    if (keep.has(paper.id)) keepReadingView(paper);
  },
  wantsPdf: (paper) => keep.has(paper.id),
  forget: (paper) => dropPdf(paper.id),
};
