# Adversarial testing, round 1

One round of attacks on Papershelf, written as automated tests in `tests/adv-*.mjs`.
They use the same harness and stand-ins as the other suites (headless Chrome with a fresh
profile, a papers folder in the browser's private file system, `mock-drive.mjs`,
`fake-claude.mjs`) plus local servers that play hostile sites. No real account, papers
folder, Drive or Claude is involved.

```
cd tests && npm install
node run.mjs adv                  # all seven suites, about 15 minutes
node run.mjs adv-merge adv-host   # some of them
ADV_STRICT=1 node run.mjs adv     # open findings fail their suite too
```

`node run.mjs` without arguments runs the default suites as before. In an adversarial
suite `PASS`/`FAIL` are attacks the app must withstand; `OPEN [F-nn]` is a finding listed
below that is not fixed yet (it does not fail the suite unless `ADV_STRICT=1`).

Severity: **critical** script execution, data loss, sandbox escape · **high** corruption
or an unrecoverable state · **medium** crash or hang with a way back · **low** cosmetic or
needs an attacker who already has more access than the attack gives.

## Result

21 findings: 2 critical and 2 high, all four fixed; 9 medium, all fixed; 8 low (open).

## What was attacked

| Suite | Attacks |
| --- | --- |
| `adv-render` | arXiv HTML reading view (`lib/arxivhtml.js`): scripts, event handlers, `javascript:`/`data:` addresses, SVG and MathML tricks, style and form injection, broken and oversized documents, slow regular expressions. Markdown in the Ask panel (`lib/mdlite.js`): 3000 seeded random mixes, large inputs, TeX that tries to run commands or load files. |
| `adv-merge` | `lib/merge.js`: 400 seeded random three-device histories checked for order independence, convergence and "nothing disappears without a tombstone"; delete against edit; wrong-typed libraries; clock skew; file-name repointing. |
| `adv-data` | The extension's own data: damaged and hostile `library.json`, planted file names, files that are not PDFs (empty, cut, encrypted, 300 MB when inflated), the same PDF saved three times at once, two tabs writing, future-dated stamps, awkward file names, the folder deleted behind the app, a 5000-paper library. |
| `adv-sync` | The Mac's side of Drive sync: each of the 13 requests of a first sync answered with 401, 403, 404, 429 or 500 in turn, a request that never answers, an upload whose answer was lost, unreadable and wrong-typed change files, an unreadable index, two index files. |
| `adv-save` | One-click save: lying meta tags, pages that replace the document properties the scraper reads, PDF links to 13 things that are not PDFs (other schemes, redirects, errors, cut-off answers), PDFs under the wrong content type, another site's PDF behind a cookie, two tabs saving one paper, a download that never ends. |
| `adv-phone` | The phone page against a hostile Drive: record fields that are objects, `javascript:` links, wrong shapes, an unreadable index, Drive failing and coming back, service-worker update and offline start. |
| `adv-host` | The Ask helper and installer: malformed, split, oversized and out-of-order messages, paper ids and file names that point outside its folders, questions and paper details made of command-line options, paper text that closes the prompt's paper block, damaged `chat.json`/`meta.json`, eleven kinds of misbehaving `claude`, questions from two tabs at once, the tab closing mid-answer, installing from and into folders named with quotes and `$( )`. |

## Findings

Reproduce any of them with `cd tests && node run.mjs <suite>`; for a fixed one, check out
the commit before the fix.

### Fixed

| Id | Severity | What happened | Root cause | Fix | Suite |
| --- | --- | --- | --- | --- | --- |
| F-01 | critical | A paper record in Drive (or in a `library.json` put in the papers folder) whose title or other text field is an object such as `{"innerHTML": "<img onerror=…>"}` ran script on the phone page and injected markup in the extension. Records of the wrong type also crashed the library and phone views, stopped sync, and a planted file name with path pieces could reach files that are not the library's PDFs. | `h()` in `lib/util.js:8-23` treats a plain object in second position as element properties; nothing checked the shape of records read from outside (`lib/sync.js` `parseLibrary`, `lib/files.js` `importIndex`). | `5ee43fe`: `sanitizeLibrary` in `lib/merge.js` brings every record read from `library.json` or Drive to its expected types before it is merged, stored or shown. | `adv-phone`, `adv-data`, `adv-merge` |
| F-02 | critical | A record whose `url` is `javascript:…` became the **Source** link on the phone page (which has no content security policy): one tap ran the script with access to the Drive token. | `m/app.js:375` used `p.url` as `href` unchecked. | `63f8685`: only an http(s) address becomes a link. (`sanitizeLibrary` also drops such addresses.) | `adv-phone` |
| F-03 | medium | An arXiv HTML page with a framed box whose `transform` holds a long run of spaces froze the reader tab for a long time (reload recovered). | `lib/arxivhtml.js`, in `tidy`: `/matrix\((?:\s*[-\d.e]+[\s,]+){5}…/` backtracks exponentially. | `6ccb458`: the text inside `matrix( )` is split on spaces and commas and the sixth number taken. | `adv-render` |
| F-04 | medium | An SVG attribute with tens of thousands of unclosed `url(` took quadratic time (several seconds for one attribute). | `localUrlRefs` in `lib/arxivhtml.js`. | `73325fa`: an attribute longer than 4 KB is dropped before its `url(` are looked for. | `adv-render` |
| F-05 | high | After a device with a clock set ahead (or a hostile change file) stamped a field, a highlight or a folder with a future time, later edits on this device were silently undone at the next sync, until that time arrived. | `stampChanges`, `putFolder`, `deleteFolder` in `lib/db.js` stamped edits with `Date.now()` even when the stamp being replaced was later. | `485e68f`: an edit is stamped after any later-dated stamp it replaces. | `adv-data`, `adv-sync` |
| F-06 | medium | If the papers folder was deleted or moved while Chrome kept its permission, the library started with an unhandled `NotFoundError`, automatic sync never started, and the sidebar still showed the folder as connected. Papers already in the library were not lost. | `init()` in `library/library.js` awaited `files.syncIfPossible()` without a catch; `folderStatus` did not probe the handle. | `6af7b18`: `folderStatus` reads the folder and reports `missing`; the library then says the folder cannot be found and offers **Choose folder…**; `init` catches. | `adv-data` |
| F-07 | medium | A paper's `fileName` was merged like any other field, so a copy from Drive could point a paper at another PDF of this device, or clear the name: the paper was then downloaded again under a new name and the first file stayed behind unlisted. Needs write access to the user's Drive folder. | `fileName` is in the merged record (`lib/merge.js`), although the name is a fact about each device's folder. | `22d71d0`: `mergePaper` keeps this device's `fileName` when the PDF is here (`fileLoc` folder or staged); a device without the file merges the name as before. | `adv-merge`, `adv-sync` |
| F-10 | medium | Phone page, first visit: if getting the library failed, the first screen stayed on "Getting your library…" with no message and no retry (reload recovered). | `refreshSync()` in `m/app.js` redrew the header only, not the welcome screen. | `35f1db9`: `refreshSync()` redraws the welcome screen too, which shows the error and **Try again**. | `adv-phone` |
| F-11 | medium | A Drive request that never answered left sync "Syncing…" for good: the tab held the sync lock, and other tabs skipped. Closing that tab recovered. | `request()` in `lib/drive.js` had no time limit. | `f9aa16d`: Drive must start answering within 15 s (plus the time the request body takes to send at 64 KB/s), else the try counts as failed; the body of the answer has no limit. | `adv-sync` |
| F-14 | medium | If `library.json` in Drive was unreadable (cut off, empty, another kind of file), every sync failed with a JSON error until the file was removed in Drive by hand. Nothing local was lost. Drive's own uploads are atomic, so this needs a damaged or planted file. | Index read in `lib/sync.js` had no fallback. | `4ff9cf8`: the Mac, which owns the index, renames the unreadable file to `library (unreadable <time>).json` (kept, not deleted) and writes a new index from its library and the change files. A phone still reports the error until the Mac has done so. | `adv-sync` |
| F-18 | high | The same paper saved from two tabs at the same moment gave two records that share one PDF file; deleting either record removed the other's PDF. | `finalize` in `lib/ingest.js`: duplicate check, file-name choice and record write were not atomic across concurrent saves (`background.js:80` only guards one tab). | `e40e95b`: the final step runs under a lock and looks for the duplicate again inside it. | `adv-save` |
| F-19 | medium | Paper text or a title containing `</paper_text>` ended the paper block in the instructions given to the model; what followed read as instructions, not as paper content. The model has at most the Read tool and its answer is shown as sanitized Markdown, so the effect was a misled answer, not a leak. | `systemPrompt` in `host/ask-host.mjs` inserted `text` and metadata unescaped. | `9335da0`: `<paper_text` and `</paper_text` in the text and details lose their `<`, and each detail is put on one line. | `adv-host` |
| F-21 | medium | When `claude` exited without reading its input (for example a start-up failure) and the prompt was longer than the pipe buffer, the helper died with an unhandled `EPIPE` and the Ask panel lost its connection instead of showing the error. | `host/ask-host.mjs` `runClaude`: no error handler on `child.stdin`. | `fd8319c`: the write error is ignored; the `close` handler reports the failed answer. | `adv-host` |

### Open

| Id | Severity | What happens | Root cause | Proposed fix | Suite |
| --- | --- | --- | --- | --- | --- |
| F-08 | low | A generated file name cut at 140 characters can end in half of a surrogate pair. | `fileNameFor`, `lib/meta.js:280`: `slice(0, 140)` counts UTF-16 units. | Cut by code point. | `adv-data` |
| F-12 | low | Direction-override characters in a title are kept in the file name (a name ending in `fdp.exe` after the override displays reversed). The name always ends in `.pdf`. | `fileNameFor`, `lib/meta.js:276`. | Strip U+202A–202E and U+2066–2069. | `adv-data` |
| F-15 | low | A second `library.json` in the Drive folder is never read: papers that exist only in it stay invisible. | `ctx.files.find` in `lib/sync.js:100` takes the first. | Merge every file of that name, then trash the extras. | `adv-sync` |
| F-16 | low | The PDF address a page names is kept in the record whatever its scheme (`javascript:`, `data:`, `file:`). It is not shown anywhere and is dropped at the next read from disk or Drive. | `lib/ingest.js:99,121`. | Accept only http(s) for `pdfUrl`. | `adv-save` |
| F-17 | low | The PDF link from a page's meta tags is fetched with the user's cookies for whatever site it names, including localhost. The result only ever lands in the user's own library. By design for publishers that serve PDFs from another host. | `downloadPdf`, `lib/ingest.js:17`. | None proposed; noted so the trade-off is on record. | `adv-save` |
| F-20 | low | A `chat.json` or `meta.json` with valid JSON of the wrong shape (for example `null`) makes Ask fail for that paper until the file is removed. The helper writes these files atomically, so this needs something else to damage them. | `loadChat`/`loadMeta`, `host/ask-host.mjs:87,89`. | Treat a wrong shape like a missing file (and keep the damaged one aside). | `adv-host` |
| F-22 | low | A `claude` that prints the JSON line `null` crashes the helper. Not something the real program prints. | `onLine`, `host/ask-host.mjs:260`. | `if (!ev \|\| typeof ev !== 'object') return;` | `adv-host` |
| F-23 | low | A `claude` that ignores SIGTERM keeps the question "stopping" forever and keeps running after the tab closes. | `stop()` at `host/ask-host.mjs:255` and the `end` handler at `:75`. | Follow SIGTERM with SIGKILL after a few seconds and on exit. | `adv-host` |

Ids F-09 and F-13 were leads that did not reproduce (the same PDF imported three times at
once, a 5000-paper library); they remain in `adv-data` as ordinary checks.

## Not tested, and why

- **Storage quota running out** (extension and phone page): Chrome's quota override over
  the debugging protocol had no effect on the pages under test, so no deterministic test.
- **The real folder picker and a real disk**: the papers folder is played by the browser's
  private file system. Permission prompts, disk-full, read-only volumes, case-insensitive
  name clashes and a write interrupted by power loss are not covered.
- **Real Google sign-in and Drive**: only the stand-in. Real rate limits, resumable-upload
  session expiry and consent screens are not covered.
- **The real Claude Code**: only stand-ins, so whether its Read tool is confined to the
  paper's folder (which decides how much F-19 matters) was not verified.
- **A never-ending or multi-gigabyte download body filling memory**: the endless download
  is tested at one byte per second only; a fast endless body was left out to keep the run
  safe for the machine.
- **Other browsers and Chrome versions**, and the keyboard shortcut and popup paths of
  saving (the suite sends the same message the popup sends).
