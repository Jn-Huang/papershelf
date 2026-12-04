// A small Google Drive client: just what sync needs, over fetch.
//
// The app asks for the "drive.file" permission only, so it can see and change the
// files it created itself (the Papershelf folder and what is in it) and nothing else
// in the user's Drive.

export const DRIVE_DEFAULTS = {
  api: 'https://www.googleapis.com/drive/v3',
  upload: 'https://www.googleapis.com/upload/drive/v3',
};

const FOLDER_NAME = 'Papershelf';
const FOLDER_MIME = 'application/vnd.google-apps.folder';

export class DriveAuthError extends Error {
  constructor(message = 'Google Drive needs you to sign in again.') {
    super(message);
    this.name = 'DriveAuthError';
  }
}

class DriveError extends Error {
  constructor(status, message) {
    super(message || `Google Drive answered ${status}.`);
    this.name = 'DriveError';
    this.status = status;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// How long to wait for Drive to start answering, beyond the time the request body may
// take to send at a slow 64 KB/s. Only until the answer starts: a large PDF's body may
// legitimately take much longer to arrive.
const ANSWER_WAIT = 15000;
const SLOW_SEND = 64 * 1024 / 1000; // bytes per ms
const quote = (s) => `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

/**
 * getToken({refresh, rejected}) must return a valid access token or null. It is asked
 * again with refresh: true, and the token Drive rejected, when a request comes back 401.
 */
export function createDrive({ getToken, base = DRIVE_DEFAULTS }) {
  async function request(url, init = {}, { tries = 4 } = {}) {
    let refreshed = false;
    let rejected = null;
    for (let attempt = 0; ; attempt++) {
      const token = await getToken({ refresh: refreshed, rejected });
      if (!token) throw new DriveAuthError();
      let res;
      // A request that never answers would hold the sync lock for good: it counts as a failed try.
      const late = new AbortController();
      const size = init.body?.size ?? init.body?.length ?? 0;
      const timer = setTimeout(() => late.abort(), ANSWER_WAIT + size / SLOW_SEND);
      try {
        const signal = init.signal ? AbortSignal.any([init.signal, late.signal]) : late.signal;
        res = await fetch(url, { ...init, signal, headers: { ...(init.headers || {}), Authorization: `Bearer ${token}` } });
      } catch (e) {
        if (init.signal?.aborted) throw e;
        if (attempt >= tries - 1) throw late.signal.aborted ? new DriveError(0, 'Google Drive did not answer.') : e;
        await sleep(600 * 2 ** attempt);
        continue;
      } finally {
        clearTimeout(timer);
      }
      if (res.status === 401 && !refreshed) { refreshed = true; rejected = token; continue; }
      if (res.status === 401) throw new DriveAuthError();
      if ((res.status === 429 || res.status >= 500 || res.status === 403) && attempt < tries - 1) {
        // 403 is also how Drive reports "too many requests".
        const text = res.status === 403 ? await res.clone().text().catch(() => '') : '';
        if (res.status !== 403 || /rateLimit|userRateLimit/i.test(text)) { await sleep(800 * 2 ** attempt + Math.random() * 400); continue; }
      }
      if (!res.ok) {
        let detail = '';
        try { detail = (await res.json())?.error?.message || ''; } catch {}
        throw new DriveError(res.status, detail ? `Google Drive: ${detail}` : undefined);
      }
      return res;
    }
  }

  const json = async (url, init) => (await request(url, init)).json();

  /** The Papershelf folder in the user's Drive, created on first use. Returns its id. */
  async function ensureFolder() {
    const q = `name = ${quote(FOLDER_NAME)} and mimeType = ${quote(FOLDER_MIME)} and trashed = false`;
    const found = await json(`${base.api}/files?q=${encodeURIComponent(q)}&fields=files(id,name,createdTime)&orderBy=createdTime&spaces=drive`);
    if (found.files?.length) return found.files[0].id;
    const made = await json(`${base.api}/files?fields=id`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: FOLDER_NAME, mimeType: FOLDER_MIME }),
    });
    return made.id;
  }

  /** Every file in the folder: [{id, name, size, md5Checksum, modifiedTime}]. */
  async function list(folderId) {
    const q = `${quote(folderId)} in parents and trashed = false`;
    const out = [];
    let pageToken = '';
    do {
      const page = await json(`${base.api}/files?q=${encodeURIComponent(q)}&pageSize=1000&spaces=drive`
        + `&fields=${encodeURIComponent('nextPageToken,files(id,name,size,md5Checksum,modifiedTime)')}`
        + (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''));
      for (const f of page.files || []) out.push({ ...f, size: Number(f.size || 0) });
      pageToken = page.nextPageToken || '';
    } while (pageToken);
    return out;
  }

  /** onProgress(bytesSoFar) is called as the file arrives, where the browser can stream. */
  async function download(id, { signal, onProgress } = {}) {
    const res = await request(`${base.api}/files/${encodeURIComponent(id)}?alt=media`, { signal });
    if (!onProgress || !res.body?.getReader) return res.arrayBuffer();
    const reader = res.body.getReader();
    const chunks = [];
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      got += value.length;
      onProgress(got);
    }
    const out = new Uint8Array(got);
    let at = 0;
    for (const c of chunks) { out.set(c, at); at += c.length; }
    return out.buffer;
  }

  async function downloadText(id) {
    return (await request(`${base.api}/files/${encodeURIComponent(id)}?alt=media`)).text();
  }

  /**
   * Creates a file in the folder (or replaces the content of `id`). Resumable upload:
   * one request announces the file, the next sends the bytes. Returns {id, name, size, md5Checksum}.
   */
  async function upload({ id = null, folderId = null, name, data, mime = 'application/octet-stream' }) {
    const body = data instanceof Blob ? data : new Blob([data], { type: mime });
    const meta = id ? {} : { name, parents: [folderId] };
    const fields = encodeURIComponent('id,name,size,md5Checksum');
    const start = await request(`${base.upload}/files${id ? `/${encodeURIComponent(id)}` : ''}?uploadType=resumable&fields=${fields}`, {
      method: id ? 'PATCH' : 'POST',
      headers: {
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': mime,
        'X-Upload-Content-Length': String(body.size),
      },
      body: JSON.stringify(meta),
    });
    const session = start.headers.get('Location');
    if (!session) throw new DriveError(0, 'Google Drive did not open an upload session.');
    const done = await request(session, {
      method: 'PUT',
      headers: { 'Content-Type': mime },
      body,
    }, { tries: 2 });
    const file = await done.json();
    return { ...file, size: Number(file.size || body.size) };
  }

  /** Moves the file to the Drive trash (recoverable there for 30 days). */
  async function trash(id) {
    try {
      await request(`${base.api}/files/${encodeURIComponent(id)}?fields=id`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ trashed: true }),
      });
      return true;
    } catch (e) {
      if (e?.status === 404) return true;
      throw e;
    }
  }

  async function rename(id, name) {
    await request(`${base.api}/files/${encodeURIComponent(id)}?fields=id`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
  }

  /** Who is signed in and how much room the Drive has. */
  async function about() {
    return json(`${base.api}/about?fields=${encodeURIComponent('user(displayName,emailAddress),storageQuota(limit,usage)')}`);
  }

  return { ensureFolder, list, download, downloadText, upload, trash, rename, about };
}
