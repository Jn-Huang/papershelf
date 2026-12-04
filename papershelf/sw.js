// Makes the phone page open without a connection. Only used when Papershelf is served
// as a web page; the extension never registers it.
//
// Requests for the app's own files go to the network first, so a new version is used as
// soon as it is published, and fall back to the copy kept here when the network is slow
// or absent.
//
// Of the requests to other sites only pictures are handled: the figures of a paper opened
// in the reading view (they come from arXiv) are kept once seen, so that paper can be
// read again without a connection. Google Drive and sign-in requests are never touched.

const VERSION = 'v4';
const CACHE = `papershelf-app-${VERSION}`;
const FIGURES = 'papershelf-reading-v1'; // shared with lib/arxivhtml.js, which keeps the papers' text there
const MAX_FIGURES = 3000;
const PICTURE = /\.(png|jpe?g|gif|webp|svg|avif)$/i;
const WAIT_MS = 3500;

const CORE = [
  './', 'index.html', 'config.js', 'm/app.js', 'm/app.css', 'ui/base.css',
  'icons/icon32.png', 'icons/icon48.png', 'icons/icon128.png',
  'lib/db.js', 'lib/drive.js', 'lib/env.js', 'lib/gauth.js', 'lib/md.js', 'lib/merge.js', 'lib/meta.js',
  'lib/paper.js', 'lib/pdf.js', 'lib/platform.js', 'lib/platform-web.js', 'lib/scrape.js', 'lib/sync.js',
  'lib/util.js', 'lib/webadd.js', 'lib/webstore.js',
  'lib/theme.js', 'lib/textmatch.js', 'lib/arxivhtml.js',
  'reader/reader.html', 'reader/reader.js', 'reader/reader.css', 'reader/ask.js',
  'reader/reading.js', 'reader/article.css', 'third_party/dompurify/purify.es.mjs',
  'third_party/pdfjs/legacy/build/pdf.min.mjs', 'third_party/pdfjs/legacy/build/pdf.worker.min.mjs',
  'third_party/pdfjs/legacy/web/pdf_viewer.mjs', 'third_party/pdfjs/web/pdf_viewer.css',
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // One missing file must not leave the app without offline support altogether.
    await Promise.all(CORE.map((path) => cache.add(new Request(path, { cache: 'reload' })).catch(() => {})));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if (key.startsWith('papershelf-app-') && key !== CACHE) await caches.delete(key);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) {
    if ((req.destination === 'image' || PICTURE.test(url.pathname)) && !req.headers.has('authorization')) event.respondWith(figure(req));
    return;
  }

  // Pages are kept once, whatever their query (?id=… of the reader).
  const key = req.mode === 'navigate' ? new Request(url.origin + url.pathname) : req;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const kept = await cache.match(key);
    const fresh = fetch(req).then((res) => {
      if (res.ok && res.type === 'basic') cache.put(key, res.clone()).catch(() => {});
      return res;
    });
    if (!kept) return fresh;
    fresh.catch(() => {}); // settled below or ignored
    const slow = new Promise((resolve) => setTimeout(() => resolve(null), WAIT_MS));
    const res = await Promise.race([fresh.catch(() => null), slow]);
    return res && (res.ok || res.status === 304) ? res : kept;
  })());
});

// A figure of a paper: the kept copy if there is one, else the network, keeping what comes back.
async function figure(req) {
  const cache = await caches.open(FIGURES);
  const kept = await cache.match(req.url);
  if (kept) return kept;
  const res = await fetch(req);
  // Only a readable answer is worth keeping; an opaque one would take up space unseen.
  if (res.ok && res.type === 'cors') {
    cache.put(req.url, res.clone()).then(async () => {
      if (Math.random() > 0.02) return;
      const keys = await cache.keys();
      for (const key of keys.slice(0, Math.max(0, keys.length - MAX_FIGURES))) await cache.delete(key);
    }).catch(() => {});
  }
  return res;
}
