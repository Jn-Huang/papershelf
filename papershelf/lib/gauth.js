// Signing in to Google for Drive access.
//
// Both the extension and the phone page are "public" apps with no server, so they use
// Google's browser flow: the user approves once, Google hands back an access token that
// lasts about an hour, and a new one is fetched silently while the Google session lasts.
//  - Extension: chrome.identity.launchWebAuthFlow (a small Google window, or none).
//  - Phone page: a full-page trip to Google and back; popups are unreliable on phones.
//
// Only an opaque account number is remembered (to renew for the same account when
// several are signed in); the token itself lives in this browser's private storage.

import { IS_EXT, appUrl } from './env.js';
import { kvGet, kvSet, kvDel } from './db.js';
import { GOOGLE_CLIENT_ID } from '../config.js';

const SCOPE = 'openid https://www.googleapis.com/auth/drive.file';
const DEFAULT_ENDPOINTS = {
  auth: 'https://accounts.google.com/o/oauth2/v2/auth',
  userinfo: 'https://openidconnect.googleapis.com/v1/userinfo',
};
const TOKEN_KEY = 'gtoken';
const EARLY_MS = 90 * 1000; // treat a token as expired a little before Google does

const endpoints = async () => ({ ...DEFAULT_ENDPOINTS, ...((await kvGet('authEndpoints')) || {}) });

export async function clientId() {
  return ((await kvGet('googleClientId')) || GOOGLE_CLIENT_ID || '').trim();
}

/** The address Google sends the user back to. Must be registered for the client ID. */
function redirectUri() {
  if (!IS_EXT) return appUrl('');
  return chrome.identity?.getRedirectURL ? chrome.identity.getRedirectURL() : `https://${chrome.runtime.id}.chromiumapp.org/`;
}

async function authUrl({ prompt, state }) {
  const u = new URL((await endpoints()).auth);
  const params = {
    client_id: await clientId(),
    redirect_uri: redirectUri(),
    response_type: 'token',
    scope: SCOPE,
    include_granted_scopes: 'true',
    state,
  };
  if (prompt) params.prompt = prompt;
  const hint = await kvGet('gsub');
  if (hint && prompt === 'none') params.login_hint = hint;
  u.search = new URLSearchParams(params).toString();
  return u.href;
}

async function storeToken(fragment) {
  const token = fragment.get('access_token');
  const seconds = Number(fragment.get('expires_in')) || 3600;
  await kvSet(TOKEN_KEY, { token, exp: Date.now() + seconds * 1000 });
  await kvSet('gconnected', true);
  if (!(await kvGet('gsub'))) {
    try {
      const res = await fetch((await endpoints()).userinfo, { headers: { Authorization: `Bearer ${token}` } });
      if (res.ok) { const info = await res.json(); if (info.sub) await kvSet('gsub', String(info.sub)); }
    } catch {}
  }
  return token;
}

async function validToken() {
  const t = await kvGet(TOKEN_KEY);
  return t?.token && t.exp - EARLY_MS > Date.now() ? t.token : null;
}

/** True once the user has connected Drive on this device (even if the token has expired since). */
export const wasConnected = async () => !!(await kvGet('gconnected'));

export async function signOut() {
  await kvDel(TOKEN_KEY);
  await kvDel('gconnected');
  await kvDel('gsub');
}

// --- extension ------------------------------------------------------------------

/** 'ok' | 'reload' (the extension must be reloaded to pick up its new permission). */
export function extensionAuthState() {
  if (!IS_EXT) return 'ok';
  return chrome.runtime.getManifest().permissions?.includes('identity') ? 'ok' : 'reload';
}

/**
 * Signing in where the user has to click: Google's page opens in an ordinary tab next to
 * the library, in plain sight. (chrome.identity would open a separate small window that
 * easily ends up hidden behind the browser, and refuses a second attempt while the first
 * is still waiting.) Google sends the answer to the extension's own address, which no
 * site serves; the tab is closed the moment it heads there, and the answer is read from
 * its address.
 */
async function signInTab(url) {
  const target = redirectUri();
  const opener = await chrome.tabs.getCurrent().catch(() => null);
  const tab = await chrome.tabs.create({ url, active: true, ...(opener ? { openerTabId: opener.id, index: opener.index + 1 } : {}) });
  return new Promise((resolve, reject) => {
    let timer = null;
    const finish = (settle, value) => {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      clearTimeout(timer);
      settle(value);
    };
    const onUpdated = (id, change, updated) => {
      if (id !== tab.id) return;
      const at = change.url || updated?.pendingUrl || updated?.url || '';
      if (!at.startsWith(target)) return;
      finish(resolve, at);
      chrome.tabs.remove(id).catch(() => {});
      if (opener) chrome.tabs.update(opener.id, { active: true }).catch(() => {});
    };
    const onRemoved = (id) => { if (id === tab.id) finish(reject, new Error('Sign-in was cancelled.')); };
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    timer = setTimeout(() => finish(reject, new Error('Sign-in was not finished. Try again.')), 10 * 60 * 1000);
  });
}

async function extensionFlow(interactive) {
  if (!chrome.identity?.launchWebAuthFlow) {
    // The offscreen document has no chrome.identity; the service worker does.
    const res = await chrome.runtime.sendMessage({ target: 'background', type: 'google-token' }).catch(() => null);
    return res?.ok ? validToken() : null;
  }
  const state = crypto.randomUUID();
  const url = await authUrl({ prompt: interactive ? 'select_account' : 'none', state });
  let back;
  try {
    back = interactive && chrome.tabs?.create
      ? await signInTab(url)
      // Renewing needs no click, so nothing is shown at all.
      : await chrome.identity.launchWebAuthFlow(interactive
        ? { url, interactive: true }
        : { url, interactive: false, abortOnLoadForNonInteractive: false, timeoutMsForNonInteractive: 15000 });
  } catch (e) {
    if (interactive) throw new Error(/cancel|closed|did not approve/i.test(e?.message || '') ? 'Sign-in was cancelled.' : (e?.message || 'Sign-in failed.'));
    return null;
  }
  const fragment = new URLSearchParams(new URL(back).hash.slice(1));
  if (fragment.get('state') !== state || !fragment.get('access_token')) {
    if (interactive) throw new Error(`Google did not grant access (${fragment.get('error') || 'no token'}).`);
    return null;
  }
  return storeToken(fragment);
}

/** Used by the service worker on behalf of the offscreen document. */
export const renewInBackground = () => extensionFlow(false);

// --- phone page -------------------------------------------------------------------

const STATE_KEY = 'ps-oauth-state';
const SILENT_KEY = 'ps-oauth-silent';

/** Leaves the page for Google. With silent, Google answers at once without showing anything. */
export async function beginRedirect({ silent = false } = {}) {
  const state = crypto.randomUUID();
  sessionStorage.setItem(STATE_KEY, state);
  if (silent) sessionStorage.setItem(SILENT_KEY, String(Date.now()));
  location.assign(await authUrl({ prompt: silent ? 'none' : 'select_account', state }));
  await new Promise(() => {}); // the page is navigating away
}

/**
 * Call when the page loads. Picks up the answer from Google if this load is the way back:
 * null (an ordinary load), {ok: true} or {ok: false, error, silent}.
 */
export async function completeRedirect() {
  const fragment = new URLSearchParams(location.hash.slice(1));
  if (!fragment.has('access_token') && !fragment.has('error')) return null;
  history.replaceState(null, '', location.pathname + location.search); // the token must not stay in the address
  const expected = sessionStorage.getItem(STATE_KEY);
  const silent = !!sessionStorage.getItem(SILENT_KEY) && Date.now() - Number(sessionStorage.getItem(SILENT_KEY)) < 60000;
  sessionStorage.removeItem(STATE_KEY);
  if (!expected || fragment.get('state') !== expected) return { ok: false, error: 'state', silent };
  if (!fragment.get('access_token')) return { ok: false, error: fragment.get('error') || 'unknown', silent };
  await storeToken(fragment);
  return { ok: true };
}

/** A silent renewal is tried at most once every few minutes, so a refusal cannot loop. */
export function maySilentlyRenew() {
  const last = Number(sessionStorage.getItem(SILENT_KEY) || 0);
  return navigator.onLine && Date.now() - last > 5 * 60 * 1000;
}

// --- shared ---------------------------------------------------------------------

/**
 * A valid token, or null. In the extension an expired token is renewed without any
 * window when possible. On the phone page renewal means leaving the page, so that is
 * left to the caller (beginRedirect).
 */
let renewing = null; // several uploads can find the token expired at once: renew once

export async function accessToken({ refresh = false, rejected = null } = {}) {
  // Forget only the token that was actually rejected, not one a parallel request just renewed.
  if (refresh && (!rejected || (await kvGet(TOKEN_KEY))?.token === rejected)) await kvDel(TOKEN_KEY);
  const token = await validToken();
  if (token) return token;
  if (!(await clientId()) || !(await wasConnected())) return null;
  if (!IS_EXT) return null;
  renewing ||= extensionFlow(false).finally(() => { renewing = null; });
  return renewing;
}

/** Interactive sign-in, started by a click. On the phone page this navigates away. */
export async function signIn() {
  if (!(await clientId())) throw new Error('No Google client ID is set yet.');
  if (IS_EXT) return extensionFlow(true);
  return beginRedirect();
}
