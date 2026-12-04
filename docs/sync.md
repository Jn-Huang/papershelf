# Sync with Google Drive and your phone

Both parts are optional. Papershelf ships without a Google client ID: you create your own, so the sign-in and the data are entirely yours. The exact console steps, with values to check at each one, are in [AGENTS.md](../AGENTS.md) (phase 2 for Drive, phase 3 for the phone page). A coding agent can walk you through them.

## Google Drive sync

What you need: a Google account and a Google Cloud project with the Google Drive API enabled, a Google Auth platform app (audience External, your account as a test user), and a **Web application** client whose authorized redirect URI is:

```
https://kcajdahfdkanakhimcoclllbdkmmdfgf.chromiumapp.org/
```

Put the client ID in `papershelf/config.js` as `GOOGLE_CLIENT_ID`. It is an identifier, not a secret; the client secret Google shows is not used. Reload the extension, then in the library click **Set up…** (or **Sync with your phone…**) and **Connect Google Drive**. The first sync uploads every PDF; it can be interrupted and continues where it stopped.

While the app is in **Testing**, Google asks you to approve again about every 7 days (one click on **Sign in** in the library). **Publish app** on the Audience page removes this. It changes which Google accounts may sign in, not who can see your papers.

### How it works

The computer is the hub: it keeps every PDF, merges changes from phones, and rewrites the index. The Drive folder `Papershelf` holds:

| File | Written by | What it is |
| --- | --- | --- |
| `library.json` | the computer | The whole library: papers, folders, tags, notes, highlights |
| one PDF per paper | the computer (and a phone, for papers saved there) | The papers |
| `changes-<device>.json` | each phone or tablet | Its edits not yet in `library.json` |

**Conflicts.** When two devices change the same paper before they sync, nothing is dropped: each field keeps its latest edit, and highlights are combined one by one.

**When it syncs.** The computer syncs while the library or a reader tab is open, and right after a one-click save. The phone syncs while its page is open. Google's permission lasts about an hour and is renewed without asking while you stay signed in to Google. When Google wants you back, the library shows **Sign in**, and changes made meanwhile are sent afterwards.

**What it can see.** Papershelf asks only for `drive.file` access: the files it created itself, nothing else in your Drive.

## Phone page

Chrome on a phone cannot run extensions, so the phone uses a web version of the library and reader (`papershelf/index.html`), hosted on your own Firebase Hosting project. `firebase.json` deploys the `papershelf/` folder minus the extension-only files.

What you need: Drive sync set up, Node.js, and a Firebase project (add Firebase to the same Google Cloud project). In short: copy `.firebaserc.example` to `.firebaserc` with your project ID, run `npx firebase-tools@latest login` and then `npx firebase-tools@latest deploy --only hosting`, and add the page's origin and address to your client as an authorized JavaScript origin and redirect URI. Optionally set `PHONE_URL` in `config.js` so the library's sync dialog shows the address (deploy again after changing `config.js`). On the phone, open the address and tap **Sign in with Google**.

**On the phone you can** browse and search (titles, authors, tags, notes, abstracts, highlights), read, highlight, set status, stars, tags, folders and notes, and keep papers for offline reading. You can add papers: an arXiv link or a PDF from the phone is saved completely; any other link is saved as a link, and the computer fetches its details and PDF the next time Papershelf is open there. Full-text search inside PDFs and deleting papers are computer-only.

**Who can get in.** The hosted page holds the app only, no papers. Without a Google sign-in it shows a sign-in button and nothing else. Google accepts only the accounts your Google Auth platform allows; while the app is in Testing, that is your test users. Whoever signs in reads their own Drive, so your papers are reachable only with your Google account. The page is served with `noindex`.

**Where data lives.** Each phone keeps the library index and the PDFs opened there in its browser storage. Nothing is stored anywhere else.

To try the phone page without a Google account, run `node tests/serve-phone.mjs` and open `http://localhost:8377/__setup`. It uses a stand-in Drive with two papers.
