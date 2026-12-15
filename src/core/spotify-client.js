// Which Spotify Client ID the site logs in with. Two modes:
//   'own'    — each visitor brings their own Client ID (src/spotify.config.js is empty; the default).
//   'shared' — the site ships one Client ID (src/spotify.config.js holds it) and visitors paste nothing.
// sharedSpotifyClientId() is the one predicate everything asks (the app, the login, the build and check-dist). The
// shipped value is a default parameter, so tests pass their own.

import { SPOTIFY_CLIENT_ID } from '../spotify.config.js';

const CLIENT_ID_PATTERN = /^[a-f0-9]{32}$/i;

/**
 * Shared mode only: Spotify refused this visitor (a 403 or "user not registered" on the token exchange or the first
 * library read), which happens while the shared app is still limited to the accounts Spotify allows.
 */
export const SPOTIFY_NOT_OPEN_MESSAGE =
  'Fortcast’s Spotify connection is not open to everyone yet, and Spotify did not let this account in. You can still add your artists by typing their names.';

/**
 * @param {unknown} id
 * @returns {boolean} true for a 32-hex-character Spotify Client ID
 */
export function isValidClientId(id) {
  return typeof id === 'string' && CLIENT_ID_PATTERN.test(id);
}

/**
 * The Client ID shipped with the site, or null when there is none (each visitor then brings their own).
 * @param {unknown} [shipped] defaults to SPOTIFY_CLIENT_ID from src/spotify.config.js
 * @returns {string|null}
 * @throws {Error} for a value that is set but is not a Client ID, so a typo cannot ship a broken login
 */
export function sharedSpotifyClientId(shipped = SPOTIFY_CLIENT_ID) {
  const value = typeof shipped === 'string' ? shipped.trim() : '';
  if (!value) return null;
  if (!isValidClientId(value)) throw new Error('src/spotify.config.js: SPOTIFY_CLIENT_ID must be empty or a 32-character Spotify Client ID');
  return value;
}

/**
 * @param {unknown} [shipped] defaults to SPOTIFY_CLIENT_ID from src/spotify.config.js
 * @returns {'own'|'shared'}
 */
export function spotifyMode(shipped = SPOTIFY_CLIENT_ID) {
  return sharedSpotifyClientId(shipped) ? 'shared' : 'own';
}
