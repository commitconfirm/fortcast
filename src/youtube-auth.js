// Google login for the read-only YouTube Music import: the OAuth 2.0 implicit flow, by plain top-level redirect.
// Google refuses the Authorization Code flow with PKCE but no client secret for a web client, and a static site cannot
// keep a secret, so the implicit flow (token returned in the URL fragment) is the only option here. No Google script
// is loaded. The only scope is youtube.readonly.
//
// The access token and its expiry live in this module's memory only: never in any storage API, never logged. The
// OAuth `state` is kept in sessionStorage (this tab) so it survives the redirect; it ends in ".youtube", which says
// which login came back, and it has its own key, so a YouTube login never disturbs a Spotify one (src/auth.js).
// The callback is the same /callback page as Spotify: Spotify answers in the query (?code=), Google in the fragment
// (#access_token=). A share link (#s=...) carries neither OAuth key, so it is never taken for a login. So that no other
// script (the edge-injected analytics beacon) can read the token from the address bar, public/oauth-handoff.js runs
// first in <head>, moves the fragment into a window property and cleans the URL; takeYouTubeCallback reads it from there.

import { log } from './log.js';
import { statesMatch } from './utils.js';

export const YOUTUBE_SCOPE = 'https://www.googleapis.com/auth/youtube.readonly';
export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
export const YOUTUBE_STATE_KEY = 'fortcast_youtube_oauth_state';
/** The name used before the rename to Fortcast: a login started just before a deploy still returns under it. */
export const LEGACY_YOUTUBE_STATE_KEY = 'spotifort_youtube_oauth_state';
/** Where public/oauth-handoff.js (run first in <head>) leaves the fragment it removed from the address bar. */
export const HANDOFF_PROPERTY = '__fortcastOAuthFragment';
const STATE_SUFFIX = '.youtube';
const OAUTH_KEYS = ['access_token', 'error', 'state'];
const TOKEN_PATTERN = /^[A-Za-z0-9._~+/=-]{10,4096}$/;
const DEFAULT_LIFETIME_S = 3600;
const MAX_LIFETIME_S = 24 * 3600;
const EXPIRY_MARGIN_MS = 60 * 1000;

let accessToken = null;
let expiresAt = 0;

/** Messages for a login that came back and could not be used. */
export const LOGIN_MESSAGES = {
  mismatch: 'The YouTube login could not be verified. Please connect again from this page.',
  denied: 'YouTube access was not allowed, so nothing was imported.',
  error: 'Google could not complete the login. Please try again.',
  noToken: 'Google did not return an access token. Please try again.',
  noScope: 'Google did not give permission to view your YouTube account, so nothing was imported.',
};

/** @returns {string} 32 random URL-safe characters */
function randomState() {
  const possible = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let out = '';
  for (const b of bytes) out += possible.charAt(b % possible.length);
  return out;
}

/**
 * @param {unknown} state
 * @returns {boolean} true for a state value made by startYouTubeAuth (it ends in ".youtube")
 */
export function isYouTubeState(state) {
  return typeof state === 'string' && state.length > STATE_SUFFIX.length && state.endsWith(STATE_SUFFIX);
}

/**
 * The Google login URL.
 * @param {{ clientId: string, redirectUri: string, state: string }} p
 * @returns {string}
 */
export function youtubeAuthUrl({ clientId, redirectUri, state }) {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'token',
    scope: YOUTUBE_SCOPE,
    state,
  });
  return `${GOOGLE_AUTH_URL}?${params}`;
}

/**
 * Start the login: store a fresh state for this tab, then send the browser to Google.
 * @param {string} clientId the public Google OAuth client id
 */
export function startYouTubeAuth(clientId) {
  if (!clientId) throw new Error('Missing Google client id');
  if (!globalThis.crypto?.getRandomValues) throw new Error('Please open this site directly in Safari or Chrome. In-app browsers are not supported.');
  const state = `${randomState()}${STATE_SUFFIX}`;
  sessionStorage.setItem(YOUTUBE_STATE_KEY, state);
  log.info('Starting YouTube login');
  const link = document.createElement('a');
  link.href = youtubeAuthUrl({ clientId, redirectUri: `${window.location.origin}/callback`, state });
  link.hidden = true;
  document.body.appendChild(link);
  link.click();
  link.remove();
}

/**
 * Read an OAuth answer from a URL fragment.
 * @param {unknown} hash e.g. location.hash
 * @returns {{ accessToken: string|null, expiresIn: string|null, state: string|null, error: string|null, scope: string|null, tokenType: string|null }|null}
 *   null when the fragment carries none of the OAuth keys (an empty fragment, a share link)
 */
export function parseOAuthFragment(hash) {
  if (typeof hash !== 'string' || hash.length > 8192) return null;
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  if (!OAUTH_KEYS.some((k) => params.has(k))) return null;
  return {
    accessToken: params.get('access_token'),
    expiresIn: params.get('expires_in'),
    state: params.get('state'),
    error: params.get('error'),
    scope: params.get('scope'),
    tokenType: params.get('token_type'),
  };
}

/**
 * Whether a /callback URL is the answer to a YouTube login (not Spotify's ?code= answer, not a share link). Google
 * answers in the fragment; an error that Google might put in the query is recognised by its ".youtube" state. A query
 * with a `code` is always Spotify's, whatever the fragment holds.
 * @param {{ search?: string, hash?: string }} location
 * @returns {boolean}
 */
export function isYouTubeCallback({ search = '', hash = '' } = {}) {
  const query = new URLSearchParams(search);
  if (query.has('code')) return false;
  if (parseOAuthFragment(hash)) return true;
  return isYouTubeState(query.get('state'));
}

/** The fragment public/oauth-handoff.js took from the address bar (read once), else the current one. */
function takeFragment() {
  let handed = null;
  try {
    handed = window[HANDOFF_PROPERTY];
    delete window[HANDOFF_PROPERTY];
  } catch {
    // nothing handed over
  }
  return typeof handed === 'string' ? handed : window.location.hash;
}

/** Seconds of life Google gave the token, clamped to a sane range. */
function lifetimeSeconds(value) {
  const s = Number.parseInt(value ?? '', 10);
  return Number.isFinite(s) && s > 0 ? Math.min(s, MAX_LIFETIME_S) : DEFAULT_LIFETIME_S;
}

/**
 * Finish a YouTube login on /callback. Runs synchronously, before anything else on the page: the fragment (which may
 * hold the token) is read and removed from the address bar at once, then the state is checked.
 * @param {{ now?: number }} [options]
 * @returns {{ ok: true }|{ ok: false, message: string }|null} null when this URL is not a YouTube login answer
 */
export function takeYouTubeCallback({ now = Date.now() } = {}) {
  const { search } = window.location;
  const hash = takeFragment();
  if (!isYouTubeCallback({ search, hash })) return null;
  // The token must not stay in the address bar (history, shared screens): clean the URL before anything else.
  window.history.replaceState(null, document.title, '/');
  const answer = parseOAuthFragment(hash) ?? (() => {
    const q = new URLSearchParams(search);
    return { accessToken: null, expiresIn: null, state: q.get('state'), error: q.get('error'), scope: null, tokenType: null };
  })();

  let storedState = null;
  try {
    storedState = sessionStorage.getItem(YOUTUBE_STATE_KEY) ?? sessionStorage.getItem(LEGACY_YOUTUBE_STATE_KEY);
  } catch {
    // storage blocked: the state cannot match
  }
  // A forged or replayed answer: the stored state stays, so it cannot break a login in progress.
  if (!statesMatch(storedState, answer.state) || !isYouTubeState(answer.state)) {
    log.error('YouTube OAuth state missing or mismatched — rejecting callback');
    return { ok: false, message: LOGIN_MESSAGES.mismatch };
  }
  try {
    sessionStorage.removeItem(YOUTUBE_STATE_KEY);
    sessionStorage.removeItem(LEGACY_YOUTUBE_STATE_KEY);
  } catch {
    // nothing to clear
  }
  if (answer.error) {
    log.error('Google auth error returned'); // a fixed string: the raw value comes from the address bar
    return { ok: false, message: answer.error === 'access_denied' ? LOGIN_MESSAGES.denied : LOGIN_MESSAGES.error };
  }
  if (typeof answer.accessToken !== 'string' || !TOKEN_PATTERN.test(answer.accessToken)) return { ok: false, message: LOGIN_MESSAGES.noToken };
  if (answer.tokenType && answer.tokenType.toLowerCase() !== 'bearer') return { ok: false, message: LOGIN_MESSAGES.noToken };
  if (answer.scope !== null && !answer.scope.split(/\s+/).includes(YOUTUBE_SCOPE)) return { ok: false, message: LOGIN_MESSAGES.noScope };
  accessToken = answer.accessToken;
  expiresAt = now + lifetimeSeconds(answer.expiresIn) * 1000;
  log.info('YouTube access token obtained; expires in', lifetimeSeconds(answer.expiresIn), 'seconds');
  return { ok: true };
}

/**
 * @param {number} [now]
 * @returns {string|null} the in-memory token while it is still good (a minute's margin before Google's expiry)
 */
export function getYouTubeToken(now = Date.now()) {
  if (!accessToken || now >= expiresAt - EXPIRY_MARGIN_MS) return null;
  return accessToken;
}

/** Forget the token and any half-finished YouTube login in this tab. */
export function clearYouTubeAuth() {
  accessToken = null;
  expiresAt = 0;
  try {
    sessionStorage.removeItem(YOUTUBE_STATE_KEY);
    sessionStorage.removeItem(LEGACY_YOUTUBE_STATE_KEY);
  } catch {
    // storage blocked: nothing to clear
  }
}

/**
 * Take back the app's access at Google: POST the in-memory token to Google's revoke endpoint, then forget it. Best
 * effort: it never throws, and the token is dropped from memory whatever the outcome. With no good token in memory (a
 * reload, or the hour is up) nothing is sent. The token goes only to oauth2.googleapis.com, in the request body (never
 * in a URL) and is never logged.
 *
 * Google documents this endpoint as supporting JSONP and form posts but not CORS, so a browser may refuse to let the
 * page read the answer even though the request was sent. That counts as 'unconfirmed', not as a failure.
 * @param {{ fetch?: typeof fetch, now?: number }} [options]
 * @returns {Promise<'revoked'|'failed'|'unconfirmed'|'none'>} 'revoked' (Google answered 2xx), 'failed' (Google answered
 *   with an error), 'unconfirmed' (no readable answer: network or CORS), 'none' (no token, nothing sent)
 */
export async function revokeYouTubeToken({ fetch: fetchFn = (...a) => globalThis.fetch(...a), now = Date.now() } = {}) {
  const token = getYouTubeToken(now);
  accessToken = null;
  expiresAt = 0;
  if (!token) return 'none';
  try {
    const res = await fetchFn(GOOGLE_REVOKE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token }).toString(),
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
    if (res.ok) {
      log.info('YouTube access revoked');
      return 'revoked';
    }
    log.warn('Google did not confirm the revoke, status', res.status);
    return 'failed';
  } catch {
    log.warn('The YouTube revoke gave no readable answer');
    return 'unconfirmed';
  }
}
