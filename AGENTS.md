# AGENTS.md: setting up Papershelf for your user

You are a coding agent helping a person install Papershelf, a Chrome extension for saving
and reading research papers (see README.md for what it does). Work from the repository
root. Paths below are relative to it.

**Before doing anything:**

- Ask the user which optional phases they want: 2 (Google Drive sync), 3 (phone page,
  needs 2), 4 (Ask tab, macOS only). Phase 1 is always done. Phase 5 is for people
  changing the code.
- Never type, ask for, or store the user's passwords, and never complete Google sign-ins,
  consent screens or 2-step prompts for them. Those are **human** steps: tell the user
  exactly what to click and wait for them to confirm.
- **agent** steps you run yourself; **human** steps the user does. If you can control a
  browser, you may drive the Google Cloud and Firebase consoles, but only with the user's
  approval and only once they are signed in.

Fixed values you will need:

- Extension ID (fixed by the `key` in `papershelf/manifest.json`): `kcajdahfdkanakhimcoclllbdkmmdfgf`
- Its Google redirect URI: `https://kcajdahfdkanakhimcoclllbdkmmdfgf.chromiumapp.org/`

## Phase 0: prerequisites

| Step | Who | Action | Verify |
| --- | --- | --- | --- |
| 0.1 | agent | macOS: `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --version`; Linux: `google-chrome --version`. Or ask the user to open `chrome://version`. | Version 123 or newer (`minimum_chrome_version` in the manifest). |
| 0.2 | agent | Only for phases 3, 4, 5: `node --version` | Node.js is installed (developed on Node 22). If missing, ask the user before installing it. |
| 0.3 | agent | Only for phase 4: `uname -s` and `claude --version` | `Darwin`, and Claude Code prints a version. If `claude` is missing, the user installs it from https://claude.com/claude-code and runs `claude` once to sign in (**human**). |

## Phase 1: core install (required)

| Step | Who | Action | Verify |
| --- | --- | --- | --- |
| 1.1 | agent | Clone the repository if it is not already on disk, and note the absolute path of its `papershelf/` folder. | `papershelf/manifest.json` exists. |
| 1.2 | human | Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, choose the `papershelf/` folder from 1.1. Pin the icon (puzzle-piece menu). | The card shows **Papershelf** with ID `kcajdahfdkanakhimcoclllbdkmmdfgf` and no errors. |
| 1.3 | agent | Optional: create the papers folder, e.g. `mkdir -p ~/Documents/Papers`. | Folder exists. It must not be `Documents`, `Desktop` or `Downloads` itself. |
| 1.4 | human | In the library tab that opened (or `Alt+L`), click **Choose folder…**, pick the folder, allow access. | The library shows the folder instead of the **Choose folder…** prompt. |
| 1.5 | human | Open an arXiv abstract page (e.g. https://arxiv.org/abs/1706.03762) and click the Papershelf icon or press `Alt+S`. | Agent: `ls <papers folder>` shows a PDF named like `Vaswani et al. 2017 - Attention Is All You Need.pdf` and a `library.json`. |

Tell the user: after a Chrome restart the library shows **Reconnect**; choosing **Allow on
every visit** stops Chrome asking.

## Phase 2: Google Drive sync (optional)

The user creates their own Google OAuth client; Papershelf ships without one. All console
steps are **human** (or browser-driving agent with approval).

| Step | Who | Action | Verify |
| --- | --- | --- | --- |
| 2.1 | human | https://console.cloud.google.com/: create or select a project. Note its project ID. | Project selected in the console header. |
| 2.2 | human | APIs & Services → Library → **Google Drive API** → **Enable**. | API page shows "API enabled". |
| 2.3 | human | **Google Auth platform** → Get started: app name (e.g. Papershelf), support email; **Audience: External**; contact email; accept the policy. Then **Audience** → **Test users** → add the user's own Google account. | Audience page shows status **Testing** and the account under Test users. |
| 2.4 | human | Google Auth platform → **Clients** → **Create client** → type **Web application**. Under **Authorized redirect URIs** add exactly `https://kcajdahfdkanakhimcoclllbdkmmdfgf.chromiumapp.org/` (with the trailing slash). Create. | A client ID ending in `.apps.googleusercontent.com` is shown. The client secret is not needed; do not save it anywhere. |
| 2.5 | agent | Ask the user to paste the client ID. Set it in `papershelf/config.js`: `export const GOOGLE_CLIENT_ID = '<client id>';` Then, if this is a git clone, run `git update-index --skip-worktree papershelf/config.js`. | `grep GOOGLE_CLIENT_ID papershelf/config.js` shows the ID; `git status` does not list `config.js`. |
| 2.6 | human | `chrome://extensions` → Papershelf → reload (circular arrow). In the library click **Set up…** (or **Sync with your phone…** in the sidebar), then **Connect Google Drive**; click **Finish update** first if it is offered. Choose the account in the Google tab and allow. | The sidebar shows **Uploading PDFs: n of m** or **Syncing…**, then **Synced …**. In Google Drive a folder `Papershelf` holds `library.json` and the PDFs. |

Tell the user: while the app is in **Testing**, Google asks for approval again about every
7 days (one click on **Sign in** in the library). **Publish app** on the Audience page
removes that and lets any Google account sign in to their copy; each account would still
only reach its own Drive. Leave it in Testing unless the user asks.

## Phase 3: phone page on Firebase Hosting (optional, needs phase 2)

| Step | Who | Action | Verify |
| --- | --- | --- | --- |
| 3.1 | human | https://console.firebase.google.com/ → **Add project** → choose the Google Cloud project from 2.1 (Analytics not needed). Open **Hosting** → **Get started** (skip the CLI steps it lists; `firebase.json` already exists). | The project appears in the Firebase console with Hosting enabled. |
| 3.2 | agent | `cp .firebaserc.example .firebaserc` and replace `your-firebase-project-id` with the project ID. | `cat .firebaserc` shows the ID. `.firebaserc` is gitignored; never commit it. |
| 3.3 | human | `npx firebase-tools@latest login` (opens a Google sign-in in the browser). The agent may start the command; the user completes the sign-in. | `npx firebase-tools@latest projects:list` lists the project. |
| 3.4 | agent | `npx firebase-tools@latest deploy --only hosting` | Output ends with "Deploy complete!" and a **Hosting URL**, usually `https://<project-id>.web.app`. `curl -sI <Hosting URL>` returns 200 and an `x-robots-tag: noindex, nofollow` header. |
| 3.5 | human | On the client from 2.4 add **Authorized JavaScript origin** `https://<project-id>.web.app` (no slash) and **Authorized redirect URI** `https://<project-id>.web.app/` (with slash). Use the Hosting URL from 3.4 if it differs. Save. | Both entries listed on the client. Changes can take a few minutes to apply. |
| 3.6 | agent | Optional: set `export const PHONE_URL = 'https://<project-id>.web.app/';` in `papershelf/config.js` (the library's sync dialog then shows it), and deploy again as in 3.4. | `grep PHONE_URL papershelf/config.js`. |
| 3.7 | human | Verify the sign-in gate: open the URL in a private window. Then sign in with the user's own account (on the phone: tap **Sign in with Google**). Optionally try an account that is not a test user. | Private window: only the app and a sign-in button, no papers. Own account: the library appears. Other account: Google refuses (access blocked / not a test user). |

Explain to the user: the hosted page holds the app only; papers live in their own Drive,
and only accounts allowed on their Google Auth platform can sign in. The client ID in
`config.js` is deployed with the page; it is an identifier, not a secret. More in
[docs/sync.md](docs/sync.md).

## Phase 4: Ask tab (optional, macOS only)

| Step | Who | Action | Verify |
| --- | --- | --- | --- |
| 4.1 | agent | `node host/install.mjs`; add `--papers <folder>` if the papers folder is not `~/Documents/Papers`. Other flags: `--claude <path>` (claude binary not found), `--target-dir <dir>` (another Chromium browser's `NativeMessagingHosts` folder), `--uninstall` (remove the registration; conversations are kept). | Prints the Claude Code path and version, model, papers folder. `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.papershelf.ask.json` exists and its `allowed_origins` is `chrome-extension://kcajdahfdkanakhimcoclllbdkmmdfgf/`. |
| 4.2 | human | Reload the extension at `chrome://extensions` (or click **Finish update** in the Ask tab), open a paper from the library, open the **Ask** tab in the side panel, ask a question. | An answer appears. `<papers folder>/Chats/<paper name>.md` now exists. |

If the Ask tab reports Claude Code is not signed in, the user runs `claude` in a terminal
and signs in (**human**). Rerun 4.1 after moving the repository or reinstalling Node.
Where Ask keeps its data: [docs/ask.md](docs/ask.md).

## Phase 5: tests (for code changes)

Needs Node and Google Chrome at `/Applications/Google Chrome.app` (set `CHROME=<path to
binary>` otherwise), plus network access.

| Step | Who | Action | Verify |
| --- | --- | --- | --- |
| 5.1 | agent | `cd tests && npm install && npm test` (about ten minutes; downloads two arXiv PDFs into `tests/.out/fixtures` first). | Ends with "All suites passed". |
| 5.2 | agent | One or more suites: `cd tests && node run.mjs <suite> [<suite>...]`, e.g. `node run.mjs unit-merge e2e-ui`. Suite names are the `tests/*.mjs` files listed in `tests/run.mjs`. | Same summary line. |

To try the phone page with no Google account: `node tests/serve-phone.mjs`, then open
`http://localhost:8377/__setup`.

## Working on the code

- `papershelf/`: the extension and the phone page (`index.html`, `m/`), plain JavaScript
  modules, no build step. `lib/` is shared code, `library/`, `reader/`, `popup/`,
  `offscreen/` are extension pages, `background.js` the service worker, `third_party/`
  vendored PDF.js, KaTeX and DOMPurify. `config.js` holds the per-user settings.
- `host/`: `install.mjs` registers `ask-host.mjs`, the native-messaging helper for Ask.
- `tests/`: suites; `run.mjs` runs them.
- `firebase.json`: what is deployed for the phone page (`papershelf/` minus extension-only files).
- After editing extension code, reload it at `chrome://extensions` (circular arrow on the
  Papershelf card) and reload open library/reader tabs. Manifest changes need the reload too.
  The phone page needs a redeploy (phase 3.4).
- `papershelf/config.js` is committed with empty values. Keep the user's values out of
  commits with `git update-index --skip-worktree papershelf/config.js` (undo with
  `--no-skip-worktree` before pulling a change to that file).
- Never commit a real client ID, `.firebaserc`, or any papers, PDFs, `library.json` or
  `Chats/`.
