// Attacks on the phone page (index.html, m/, sw.js): what arrives from Google Drive is
// shown by a page that holds the user's Drive token and has no script policy to fall back
// on, so anything in a record that turns into markup or a script address is fatal there.
// Also: losing the network, and a new version being published.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KnownDevices } from 'puppeteer-core';
import { launch, EXT } from './harness.mjs';
import { startMockDrive } from './mock-drive.mjs';
import { check, finish, sleep, until, within } from './adv-lib.mjs';

const browser = await launch();
const NOW = Date.now();
const record = (over = {}) => ({ id: `id-${Math.random().toString(36).slice(2)}`, title: 'A normal paper', authors: ['Ada Lovelace'], year: 2020, venue: 'V', abstract: 'An abstract.', doi: '', arxivId: '', url: 'https://example.org/p', pdfUrl: '', fileName: 'Lovelace 2020 - A normal paper.pdf', fileSize: 10, pages: 1, addedAt: NOW, updatedAt: NOW, folderIds: [], tags: [], status: 'unread', starred: false, highlights: [], ...over });
const index = (papers, extra = {}) => ({ app: 'papershelf', version: 1, savedAt: new Date().toISOString(), device: 'evilmac', folders: [], papers, deleted: {}, deletedFolders: {}, ...extra });

/** A phone that has never seen this Drive, already signed in. → { page, drive, errors, close } */
async function phoneWith(files, { appDir = EXT } = {}) {
  const drive = await startMockDrive({ appDir });
  drive.seedFolder();
  for (const [name, data] of Object.entries(files)) drive.add(name, data);
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  await page.emulate(KnownDevices['iPhone 13']);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('dialog', (d) => d.dismiss().catch(() => {}));
  await page.goto(`${drive.origin}/`);
  await page.waitForSelector('#welcome');
  await page.evaluate(async (ep) => {
    const db = await import('/lib/db.js');
    await db.kvSet('driveBase', ep.drive);
    await db.kvSet('authEndpoints', ep.auth);
    await db.kvSet('googleClientId', 'test-client.apps.googleusercontent.com');
    await db.kvSet('gtoken', { token: 'test-token', exp: Date.now() + 3600e3 });
    await db.kvSet('gconnected', true);
    localStorage.setItem('ps-view', 'pdf');
  }, drive.endpoints);
  await page.reload();
  await page.waitForSelector('#welcome');
  const synced = () => until(() => page.evaluate(async () => { const s = await (await import('/lib/sync.js')).getSyncState(); return (s.phase === 'idle' && s.lastSync) || s.phase === 'error' ? s : null; }), { timeout: 20000 });
  return { page, drive, errors, context, synced, close: async () => { await context.close().catch(() => {}); await drive.close(); } };
}

/** Opens every paper's sheet and the filter sheet, so every field is drawn. */
async function drawEverything(page) {
  const rows = await page.$$eval('.row', (els) => els.length);
  for (let i = 0; i < rows; i++) {
    await page.evaluate((n) => document.querySelectorAll('.row')[n]?.click(), i);
    await sleep(80);
    await page.evaluate(() => document.getElementById('sheet-close').click());
  }
  await page.evaluate(() => document.getElementById('filter-btn').click());
  await sleep(80);
  await page.evaluate(() => document.getElementById('sheet-close').click());
  return rows;
}
const pwned = (page) => page.evaluate(() => ({ ran: window.__xss || 0, stored: localStorage.getItem('pwn'), marked: document.querySelectorAll('[data-pwn], .pwn, iframe, img[src="x"]').length }));

// --- 1. a record's field as markup ------------------------------------------------------------
{
  const html = '<img src="x" data-pwn="1" onerror="window.__xss=(window.__xss||0)+1;localStorage.setItem(\'pwn\',document.domain)">';
  const each = {
    'title': { title: { innerHTML: html } },
    'tag': { tags: [{ innerHTML: html }] },
    'venue and year': { venue: { innerHTML: html }, year: { innerHTML: html } },
    'abstract and notes': { abstract: { innerHTML: html }, notes: { innerHTML: html } },
    'highlight text': { driveId: 'x', highlights: [{ id: 'h', page: 1, rects: [], color: { innerHTML: html }, text: { innerHTML: html }, createdAt: 1 }] },
    'author': { authors: [{ innerHTML: html }] },
    'doi and address': { doi: { innerHTML: html }, url: { innerHTML: html, replace: 1 } },
  };
  for (const [name, over] of Object.entries(each)) {
    const t = await phoneWith({ 'library.json': index([record({ id: 'evil', ...over }), record({ id: 'good', title: 'The good paper' })]) });
    await t.synced();
    await sleep(600);
    const rows = await drawEverything(t.page).catch(() => -1);
    const p = await pwned(t.page);
    check(`phone: a ${name} sent as an object cannot become markup or run a script`, !p.ran && !p.stored && !p.marked, JSON.stringify(p));
    check(`phone: ... and the library still shows both papers`, rows === 2 && !t.errors.length, t.errors[0] || `${rows} rows`);
    await t.close();
  }
  // The same through a folder's name and through another device's change file.
  const t = await phoneWith({
    'library.json': index([record({ id: 'good', title: 'The good paper' })], { folders: [{ id: 'f', name: { innerHTML: html }, parentId: null, updatedAt: NOW }] }),
    'changes-evilphone.json': index([record({ id: 'evil2', title: { innerHTML: html }, updatedAt: NOW + 5 })], { kind: 'changes', device: 'evilphone' }),
  });
  await t.synced();
  await sleep(600);
  await drawEverything(t.page).catch(() => -1);
  const p = await pwned(t.page);
  check('phone: a folder name or a change file of another device cannot inject markup either', !p.ran && !p.stored && !p.marked, JSON.stringify(p));
  await t.close();
}

// --- 2. a record's address as a script ---------------------------------------------------------
{
  const t = await phoneWith({ 'library.json': index([record({ id: 'link', title: 'Has a source link', url: 'javascript:localStorage.setItem("pwn",document.domain);void 0' })]) });
  await t.synced();
  await until(() => t.page.$('.row'));
  await t.page.evaluate(() => document.querySelector('.row').click());
  await sleep(200);
  const hrefs = await t.page.$$eval('#sheet-body a', (els) => els.map((a) => a.getAttribute('href')));
  // Click it the way a finger would, in this tab and (as target=_blank asks) in a new one.
  await t.page.evaluate(() => { for (const a of document.querySelectorAll('#sheet-body a')) { a.click(); a.removeAttribute('target'); a.click(); } });
  await sleep(500);
  const p = await pwned(t.page);
  check('phone: the "Source" link of a paper cannot be a script address', hrefs.every((h) => /^https?:\/\//i.test(h || '')) && !p.stored, `${hrefs.join(' ')} → ${JSON.stringify(p)}`);
  await t.close();
}

// --- 3. records that are merely wrong ------------------------------------------------------------
{
  const shapes = [
    record({ id: 's1', title: 'Status from the future', status: 'archived' }),
    record({ id: 's2', title: 'Lists missing', authors: null, tags: null, folderIds: null, highlights: null }),
    record({ id: 's3', title: 'Text where lists belong', authors: 'Solo', tags: 'one', folderIds: 'f', highlights: 'none' }),
    record({ id: 's4', title: 12345, year: 'MMXX', addedAt: 'yesterday', fileSize: 'big' }),
    record({ id: 's5', title: null, url: 17, doi: {} }),
    record({ id: 's6', title: 'Highlights of odd shapes', driveId: 'd', highlights: [null, 5, { id: 'a' }, { id: 'b', text: 7, page: 'x', rects: 'no' }] }),
    record({ id: 's7', title: '‮\u0000 \ud83d lone', tags: ['', ' ', '‮'] }),
  ];
  const t = await phoneWith({ 'library.json': index(shapes, { folders: [null, 'x', { id: 'a', name: 'A', parentId: 'b' }, { id: 'b', name: 'B', parentId: 'a' }], deleted: [1], deletedFolders: 'none' }) });
  const s = await t.synced();
  await sleep(600);
  const rows = await drawEverything(t.page).catch((e) => `threw ${e.message}`);
  check('phone: a library of wrong-typed records syncs', s?.phase === 'idle', s ? `${s.phase}: ${s.error}` : 'no sync state');
  check('phone: ... and is shown without an error', rows === shapes.length && !t.errors.length, t.errors[0] || `${rows} rows`);
  // Typing in the search box walks every field of every record.
  await t.page.type('#search', 'future');
  await sleep(400);
  check('phone: ... and can be searched', (await t.page.$$eval('.row', (els) => els.length)) === 1 && !t.errors.length, t.errors[0]);
  await t.close();
}

// --- 4. Drive answers with something that is not a library ------------------------------------------
{
  for (const [name, body] of Object.entries({ 'cut off': '{"app":"papershelf","papers":[{"id":"a","ti', 'empty': '', 'a web page': '<html>Sign in</html>', 'null': 'null' })) {
    const t = await phoneWith({ 'library.json': body });
    const s = await t.synced();
    await sleep(300);
    const text = await t.page.$eval('#welcome', (e) => e.innerText.replace(/\s+/g, ' '));
    check(`phone: a library.json that is ${name} ends the sync with an error, without a page error`, s?.phase === 'error' && !t.errors.length, `${s?.phase} ${t.errors[0] || ''}`);
    check(`phone: ... and the first screen says so and offers to try again (${name}) (F-10)`, /could not be fetched/i.test(text) && /Try again/i.test(text), `shown: "${text.slice(0, 70)}"`);
    // Once the Mac has written a good one, the next sync works.
    t.drive.add('library.json', index([record({ id: 'ok', title: 'Recovered' })]));
    await t.page.evaluate(async () => { const { runSync } = await import('/lib/sync.js'); const { webPlatform } = await import('/lib/platform-web.js'); return runSync(webPlatform); });
    const ok = await until(() => t.page.$$eval('.row', (els) => els.length === 1), { timeout: 15000 });
    check('phone: ... and the next sync recovers when the file is good again', !!ok);
    await t.close();
  }
}

// --- 5. the network goes away and comes back ------------------------------------------------------
{
  const t = await phoneWith({ 'library.json': index([record({ id: 'net', title: 'Edited without a network' })]) });
  await t.synced();
  await until(() => t.page.$('.row'));
  // Every Drive request fails halfway through a sync, then the device is offline.
  t.drive.state.fault = () => ({ status: 503 });
  await t.page.evaluate(async () => { await (await import('/lib/db.js')).updatePaper('net', (cur) => { cur.starred = true; cur.notes = 'typed in a tunnel'; }); });
  await t.page.setOfflineMode(true);
  await sleep(500);
  const off = await t.page.evaluate(async () => {
    const { runSync } = await import('/lib/sync.js');
    const { webPlatform } = await import('/lib/platform-web.js');
    return runSync(webPlatform);
  });
  check('phone: a sync without a network reports "offline" and loses nothing', off.offline === true && (await t.page.evaluate(async () => (await (await import('/lib/db.js')).getPaper('net')).notes)) === 'typed in a tunnel', JSON.stringify(off));
  await t.page.setOfflineMode(false);
  t.drive.state.fault = null;
  const sent = await until(() => t.drive.live().find((f) => /^changes-/.test(f.name)), { timeout: 30000 });
  const change = sent ? JSON.parse(sent.data.toString()) : null;
  check('phone: back online, the edit is sent without anyone asking', change?.papers?.[0]?.notes === 'typed in a tunnel' && change.papers[0].starred === true, sent ? sent.name : 'no change file');
  await t.close();
}

// --- 6. a new version is published -------------------------------------------------------------------
{
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papershelf-adv-app-'));
  process.on('exit', () => { try { fs.rmSync(appDir, { recursive: true, force: true }); } catch {} });
  fs.cpSync(EXT, appDir, { recursive: true });
  const t = await phoneWith({ 'library.json': index([record({ id: 'v', title: 'Version test' })]) }, { appDir });
  await t.synced();
  // 127.0.0.1 counts as a place where the page registers its service worker.
  const controlled = await until(() => t.page.evaluate(() => !!navigator.serviceWorker.controller), { timeout: 20000 });
  check('phone: the service worker takes over the page', !!controlled);
  fs.appendFileSync(path.join(appDir, 'm', 'app.js'), '\nwindow.__version = 2;\n');
  fs.appendFileSync(path.join(appDir, 'lib', 'util.js'), '\nexport const ADDED_IN_V2 = true;\n');
  await t.page.reload();
  await t.page.waitForSelector('#welcome');
  await sleep(500);
  check('phone: after an update on the server, one reload runs the new files', (await t.page.evaluate(() => window.__version)) === 2 && !t.errors.length, t.errors[0] || 'old m/app.js still served');
  // Without a network the page still opens, and with the newest files it has seen.
  await t.page.setOfflineMode(true);
  await t.page.reload().catch(() => {});
  const up = await within(t.page.waitForSelector('.row', { timeout: 15000 }).then(() => true, () => false), 16000, false);
  check('phone: offline, the page opens from what it kept, in the new version', up && (await t.page.evaluate(() => window.__version)) === 2 && !t.errors.length, t.errors[0] || `opened: ${up}`);
  await t.page.setOfflineMode(false);
  await t.close();
}

await browser.close().catch(() => {});
finish();
