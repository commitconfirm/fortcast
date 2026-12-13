// Which production origins serve this build, and what each may use. Pure: callers pass the origin in.

/** Origins that serve the site. A Spotify callback registered per visitor uses the origin they are on. */
export const SITE_ORIGINS = ['https://fortcast.app', 'https://spotifort.com'];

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
