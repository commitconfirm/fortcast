// Which production origins serve this build, and what each may use. Pure: callers pass the origin in.

/** The origin that serves the site. Kept as a list so a second origin could be added. */
export const SITE_ORIGINS = ['https://fortcast.app'];

/** The origin used when the page is on none of SITE_ORIGINS (for example a *.pages.dev preview). */
export const DEFAULT_SITE_ORIGIN = SITE_ORIGINS[0];

/**
 * @param {string} origin
 * @returns {boolean} whether the origin is one of SITE_ORIGINS
 */
export function isSiteOrigin(origin) {
  return SITE_ORIGINS.includes(origin);
}

/**
 * The Spotify redirect URI for a production page: its own origin when that is a site origin, else the default site.
 * @param {string} origin window.location.origin
 * @returns {string}
 */
export function productionRedirectUri(origin) {
  return `${isSiteOrigin(origin) ? origin : DEFAULT_SITE_ORIGIN}/callback`;
}

/**
 * Whether the YouTube Music import may be offered on this origin: a client id is set and the origin is one of those
 * registered as a redirect origin with Google.
 * @param {{ clientId: string, origin: string, registeredOrigins: string[] }} p
 * @returns {boolean}
 */
export function youtubeOfferedAt({ clientId, origin, registeredOrigins }) {
  return Boolean(clientId) && registeredOrigins.includes(origin);
}

/**
 * Whether the page was opened with the review flag (?youtube=1), which shows the YouTube Music import when it is not
 * open to every visitor (only when YOUTUBE_PUBLIC is false).
 * @param {string} search location.search
 * @returns {boolean}
 */
export function youtubePreviewRequested(search) {
  return new URLSearchParams(search || '').get('youtube') === '1';
}

/**
 * Whether the page was opened with the review flag (?spotify=1), which shows the Spotify connection while Spotify is
 * still reviewing the app (only when SPOTIFY_PUBLIC is false).
 * @param {string} search location.search
 * @returns {boolean}
 */
export function spotifyPreviewRequested(search) {
  return new URLSearchParams(search || '').get('spotify') === '1';
}

/**
 * Whether this page is Spotify's answer to a login (library or playlist): /callback with a code or an error in the query.
 * @param {string} pathname location.pathname
 * @param {string} search location.search
 * @returns {boolean}
 */
export function spotifyAnswered(pathname, search) {
  if ((pathname || '').replace(/\/$/, '') !== '/callback') return false;
  const q = new URLSearchParams(search || '');
  return q.has('code') || q.has('error');
}

/**
 * Whether the Spotify connection is offered on this page load: open to every visitor, or opened for review with the
 * flag, or Spotify's answer to a login started from such a page.
 * @param {{ isPublic: boolean, requested: boolean, answered: boolean }} p
 * @returns {boolean}
 */
export function spotifyConnectionOpen({ isPublic, requested, answered }) {
  return Boolean(isPublic || requested || answered);
}

/**
 * Whether the page was opened with the review flag (?appleplaylist=1), which offers "Make an Apple Music playlist"
 * while APPLE_PLAYLIST_PUBLIC is false.
 * @param {string} search location.search
 * @returns {boolean}
 */
export function applePlaylistPreviewRequested(search) {
  return new URLSearchParams(search || '').get('appleplaylist') === '1';
}

/**
 * Whether the Apple Music playlist feature is open: to every visitor, or on a page opened with the review flag.
 * @param {{ isPublic: boolean, requested: boolean }} p
 * @returns {boolean}
 */
export function applePlaylistOpen({ isPublic, requested }) {
  return Boolean(isPublic || requested);
}

/** How long before its expiry the Apple Music developer token is treated as expired (an import must not outlive it). */
export const APPLE_TOKEN_MARGIN_MS = 10 * 60 * 1000;

/**
 * Whether the Apple Music import may be offered: the build signed a developer token, it has not expired (with a small
 * margin), and this page's origin is one the token was signed for (Apple refuses the token anywhere else).
 * @param {{ token: string, expiresAt: number, origins: string[], origin: string, now: number }} p
 *   expiresAt in seconds since the epoch; now in milliseconds
 * @returns {boolean}
 */
export function appleMusicOfferedAt({ token, expiresAt, origins, origin, now }) {
  return (
    typeof token === 'string' &&
    token.length > 0 &&
    Number.isFinite(expiresAt) &&
    Number.isFinite(now) &&
    expiresAt * 1000 - APPLE_TOKEN_MARGIN_MS > now &&
    Array.isArray(origins) &&
    origins.includes(origin)
  );
}
