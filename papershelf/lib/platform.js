// Picks the right storage for where the code runs: the papers folder on the Mac,
// browser storage on a phone.

import { IS_EXT } from './env.js';

export const platform = IS_EXT
  ? (await import('./platform-ext.js')).extPlatform
  : (await import('./platform-web.js')).webPlatform;

export async function readPdf(paper, opts) {
  if (IS_EXT) return (await import('./files.js')).readPdf(paper);
  return (await import('./webstore.js')).readPdf(paper, opts);
}
