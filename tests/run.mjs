// Runs every suite in turn. Each one launches Chrome with a fresh profile.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const env = {
  ...process.env,
  EXT: process.env.EXT || path.resolve(here, '../papershelf'),
  OUT: process.env.OUT || path.join(here, '.out'),
};

// Two public papers used as sample PDFs.
const fixtures = { 'a.pdf': 'https://arxiv.org/pdf/1706.03762', 'b.pdf': 'https://arxiv.org/pdf/1810.04805' };
fs.mkdirSync(path.join(env.OUT, 'fixtures'), { recursive: true });
for (const [name, url] of Object.entries(fixtures)) {
  const file = path.join(env.OUT, 'fixtures', name);
  if (!fs.existsSync(file)) fs.writeFileSync(file, Buffer.from(await (await fetch(url)).arrayBuffer()));
}

// The adversarial suites (see ADVERSARIAL.md) are not part of the default run:
//   node run.mjs adv              all of them
//   node run.mjs adv-merge ...    some of them
// A finding listed as open is printed as OPEN and does not fail its suite; ADV_STRICT=1 makes it fail.
const ADV = ['adv-merge', 'adv-render', 'adv-data', 'adv-sync', 'adv-save', 'adv-phone', 'adv-host'];
const named = process.argv.slice(2).flatMap((name) => (name === 'adv' ? ADV : [name]));

const suites = (named.length ? named : ['unit-merge', 'unit-textmatch', 'article-check', 'e2e-ui', 'e2e-extra', 'e2e-folder', 'e2e-sync', 'e2e-phone', 'e2e-reading', 'unit-ask', 'unit-mdlite', 'unit-papertext', 'e2e-ask']);
let failed = 0;
for (const suite of suites) {
  console.log(`\n=== ${suite}`);
  const res = spawnSync(process.execPath, [path.join(here, `${suite}.mjs`)], { env, stdio: 'inherit' });
  if (res.status !== 0) failed++;
}
console.log(failed ? `\n${failed} suite(s) failed` : '\nAll suites passed');
process.exit(failed ? 1 : 0);
