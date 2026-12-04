// How sync touches PDFs on the Mac: they live in the papers folder (lib/files.js).
// The extension is the hub, so it keeps every PDF and owns library.json in Drive.

import * as db from './db.js';
import * as files from './files.js';
import { fileNameFor } from './meta.js';

const hasFile = (p) => !!p.fileName && (p.fileLoc === 'folder' || p.fileLoc === 'staged');

export const extPlatform = {
  hub: true,

  async localPdfIds() {
    return new Set((await db.listPapers()).filter(hasFile).map((p) => p.id));
  },

  readPdf: (paper) => files.readPdf(paper),

  wantsPdf: () => true,

  /** A PDF saved on another device: put it in the papers folder. */
  async savePdf(paper, bytes) {
    const stored = await files.storePdf(paper.fileName || fileNameFor(paper), bytes);
    await db.updatePaper(paper.id, (cur) => {
      Object.assign(cur, stored, { fileSize: bytes.byteLength, indexed: false });
    }, { touch: false, silent: true });
  },

  /** A paper deleted on another device: its PDF leaves the folder as well. */
  async forget(paper) {
    if (!hasFile(paper)) return;
    if (!(await files.removePdf(paper)) && paper.fileLoc === 'folder') {
      // Could not remove it now: make sure the folder scan does not bring it back as a new paper.
      await db.kvUpdate('ignoredFiles', (list) => [...new Set([...(list || []), paper.fileName])].slice(-5000));
    }
  },

  /** A first sync moves gigabytes: keep the Mac from sleeping in the middle of it. */
  busy(on) {
    try { if (on) chrome.power?.requestKeepAwake('system'); else chrome.power?.releaseKeepAwake(); } catch {}
  },

  /** Papers saved on a phone from a link: fetch their details and PDFs. */
  async beforeUploads() {
    const stubs = (await db.listPapers()).filter((p) => p.stub?.url && !p.fileName);
    if (!stubs.length) return 0;
    const { completeStub } = await import('./ingest.js');
    let done = 0;
    for (const p of stubs) {
      try { if ((await completeStub(p)) !== 'failed') done++; } catch (e) { console.warn('Papershelf: could not complete', p.stub.url, e); }
    }
    return done;
  },
};
