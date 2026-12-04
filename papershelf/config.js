// Settings that are the same on every device. Both are optional: left empty, Papershelf
// works fully from a local folder and sync with Google Drive and the phone stays off.
//
// To turn sync on, fill in your own values (see README, "Sync with Google Drive and
// your phone"). To keep them out of your commits, run once:
//   git update-index --skip-worktree papershelf/config.js

// GOOGLE_CLIENT_ID identifies your copy of Papershelf to Google when you connect
// Google Drive, e.g. '1234567890-abc...xyz.apps.googleusercontent.com'. It is an
// identifier, not a secret: it only works from the addresses registered for it in your
// Google Cloud console.
export const GOOGLE_CLIENT_ID = '';

// The address you serve the phone page from (your own Firebase Hosting site, e.g.
// 'https://your-firebase-project-id.web.app/'), shown in the library so you can open it
// on the phone. Leave empty if you don't use the phone page.
export const PHONE_URL = '';
