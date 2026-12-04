// Shared by the adversarial suites (adv-*.mjs).
//
//   check(name, cond)            an attack the app must withstand; failing fails the suite
//   finding(id, name, cond)      an attack that is known to succeed (see ADVERSARIAL.md).
//                                Printed as OPEN and does not fail the suite, so the suite
//                                stays usable as a regression test; ADV_STRICT=1 makes
//                                open findings fail too.
import http from 'node:http';

let failures = 0;
const open = [];

export function check(name, cond, detail = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && detail ? `  — ${detail}` : ''}`);
  if (!cond) failures++;
  return !!cond;
}

export function finding(id, name, cond, detail = '') {
  if (cond) { console.log(`PASS  [${id}] ${name}  (listed as open: update ADVERSARIAL.md)`); return true; }
  console.log(`OPEN  [${id}] ${name}${detail ? `  — ${detail}` : ''}`);
  open.push(id);
  return false;
}

export function finish() {
  const strict = process.env.ADV_STRICT === '1';
  const ids = [...new Set(open)];
  console.log(`\n${failures ? `${failures} FAILED` : 'ALL PASSED'}${ids.length ? `, ${ids.length} open finding(s): ${ids.join(', ')}` : ''}`);
  process.exit(failures || (strict && ids.length) ? 1 : 0);
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function until(fn, { timeout = 15000, every = 150 } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    let v = null;
    try { v = await fn(); } catch {}
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(every);
  }
}

/** Resolves with the promise's value, or with `late` after `ms`. */
export const within = (promise, ms, late = '__timeout__') => Promise.race([promise, sleep(ms).then(() => late)]);

/** A seeded random source, so every run attacks with the same inputs. */
export function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  next.int = (n) => Math.floor(next() * n);
  next.pick = (list) => list[next.int(list.length)];
  return next;
}

/** A local server playing some other site. handler(req, res, url). → { origin, hits, close } */
export function serve(handler) {
  const hits = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    hits.push(`${req.method} ${url.pathname}${url.search}`);
    handler(req, res, url);
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    origin: `http://127.0.0.1:${server.address().port}`,
    hits,
    close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
  })));
}
