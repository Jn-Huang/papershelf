// Serves the phone page on this Mac against a stand-in Google Drive that already holds
// a small library, so the page can be tried in a browser or the iPhone simulator
// without touching a real account:
//
//   node tests/serve-phone.mjs      then open http://localhost:8377/__setup
//
// /__setup points the page at the stand-in and forwards to the library.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMockDrive } from './mock-drive.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '../papershelf');
const fx = path.join(here, '.out', 'fixtures');
const port = Number(process.env.PORT || 8377);
const origin = `http://localhost:${port}`;

const fixtures = { 'a.pdf': 'https://arxiv.org/pdf/1706.03762', 'b.pdf': 'https://arxiv.org/pdf/1810.04805' };
fs.mkdirSync(fx, { recursive: true });
for (const [name, url] of Object.entries(fixtures)) {
  const file = path.join(fx, name);
  if (!fs.existsSync(file)) fs.writeFileSync(file, Buffer.from(await (await fetch(url)).arrayBuffer()));
}

const endpoints = {
  drive: { api: `${origin}/drive/v3`, upload: `${origin}/upload/drive/v3` },
  auth: { auth: `${origin}/o/oauth2/v2/auth`, userinfo: `${origin}/userinfo` },
};
const setup = `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>Papershelf test setup</title>
<body style="font: 16px system-ui; padding: 24px">Pointing Papershelf at the stand-in Drive…
<script type="module">
  import * as db from '/lib/db.js';
  const ep = ${JSON.stringify(endpoints)};
  await db.kvSet('driveBase', ep.drive);
  await db.kvSet('authEndpoints', ep.auth);
  await db.kvSet('googleClientId', 'test-client.apps.googleusercontent.com');
  location.replace('/');
</script>`;

const describe = (file) => {
  if (/^changes-.*\.json$/.test(file.name)) {
    const doc = JSON.parse(file.data.toString());
    const hl = doc.papers.reduce((n, p) => n + (p.highlights?.length || 0), 0);
    return `${doc.papers.length} paper(s), ${hl} highlight(s): ${doc.papers.map((p) => `${p.title.slice(0, 30)} [${p.status}${p.starred ? ', starred' : ''}${p.tags?.length ? `, tags ${p.tags.join('/')}` : ''}] ${(p.highlights || []).map((h) => `${h.color}:"${h.text.slice(0, 40)}"`).join(' ')}`).join(' ; ')}`;
  }
  return `${file.data.length} bytes`;
};
const drive = await startMockDrive({
  appDir, port, host: '127.0.0.1', advertise: origin, pages: { '/__setup': setup },
  onWrite: (file) => console.log(`[drive] ${new Date().toISOString().slice(11, 19)} wrote ${file.name} — ${describe(file)}`),
});

drive.seedFolder();
const now = Date.now();
const a = drive.add('Vaswani et al. 2017 - Attention Is All You Need.pdf', fs.readFileSync(path.join(fx, 'a.pdf')), 'application/pdf');
const b = drive.add('Devlin et al. 2018 - BERT Pre-training of Deep Bidirectional Transformers for Language Understanding.pdf', fs.readFileSync(path.join(fx, 'b.pdf')), 'application/pdf');
const paper = (over) => ({ abstract: '', doi: '', pdfUrl: '', venue: 'arXiv', folderIds: [], tags: [], status: 'unread', starred: false, highlights: [], addedAt: now, updatedAt: now, ...over });
drive.add('library.json', {
  app: 'papershelf', version: 1, savedAt: new Date().toISOString(), device: 'seedmac',
  folders: [{ id: 'f-seed', name: 'Transformers', parentId: null, updatedAt: now }],
  papers: [
    paper({ id: 'seed-a', title: 'Attention Is All You Need', authors: ['Ashish Vaswani', 'Noam Shazeer', 'Niki Parmar', 'Jakob Uszkoreit', 'Llion Jones', 'Aidan N. Gomez', 'Lukasz Kaiser', 'Illia Polosukhin'], year: 2017,
      arxivId: '1706.03762', url: 'https://arxiv.org/abs/1706.03762', fileName: a.name, fileSize: a.data.length, pages: 15, driveId: a.id, folderIds: ['f-seed'], tags: ['classic'],
      abstract: 'The dominant sequence transduction models are based on complex recurrent or convolutional neural networks that include an encoder and a decoder.' }),
    paper({ id: 'seed-b', title: 'BERT: Pre-training of Deep Bidirectional Transformers for Language Understanding', authors: ['Jacob Devlin', 'Ming-Wei Chang', 'Kenton Lee', 'Kristina Toutanova'], year: 2018,
      arxivId: '1810.04805', url: 'https://arxiv.org/abs/1810.04805', fileName: b.name, fileSize: b.data.length, pages: 16, driveId: b.id, addedAt: now - 86400000, status: 'reading', starred: true }),
  ],
  deleted: {}, deletedFolders: {},
});

console.log(`Papershelf phone page: ${origin}/__setup   (stand-in Drive with ${drive.live().length - 1} files)`);
