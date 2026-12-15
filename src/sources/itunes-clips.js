// Song clips: a short preview of a lineup artist from Apple's iTunes Lookup API, asked for only when the visitor
// presses play. The artist is looked up by the Apple Music artist id stored in lineup.json (`ids.appleMusic`), never
// by name, so the clip cannot belong to a same-named artist. One request per artist per page session: the answer
// is kept in memory only (Apple's terms forbid caching the clips; nothing is written to storage). fetch is injected.

import { cleanPlatformUrl } from '../core/links.js';

export const LOOKUP_URL = 'https://itunes.apple.com/lookup';

// The host the preview audio comes from (the CSP's media-src lists it).
export const PREVIEW_HOST = 'audio-ssl.itunes.apple.com';

// Songs asked for per lookup: enough to get past collaborations credited to another artist id.
export const SONG_LIMIT = 10;

const APPLE_ID = /^[1-9][0-9]{0,11}$/;

/**
 * The Apple Music artist id of a lineup artist, or null when it has none (no clip button for that row).
 * @param {{ ids?: Record<string, unknown> }} artist
 * @returns {string|null}
 */
export function appleArtistId(artist) {
  const id = artist?.ids?.appleMusic;
  return typeof id === 'string' && APPLE_ID.test(id) ? id : null;
}

/** @param {string} artistId */
export function lookupUrl(artistId) {
  return `${LOOKUP_URL}?id=${encodeURIComponent(artistId)}&entity=song&limit=${SONG_LIMIT}`;
}

function cleanPreviewUrl(url) {
  if (typeof url !== 'string') return null;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.hostname === PREVIEW_HOST && !u.username && !u.password && !u.port ? u.href : null;
  } catch {
    return null;
  }
}

/**
 * The first song in a lookup answer that belongs to the looked-up artist and has a playable preview.
 * The answer's first item is the artist record; songs credited to another artist id are skipped.
 * @param {unknown} json the parsed lookup answer
 * @param {string} artistId
 * @returns {{ previewUrl: string, trackName: string, trackUrl: string|null }|null}
 */
export function pickClip(json, artistId) {
  const results = json && Array.isArray(json.results) ? json.results : [];
  for (const item of results) {
    if (!item || item.wrapperType !== 'track' || item.kind !== 'song') continue;
    if (String(item.artistId) !== String(artistId)) continue;
    const previewUrl = cleanPreviewUrl(item.previewUrl);
    if (!previewUrl) continue;
    const trackName = typeof item.trackName === 'string' && item.trackName.trim() ? item.trackName.trim() : 'Untitled';
    return { previewUrl, trackName, trackUrl: cleanPlatformUrl('appleMusic', item.trackViewUrl) };
  }
  return null;
}

/**
 * @typedef {{ status: 'ok', clip: { previewUrl: string, trackName: string, trackUrl: string|null } }
 *   | { status: 'none' }
 *   | { status: 'error', limited: boolean }} ClipAnswer
 * limited: Apple refused (403) or asked to slow down (429).
 */

/**
 * A lookup with an in-memory cache: one request per artist per page session. A found clip and "no clip" are
 * kept; an error is not, so the next press asks again. Nothing is retried automatically.
 * @param {{ fetch?: typeof fetch }} [deps]
 * @returns {(artistId: string) => Promise<ClipAnswer>}
 */
export function createClipLookup({ fetch: fetchFn = (...args) => globalThis.fetch(...args) } = {}) {
  const cache = new Map();
  return function lookup(artistId) {
    const cached = cache.get(artistId);
    if (cached) return cached;
    const pending = (async () => {
      let res;
      try {
        res = await fetchFn(lookupUrl(artistId), { credentials: 'omit', referrerPolicy: 'no-referrer' });
      } catch {
        return { status: 'error', limited: false };
      }
      if (!res.ok) return { status: 'error', limited: res.status === 403 || res.status === 429 };
      let json;
      try {
        json = await res.json();
      } catch {
        return { status: 'error', limited: false };
      }
      const clip = pickClip(json, artistId);
      return clip ? { status: 'ok', clip } : { status: 'none' };
    })();
    cache.set(artistId, pending);
    pending.then((answer) => {
      if (answer.status === 'error') cache.delete(artistId);
    });
    return pending;
  };
}
