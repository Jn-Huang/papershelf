// "Ask" side panel of the reader: questions about the open paper, answered by Claude
// through a helper on this Mac. Only the extension has that helper, so on the phone page
// this file does nothing at all.
import { IS_EXT } from '../lib/env.js';

// reader.html?finish-update=1 (no paper) only restarts the extension when the Ask tab needs it.
const params = new URLSearchParams(location.search);
if (IS_EXT && (params.get('id') || params.has('finish-update'))) {
  import('./ask-panel.js').then((m) => m.initAsk()).catch((e) => console.error('Ask panel failed to start', e));
}
