// Shared setup: launches the installed Google Chrome headless with the extension loaded.
import puppeteer from 'puppeteer-core';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const EXT = process.env.EXT || path.resolve(here, '../papershelf');
export const OUT = process.env.OUT || path.join(here, '.out');
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

export async function launch() {
  // A throwaway Chrome profile in the system's temp folder. (Under ~/Documents, Chrome's
  // storage has been seen to stop answering, which hangs every database call.)
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'papershelf-test-'));
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    pipe: true,
    enableExtensions: true,
    userDataDir: profile,
    defaultViewport: { width: 1440, height: 900, deviceScaleFactor: 2 },
    args: ['--no-first-run', '--no-default-browser-check'],
  });
  // A suite that dies halfway must not leave its Chrome running: the next suite would
  // be handed the same profile, still holding the previous suite's library.
  process.on('exit', () => {
    try { browser.process()?.kill('SIGKILL'); } catch {}
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  });
  return browser;
}

export function watch(page, label) {
  page.on('console', (m) => {
    if (['error', 'warn'].includes(m.type())) console.log(`[${label}] console.${m.type()}: ${m.text()}`);
  });
  page.on('pageerror', (e) => console.log(`[${label}] PAGE ERROR: ${e.message}`));
  return page;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function shot(page, name) {
  const file = path.join(OUT, `${name}.png`);
  await page.screenshot({ path: file });
  console.log(`screenshot: ${file}`);
}
