// Links: the one source of truth for which hosts we accept for artist links (used by the pipeline for what
// it stores, by check-dist for what ships, and by the app before rendering any data-derived URL), plus the
// listen links the app shows for a lineup artist. Pure, no DOM, no Node APIs.

export const PLATFORMS = ['spotify', 'appleMusic', 'tidal', 'deezer', 'bandcamp', 'youtube', 'soundcloud', 'lastfm'];

// Platforms that exist only as listen links the app derives or generates; they are never stored in the data
// files, so they are not in PLATFORMS (the pipeline and check-dist reject them as a stored link).
const DERIVED_PLATFORMS = ['youtubeMusic'];

// music.youtube.com is accepted only for an artist channel page or the search page.
const YT_MUSIC_CHANNEL = /^\/channel\/UC[A-Za-z0-9_-]{22}$/;

const EXACT_HOSTS = {
  youtubeMusic: ['music.youtube.com'],
  spotify: ['open.spotify.com'],
  appleMusic: ['music.apple.com'],
  tidal: ['tidal.com', 'listen.tidal.com'],
  deezer: ['www.deezer.com', 'deezer.com'],
  youtube: ['www.youtube.com', 'youtube.com'],
  soundcloud: ['soundcloud.com', 'www.soundcloud.com'],
  lastfm: ['www.last.fm', 'last.fm'],
};

// Bandcamp pages live on one subdomain per artist.
const BANDCAMP_HOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.bandcamp\.com$/;

// bandcamp.com itself is accepted only for its search page (generated search links).
const BANDCAMP_SEARCH_HOST = 'bandcamp.com';

// Pages that are a site root say nothing about the artist (Bandcamp subdomains are the exception).
const NEEDS_PATH = new Set(['spotify', 'appleMusic', 'tidal', 'deezer', 'youtube', 'soundcloud', 'lastfm']);

/**
 * @param {string} platform
 * @param {string} host lowercase hostname
 * @returns {boolean}
 */
export function isAllowedHost(platform, host) {
  if (platform === 'bandcamp') return BANDCAMP_HOST.test(host) || host === BANDCAMP_SEARCH_HOST;
  return (EXACT_HOSTS[platform] ?? []).includes(host);
}

/**
 * Validate a URL for a platform and return it in canonical form (no fragment).
 * @param {string} platform one of PLATFORMS
 * @param {unknown} url
 * @returns {string|null} the cleaned https URL, or null if it must not be stored or rendered
 */
export function cleanPlatformUrl(platform, url) {
  if (typeof url !== 'string' || !(PLATFORMS.includes(platform) || DERIVED_PLATFORMS.includes(platform))) return null;
  let u;
  try {
    u = new URL(url.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:') return null;
  if (u.username || u.password || u.port) return null;
  if (!isAllowedHost(platform, u.hostname)) return null;
  if (platform === 'bandcamp' && u.hostname === BANDCAMP_SEARCH_HOST && u.pathname !== '/search') return null;
  if (platform === 'youtubeMusic') {
    // Only an artist's channel page or the search page; nothing else on music.youtube.com.
    if (!YT_MUSIC_CHANNEL.test(u.pathname) && u.pathname !== '/search') return null;
    u.hash = '';
    return u.href;
  }
  if (NEEDS_PATH.has(platform) && (u.pathname === '/' || u.pathname === '')) return null;
  u.hash = '';
  return u.href;
}

/**
 * True when the URL is https on any allow-listed host for any platform.
 * @param {unknown} url
 * @returns {boolean}
 */
export function isAllowedUrlForAnyPlatform(url) {
  return [...PLATFORMS, ...DERIVED_PLATFORMS].some((p) => cleanPlatformUrl(p, url) !== null);
}

// ---------------------------------------------------------------------------------------------
// Listen links

/** Fixed display order of listen platforms. */
export const LISTEN_PLATFORMS = ['spotify', 'appleMusic', 'youtubeMusic', 'tidal', 'bandcamp'];

export const PLATFORM_LABELS = { spotify: 'Spotify', appleMusic: 'Apple Music', youtubeMusic: 'YouTube Music', tidal: 'Tidal', bandcamp: 'Bandcamp' };

const YT_CHANNEL_PATH = /^\/channel\/(UC[A-Za-z0-9_-]{22})(?:\/|$)/;

/**
 * The YouTube Music page for an artist, derived from the verified youtube.com link when that is a channel page
 * (`/channel/UC` + 22 characters); handle, user and custom URLs cannot be mapped, so they give null.
 * @param {unknown} youtubeUrl the artist's `links.youtube`
 * @returns {string|null}
 */
export function youtubeMusicUrl(youtubeUrl) {
  const clean = cleanPlatformUrl('youtube', youtubeUrl);
  if (!clean) return null;
  const m = YT_CHANNEL_PATH.exec(new URL(clean).pathname);
  return m ? cleanPlatformUrl('youtubeMusic', `https://music.youtube.com/channel/${m[1]}`) : null;
}

/** The stored or derived verified link for a listen platform, or null. A YouTube Music artist id gives its channel page. */
function verifiedLink(platform, links, ids) {
  if (platform !== 'youtubeMusic') return cleanPlatformUrl(platform, links[platform]);
  const id = ids.youtubeMusic;
  const fromId = typeof id === 'string' && /^UC[A-Za-z0-9_-]{22}$/.test(id) ? cleanPlatformUrl('youtubeMusic', `https://music.youtube.com/channel/${id}`) : null;
  return fromId ?? youtubeMusicUrl(links.youtube);
}

const SEARCH_URLS = {
  spotify: (q) => `https://open.spotify.com/search/${q}`,
  appleMusic: (q) => `https://music.apple.com/us/search?term=${q}`,
  tidal: (q) => `https://tidal.com/search?q=${q}`,
  youtubeMusic: (q) => `https://music.youtube.com/search?q=${q}`,
  bandcamp: (q) => `https://bandcamp.com/search?q=${q}&item_type=b`,
};

/**
 * Generated search URL on a platform for an artist name; null if the name is empty or (impossibly) fails the allow-list.
 * @param {string} platform one of LISTEN_PLATFORMS
 * @param {unknown} name
 * @returns {string|null}
 */
export function searchUrl(platform, name) {
  const build = SEARCH_URLS[platform];
  const text = String(name ?? '').trim();
  if (!build || !text) return null;
  return cleanPlatformUrl(platform, build(encodeURIComponent(text)));
}

/**
 * Listen links for a lineup artist, in the fixed order Spotify, Apple Music, YouTube Music, Tidal, Bandcamp.
 * A verified link from `artist.links` (for YouTube Music, the channel of `ids.youtubeMusic`, else derived from `links.youtube`) is used when it passes the allow-list (`kind: 'verified'`); otherwise a
 * generated search URL (`kind: 'search'`). Every returned URL is https and on the allow-list.
 * @param {{ name?: string, links?: Record<string, unknown>, ids?: Record<string, unknown> }} artist
 * @returns {{ platform: string, label: string, url: string, kind: 'verified'|'search' }[]}
 */
export function listenLinks(artist) {
  const out = [];
  const links = artist && typeof artist.links === 'object' && artist.links ? artist.links : {};
  const ids = artist && typeof artist.ids === 'object' && artist.ids ? artist.ids : {};
  for (const platform of LISTEN_PLATFORMS) {
    const verified = verifiedLink(platform, links, ids);
    if (verified) {
      out.push({ platform, label: PLATFORM_LABELS[platform], url: verified, kind: 'verified' });
      continue;
    }
    const url = searchUrl(platform, artist?.name);
    if (url) out.push({ platform, label: PLATFORM_LABELS[platform], url, kind: 'search' });
  }
  return out;
}

const SPOTIFY_ID = /^[A-Za-z0-9]{22}$/;

/**
 * The open.spotify.com page for a Spotify artist id (from a library import), or null when the id is not one.
 * @param {unknown} id
 * @returns {string|null}
 */
export function spotifyArtistUrl(id) {
  if (typeof id !== 'string' || !SPOTIFY_ID.test(id)) return null;
  return cleanPlatformUrl('spotify', `https://open.spotify.com/artist/${id}`);
}

/**
 * The artist's Last.fm page (needed for attribution), or null.
 * @param {{ links?: Record<string, unknown> }} artist
 * @returns {string|null}
 */
export function lastfmUrl(artist) {
  return cleanPlatformUrl('lastfm', artist?.links?.lastfm);
}

const APPLE_LIBRARY_PLAYLIST_ID = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * The address that opens a library playlist for the person who owns it (signed in to Apple Music), or null when the id
 * is not one. Not a share link: nobody else can open it. The form is not in Apple's API documentation.
 * @param {unknown} id a library playlist id such as "p.7PkeL3zh8ADZ2"
 * @returns {string|null}
 */
export function appleLibraryPlaylistUrl(id) {
  if (typeof id !== 'string' || !APPLE_LIBRARY_PLAYLIST_ID.test(id)) return null;
  return `https://music.apple.com/library/playlist/${id}`;
}
