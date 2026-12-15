// Spotify Authorization Code with PKCE (no client secret).
// The access token, and the scopes it was granted, live in this module's memory only and are never written to any
// storage. The PKCE code verifier and the OAuth `state` are kept in sessionStorage (this tab only) so they survive the
// redirect to Spotify and back. A login has a purpose ('library': import the library, read-only scopes; 'playlist':
// make a playlist, `playlist-modify-private` only). The purpose rides inside the `state` value ("<random>.<purpose>"),
// so it needs no storage of its own, and it is only believed after the returned state matched the stored one.
// The Client ID is not stored here: src/store.js is the one place that persists a visitor's own, and callers pass it
// in. When the site ships a Client ID (src/spotify.config.js, see src/core/spotify-client.js) that one is used for
// every login whatever the caller passes, with the same one scope set per login.

import { log } from './log.js';
import { productionRedirectUri } from './core/site.js';
import { sharedSpotifyClientId, SPOTIFY_NOT_OPEN_MESSAGE } from './core/spotify-client.js';
import { AUTH_PURPOSES, purposeFromState, stateWithPurpose, statesMatch } from './utils.js';

export const LIBRARY_SCOPES = 'user-library-read user-top-read user-follow-read';
export const PLAYLIST_SCOPE = 'playlist-modify-private';
const SCOPES_FOR = { library: LIBRARY_SCOPES, playlist: PLAYLIST_SCOPE };
/** The one redirect URI for this page, used for both the authorize request and the token exchange. */
function redirectUri() {
  return import.meta.env.DEV ? 'http://127.0.0.1:9090/callback' : productionRedirectUri(window.location.origin);
}
const AUTH_URL = 'https://accounts.spotify.com/authorize';
const TOKEN_URL = 'https://accounts.spotify.com/api/token';
const VERIFIER_KEY = 'fortcast_pkce_verifier';
const STATE_KEY = 'fortcast_oauth_state';
// The names used before the rename to Fortcast: a login started just before a deploy still returns under them.
const LEGACY_VERIFIER_KEY = 'spotifort_pkce_verifier';
const LEGACY_STATE_KEY = 'spotifort_oauth_state';

/** The stored value under the current name, else under the legacy one. */
function readStored(key, legacyKey) {
  return sessionStorage.getItem(key) ?? sessionStorage.getItem(legacyKey);
}

/** Remove a stored value under both names. */
function removeStored(key, legacyKey) {
  sessionStorage.removeItem(key);
  sessionStorage.removeItem(legacyKey);
}

let accessToken = null;
let grantedScopes = [];

/** Thrown when the browser cannot do the PKCE hashing (some in-app browsers). */
export class CryptoNotSupportedError extends Error {
  constructor() {
    super('Please open this site directly in Safari or Chrome. In-app browsers (iMessage, Instagram, etc.) are not supported.');
    this.name = 'CryptoNotSupportedError';
  }
}

/** @returns {boolean} true when this browser can run the PKCE flow */
export function cryptoAvailable() {
  try {
    return Boolean(globalThis.crypto?.getRandomValues && globalThis.crypto?.subtle?.digest);
  } catch {
    return false;
  }
}

/**
 * Cryptographically random string of URL-safe characters (RFC 7636).
 * @param {number} length
 * @returns {string}
 */
function generateRandomString(length = 64) {
  const possible = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~';
  const randomValues = new Uint8Array(length);
  crypto.getRandomValues(randomValues);
  let result = '';
  for (let i = 0; i < length; i++) result += possible.charAt(randomValues[i] % possible.length);
  return result;
}

/**
 * SHA-256 of an ASCII string. Bytes are built by hand and the buffer passed explicitly for older Safari.
 * @param {string} plain
 * @returns {Promise<ArrayBuffer>}
 */
async function sha256(plain) {
  if (!cryptoAvailable()) throw new CryptoNotSupportedError();
  try {
    const bytes = new Uint8Array(plain.length);
    for (let i = 0; i < plain.length; i++) bytes[i] = plain.charCodeAt(i) & 0xff;
    return await crypto.subtle.digest('SHA-256', bytes.buffer);
  } catch (err) {
    log.error('SHA-256 failed:', err.message);
    throw new CryptoNotSupportedError();
  }
}

/**
 * Base64url without padding (RFC 4648 section 5); manual for Safari compatibility.
 * @param {ArrayBuffer} buffer
 * @returns {string}
 */
function base64urlEncode(buffer) {
  const bytes = new Uint8Array(buffer);
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  let result = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    result += alphabet.charAt(b0 >> 2) + alphabet.charAt(((b0 & 0x03) << 4) | (b1 >> 4));
    if (i + 1 < bytes.length) result += alphabet.charAt(((b1 & 0x0f) << 2) | (b2 >> 6));
    if (i + 2 < bytes.length) result += alphabet.charAt(b2 & 0x3f);
  }
  return result;
}

/**
 * Start the login: store verifier and state for this tab, then send the browser to Spotify.
 * @param {string|null} clientId the visitor's own valid Client ID (the caller validates and stores it first); ignored
 *   when the site ships one
 * @param {'library'|'playlist'} [purpose] decides the scopes asked for; carried back in `state`
 */
export async function startAuth(clientId, purpose = 'library') {
  if (!AUTH_PURPOSES.includes(purpose)) throw new Error(`Unknown login purpose: ${String(purpose)}`);
  const shared = sharedSpotifyClientId();
  if (shared) clientId = shared;
  if (!clientId) throw new Error('Missing Spotify Client ID');
  log.info('Starting Spotify login for', purpose);
  const codeVerifier = generateRandomString(64);
  const state = stateWithPurpose(generateRandomString(32), purpose);
  const codeChallenge = base64urlEncode(await sha256(codeVerifier)); // throws before anything is stored on bad browsers
  sessionStorage.setItem(VERIFIER_KEY, codeVerifier);
  sessionStorage.setItem(STATE_KEY, state);

  const params = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: redirectUri(),
    scope: SCOPES_FOR[purpose],
    code_challenge_method: 'S256',
    code_challenge: codeChallenge,
    state,
  });
  // An anchor click is the most reliable cross-browser redirect.
  const link = document.createElement('a');
  link.href = `${AUTH_URL}?${params}`;
  link.hidden = true;
  document.body.appendChild(link);
  link.click();
  link.remove();
}

/**
 * Finish the login on /callback: verify `state`, exchange the code for a token (kept in memory), and clean the URL.
 * @param {string|null} clientId the Client ID the login was started with; ignored when the site ships one
 * @returns {Promise<{ token: string, purpose: 'library'|'playlist' }|null>} null when this is not a callback (or the
 *   login was interrupted). `purpose` is read from the returned `state` only after it matched the stored one.
 * @throws {Error} with a plain-language message and `purpose`: the purpose of the stored state when there is one,
 *   else null. It only decides where the message is shown; it never starts anything.
 */
export async function completeAuth(clientId) {
  const params = new URLSearchParams(window.location.search);
  const code = params.get('code');
  const error = params.get('error');
  if (!code && !error) return null;
  const shared = sharedSpotifyClientId();
  if (shared) clientId = shared;
  // The code and state must not sit in the address bar (history, shared screens) while the token request runs:
  // read them above, clean the URL now. This is the only clean-up, so every path below has it.
  window.history.replaceState(null, document.title, '/');

  const storedState = readStored(STATE_KEY, LEGACY_STATE_KEY);
  const errorPurpose = storedState ? purposeFromState(storedState) : null;
  const fail = (message, options) => Object.assign(new Error(message, options), { purpose: errorPurpose });

  // Verify state first, on error responses too (Spotify returns it with them). On a mismatch both stored values stay,
  // so a forged callback cannot break a login in progress; error and code callbacks are treated the same way.
  const returnedState = params.get('state');
  if (!statesMatch(storedState, returnedState)) {
    log.error('OAuth state missing or mismatched — rejecting callback');
    throw fail('The login could not be verified. Please connect again from this page.');
  }
  removeStored(STATE_KEY, LEGACY_STATE_KEY);
  const purpose = purposeFromState(returnedState);

  if (error) {
    removeStored(VERIFIER_KEY, LEGACY_VERIFIER_KEY);
    log.error('Spotify auth error returned'); // a fixed string: the raw value comes from the address bar
    if (error !== 'access_denied') throw fail('Spotify could not complete the login. Please try again.');
    throw fail(purpose === 'playlist' ? 'Spotify access was not allowed, so no playlist was made.' : 'Spotify access was not allowed, so nothing was imported.');
  }

  const codeVerifier = readStored(VERIFIER_KEY, LEGACY_VERIFIER_KEY);
  removeStored(VERIFIER_KEY, LEGACY_VERIFIER_KEY); // state matched: this login is over whatever follows, so nothing stays behind
  if (!clientId) throw fail('Your Client ID was lost during the login. Please enter it and connect again.');
  if (!codeVerifier) {
    log.warn('Code verifier not found — login interrupted');
    return null;
  }

  try {
    const response = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: clientId, grant_type: 'authorization_code', code, redirect_uri: redirectUri(), code_verifier: codeVerifier }),
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      log.error('Token exchange failed:', data.error, data.error_description);
      if (!shared) throw fail('Spotify did not accept the login. Check that your Client ID and redirect URI match the setup guide, then try again.');
      // The shared app may still be limited to the accounts Spotify allows: say so, not something about a Client ID.
      const notAllowed = response.status === 403 || /regist|not allowed/i.test(String(data.error_description ?? ''));
      throw fail(notAllowed ? SPOTIFY_NOT_OPEN_MESSAGE : 'Spotify did not accept the login. Please try again.');
    }
    const data = await response.json();
    accessToken = typeof data.access_token === 'string' ? data.access_token : null;
    if (!accessToken) throw fail('Spotify did not return an access token. Please try again.');
    grantedScopes = typeof data.scope === 'string' && data.scope.trim() ? data.scope.trim().split(/\s+/) : SCOPES_FOR[purpose].split(' ');
    log.info('Access token obtained; expires in', data.expires_in, 'seconds; scopes:', data.scope, '; purpose:', purpose);
    return { token: accessToken, purpose };
  } catch (err) {
    if (err instanceof TypeError) throw fail('Could not reach Spotify. Check your connection and try again.', { cause: err });
    if (err && typeof err === 'object' && !('purpose' in err)) err.purpose = errorPurpose;
    throw err;
  }
}

/** @returns {string|null} the in-memory access token */
export function getAccessToken() {
  return accessToken;
}

/**
 * @param {string} scopes space-separated
 * @returns {boolean} true when a token is in memory and every listed scope was granted to it
 */
export function hasScopes(scopes) {
  if (!accessToken) return false;
  const wanted = String(scopes ?? '').split(/\s+/).filter(Boolean);
  return wanted.every((s) => grantedScopes.includes(s));
}

/** Forget the token and any half-finished login in this tab. */
export function clearAuth() {
  accessToken = null;
  grantedScopes = [];
  try {
    removeStored(VERIFIER_KEY, LEGACY_VERIFIER_KEY);
    removeStored(STATE_KEY, LEGACY_STATE_KEY);
  } catch {
    // storage blocked: nothing to clear
  }
}
