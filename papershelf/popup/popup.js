// One click saves: opening the popup starts the save, the popup only reports.
// The work continues in the background if the popup closes.

import { h, fill, icon, authorLine, readerUrl } from '../lib/util.js';

const state = document.getElementById('state');

function render({ kind = 'ok', iconName = 'check', headline, paper, note, noteWarn, canRead }) {
  fill(state,
    h('div.row', h(`span.badge.${kind}`, icon(iconName, { size: 13 })), h('div.headline', headline)),
    paper && h('div.paper',
      h('div.title', paper.title),
      h('div.by', [authorLine(paper.authors), paper.venue, paper.year].filter(Boolean).join(' · '))),
    note && h(`div.note${noteWarn ? '.warn' : ''}`, note),
    canRead && h('div.actions',
      h('button.btn.primary.small', { onclick: () => openTab(readerUrl(paper.id)), autofocus: true }, 'Read now')),
  );
}

function openTab(url) {
  chrome.tabs.create({ url });
  window.close();
}

document.getElementById('library').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ target: 'background', type: 'open-library' });
  window.close();
});

chrome.commands.getAll().then((commands) => {
  const save = commands.find((c) => c.name === '_execute_action');
  if (save?.shortcut) document.getElementById('shortcut').textContent = `Save shortcut: ${save.shortcut}`;
});

async function main() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !/^https?:/i.test(tab.url || '')) {
    render({ kind: 'idle', iconName: 'book', headline: 'Open a paper or a PDF, then click here to save it.' });
    return;
  }
  let res;
  try {
    res = await chrome.runtime.sendMessage({ target: 'background', type: 'save-tab', tabId: tab.id });
  } catch (e) {
    res = { ok: false, error: e?.message || String(e) };
  }
  if (!res?.ok) {
    render({ kind: 'err', iconName: 'close', headline: 'Not saved', note: res?.error || 'Something went wrong.' });
    return;
  }
  const { paper, status } = res;
  const staged = paper.fileLoc === 'staged'
    ? 'Kept inside Chrome for now. Open the library to move it into your papers folder.'
    : '';
  if (status === 'metadata-only') {
    render({
      kind: 'warn', iconName: 'alert', headline: 'Saved without the PDF', paper,
      note: `${res.note || ''} Open the PDF in a tab and click again, or drop the file onto the paper in the library.`.trim(),
      noteWarn: true,
    });
  } else if (status === 'duplicate') {
    render({ headline: 'Already in your library', paper, canRead: !!paper.fileName });
  } else {
    render({
      headline: status === 'attached' ? 'PDF added to the saved paper' : 'Saved to your library',
      paper, note: staged, canRead: true,
    });
  }
}

main();
