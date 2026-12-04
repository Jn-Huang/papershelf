// A stand-in for Google Drive and Google sign-in, for tests. It speaks the small part
// of the Drive v3 API that Papershelf uses, keeps the files in memory, and can also
// serve the app itself (as the phone page) so one origin covers everything.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.wasm': 'application/wasm', '.pdf': 'application/pdf', '.webmanifest': 'application/manifest+json',
  '.bcmap': 'application/octet-stream', '.pfb': 'application/octet-stream', '.ttf': 'font/ttf', '.icc': 'application/octet-stream',
};

// appPath is where the app is mounted, e.g. '/papershelf/' to serve it from a sub-folder.
export async function startMockDrive({ appDir = null, appPath = '/', port = 0, host = '127.0.0.1', advertise = null, pages = {}, onWrite = null } = {}) {
  const files = new Map();      // id -> {id, name, mimeType, parents, data, md5Checksum, modifiedTime, trashed}
  const sessions = new Map();   // upload session id -> {id?, meta, mime}
  const tokens = new Set(['test-token']);
  const log = [];               // "METHOD path" of every API request, for assertions
  const missing = [];           // app files that were asked for and do not exist
  const state = { requireInteraction: false, full: false, slowMs: 0, tokenSeconds: 3600 };
  let seq = 0;
  let origin = '';

  const md5 = (buf) => crypto.createHash('md5').update(buf).digest('hex');
  const now = () => new Date().toISOString();
  const view = (f) => ({ id: f.id, name: f.name, mimeType: f.mimeType, size: String(f.data.length), md5Checksum: f.md5Checksum, modifiedTime: f.modifiedTime, trashed: f.trashed });

  function put({ id = null, name, mimeType = 'application/octet-stream', parents = [], data = Buffer.alloc(0) }) {
    const cur = id ? files.get(id) : null;
    const file = cur || { id: `f${++seq}_${crypto.randomBytes(4).toString('hex')}`, name, mimeType, parents, trashed: false };
    if (name && !cur) file.name = name;
    file.data = Buffer.from(data);
    file.md5Checksum = md5(file.data);
    file.modifiedTime = now();
    if (!cur) file.mimeType = mimeType;
    files.set(file.id, file);
    return file;
  }

  function matches(file, q) {
    for (const clause of q.split(/\s+and\s+/)) {
      let m;
      if ((m = clause.match(/^name\s*=\s*'(.*)'$/))) { if (file.name !== m[1].replace(/\\'/g, "'")) return false; }
      else if ((m = clause.match(/^mimeType\s*=\s*'(.*)'$/))) { if (file.mimeType !== m[1]) return false; }
      else if ((m = clause.match(/^'(.*)'\s+in\s+parents$/))) { if (!file.parents.includes(m[1])) return false; }
      else if ((m = clause.match(/^trashed\s*=\s*(true|false)$/))) { if (String(file.trashed) !== m[1]) return false; }
      else throw new Error(`mock drive: unsupported query clause "${clause}"`);
    }
    return true;
  }

  const body = (req) => new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, origin);
    const cors = {
      'Access-Control-Allow-Origin': req.headers.origin || '*',
      'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
      'Access-Control-Allow-Headers': 'authorization,content-type,x-upload-content-type,x-upload-content-length',
      'Access-Control-Expose-Headers': 'Location',
      'Access-Control-Max-Age': '600',
    };
    const send = (status, payload, headers = {}) => {
      const isBuf = Buffer.isBuffer(payload);
      const out = isBuf ? payload : Buffer.from(payload === undefined ? '' : JSON.stringify(payload));
      res.writeHead(status, { ...cors, 'Content-Type': isBuf ? 'application/octet-stream' : 'application/json', 'Content-Length': out.length, 'Cache-Control': 'no-store', ...headers });
      res.end(out);
    };
    const fail = (status, message, reason = 'error') => send(status, { error: { code: status, message, errors: [{ reason }] } });

    try {
      const p = url.pathname;

      // --- sign-in ------------------------------------------------------------------
      if (p === '/o/oauth2/v2/auth') {
        const back = new URL(url.searchParams.get('redirect_uri'));
        const frag = new URLSearchParams({ state: url.searchParams.get('state') || '' });
        if (url.searchParams.get('prompt') === 'none' && state.requireInteraction) {
          frag.set('error', 'interaction_required');
        } else {
          const token = `tok-${crypto.randomBytes(6).toString('hex')}`;
          tokens.add(token);
          frag.set('access_token', token);
          frag.set('token_type', 'Bearer');
          frag.set('expires_in', String(state.tokenSeconds));
        }
        log.push(`AUTH prompt=${url.searchParams.get('prompt') || ''} hint=${url.searchParams.get('login_hint') || ''} scope=${url.searchParams.get('scope')}`);
        back.hash = frag.toString();
        res.writeHead(302, { Location: back.href, 'Cache-Control': 'no-store' });
        res.end();
        return;
      }

      const isApi = p.startsWith('/drive/v3/') || p.startsWith('/upload/') || p === '/userinfo';
      // Extra pages: a string is an HTML page; {type, body} is any other file. Served to
      // every origin, so a second instance can play another site (arXiv's HTML papers).
      if (pages[p]) {
        const page = typeof pages[p] === 'string' ? { type: 'text/html; charset=utf-8', body: pages[p] } : pages[p];
        log.push(`PAGE ${p}`);
        res.writeHead(200, { 'Content-Type': page.type, 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
        res.end(page.body);
        return;
      }
      if (!isApi) {
        // --- the app itself, as a phone would load it -------------------------------
        if (!appDir) { res.writeHead(404); res.end(); return; }
        if (!p.startsWith(appPath)) { missing.push(p); res.writeHead(404); res.end('not found'); return; }
        let rel = decodeURIComponent(p.slice(appPath.length)).replace(/^\/+/, '');
        if (rel === '' || rel.endsWith('/')) rel += 'index.html';
        const file = path.join(appDir, rel);
        if (!file.startsWith(appDir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { missing.push(p); res.writeHead(404); res.end('not found'); return; }
        res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
        fs.createReadStream(file).pipe(res);
        return;
      }

      if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return; }
      log.push(`${req.method} ${p}${url.search}`);
      const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      if (!tokens.has(token)) return fail(401, 'Invalid Credentials', 'authError');
      if (state.slowMs) await new Promise((r) => setTimeout(r, state.slowMs));
      // Fault injection for the adversarial suites: state.fault({method, path, search}) may
      // return {status, message, reason} to refuse this request, or {hang: true} to never answer.
      const fault = state.fault?.({ method: req.method, path: p, search: url.search });
      if (fault?.hang) return;
      if (fault) return fail(fault.status, fault.message || 'Injected failure', fault.reason || 'backendError');

      if (p === '/userinfo') return send(200, { sub: '108000000000000000001' });
      if (p === '/drive/v3/about') {
        const usage = [...files.values()].reduce((n, f) => n + f.data.length, 0);
        return send(200, { user: { displayName: 'Test Reader', emailAddress: 'reader@example.com' }, storageQuota: { limit: String(15 * 2 ** 30), usage: String(usage) } });
      }

      // --- uploads ------------------------------------------------------------------
      let m;
      if ((m = p.match(/^\/upload\/drive\/v3\/files(?:\/([^/]+))?$/)) && (req.method === 'POST' || req.method === 'PATCH')) {
        if (state.full) return fail(403, 'The user\'s Drive storage quota has been exceeded.', 'storageQuotaExceeded');
        const meta = JSON.parse((await body(req)).toString() || '{}');
        if (m[1] && !files.has(m[1])) return fail(404, `File not found: ${m[1]}.`, 'notFound');
        const sid = crypto.randomBytes(8).toString('hex');
        sessions.set(sid, { id: m[1] || null, meta, mime: req.headers['x-upload-content-type'] || 'application/octet-stream' });
        return send(200, undefined, { Location: `${origin}/upload/session/${sid}` });
      }
      if ((m = p.match(/^\/upload\/session\/([^/]+)$/)) && req.method === 'PUT') {
        const s = sessions.get(m[1]);
        if (!s) return fail(404, 'Upload session not found', 'notFound');
        sessions.delete(m[1]);
        const file = put({ id: s.id, name: s.meta.name, mimeType: s.mime, parents: s.meta.parents || [], data: await body(req) });
        onWrite?.(file);
        return send(200, view(file));
      }

      // --- files --------------------------------------------------------------------
      if (p === '/drive/v3/files' && req.method === 'GET') {
        const q = url.searchParams.get('q') || '';
        const all = [...files.values()].filter((f) => matches(f, q));
        const size = Math.min(Number(url.searchParams.get('pageSize')) || 100, state.pageCap || 1000);
        const start = Number(url.searchParams.get('pageToken') || 0);
        const page = all.slice(start, start + size);
        return send(200, { files: page.map(view), ...(start + size < all.length ? { nextPageToken: String(start + size) } : {}) });
      }
      if (p === '/drive/v3/files' && req.method === 'POST') {
        const meta = JSON.parse((await body(req)).toString() || '{}');
        return send(200, view(put({ name: meta.name, mimeType: meta.mimeType, parents: meta.parents || [] })));
      }
      if ((m = p.match(/^\/drive\/v3\/files\/([^/]+)$/))) {
        const file = files.get(m[1]);
        if (!file) return fail(404, `File not found: ${m[1]}.`, 'notFound');
        if (req.method === 'GET') {
          if (url.searchParams.get('alt') === 'media') return send(200, file.data, { 'Content-Type': file.mimeType });
          return send(200, view(file));
        }
        if (req.method === 'PATCH') {
          const meta = JSON.parse((await body(req)).toString() || '{}');
          if (typeof meta.name === 'string') file.name = meta.name;
          if (typeof meta.trashed === 'boolean') file.trashed = meta.trashed;
          file.modifiedTime = now();
          return send(200, view(file));
        }
        if (req.method === 'DELETE') { files.delete(file.id); return send(204); }
      }
      return fail(404, `mock drive: no route for ${req.method} ${p}`);
    } catch (e) {
      console.log('mock drive error:', e);
      send(500, { error: { code: 500, message: String(e?.message || e) } });
    }
  });

  await new Promise((resolve) => server.listen(port, host, resolve));
  origin = advertise || `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${server.address().port}`;

  const live = () => [...files.values()].filter((f) => !f.trashed);
  return {
    origin,
    home: () => `${origin}${appPath}`,
    files, tokens, log, state, missing,
    /** What the app is told to use instead of Google. */
    endpoints: {
      drive: { api: `${origin}/drive/v3`, upload: `${origin}/upload/drive/v3` },
      auth: { auth: `${origin}/o/oauth2/v2/auth`, userinfo: `${origin}/userinfo` },
    },
    live,
    byName: (name) => live().find((f) => f.name === name) || null,
    folder: () => live().find((f) => f.mimeType === 'application/vnd.google-apps.folder') || null,
    json: (name) => { const f = live().find((x) => x.name === name); return f ? JSON.parse(f.data.toString()) : null; },
    /** Creates the Papershelf folder, as the first sync of a Mac would. */
    seedFolder() {
      return live().find((f) => f.mimeType === 'application/vnd.google-apps.folder') || put({ name: 'Papershelf', mimeType: 'application/vnd.google-apps.folder' });
    },
    /** Adds a file to the Papershelf folder, as another device would. */
    add(name, data, mimeType = 'application/json') {
      const folder = live().find((f) => f.mimeType === 'application/vnd.google-apps.folder');
      const existing = live().find((f) => f.name === name && f.parents.includes(folder.id));
      return put({ id: existing?.id, name, mimeType, parents: [folder.id], data: Buffer.isBuffer(data) ? data : Buffer.from(typeof data === 'string' ? data : JSON.stringify(data)) });
    },
    revokeAll() { tokens.clear(); },
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }),
  };
}
