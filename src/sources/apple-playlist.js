// Playlist source: Apple Music. Looks up a few songs for each planned lineup artist and makes ONE new playlist in the
// visitor's Apple Music library from them. The pure decisions (the plan, which songs, batching, the name) are in
// src/core/playlist.js; this module is the I/O around them. It takes an `api` from createAppleApi (src/sources/
// apple-music.js: injected fetch and sleep, so it is tested without a network), uses no storage and no DOM, and never
// sees a token: the client sends them only to https://api.music.apple.com/v1/.
//
// Request sequence (nothing in it is stored):
//   1. GET  me/storefront                                        the visitor's storefront (falls back to DEFAULT_STOREFRONT)
//   2. GET  catalog/{storefront}/artists/{id}/view/top-songs     one per planned artist, `concurrency` at a time
//   3. POST me/library/playlists                                 name and description only, no songs, nothing about visibility
//   4. POST me/library/playlists/{id}/tracks                     the songs, ADD_BATCH_SIZE at a time, one batch after another
//
// Failure rules. Before step 3 a 401, 403 or a network failure rejects (nothing was created); a 429 that survived the
// client's retries stops the lookups, the unread artists are left out as 'quota' and the playlist is still made from
// what was found; a 404, an empty answer or any other error costs only that artist. Step 3: a 5xx or no answer is NOT a
// rejection and not retried (the playlist may exist): the result is 'unconfirmed'; a 401, 403, 429 or other 4xx rejects.
// Step 4: a failure never rejects (the playlist exists): the result is 'incomplete' and says how far it got; a write
// is never retried after a network error or 5xx, because it may have happened. The facts the numbers below rest on
// (the song limit of one request, the batch size, how a storefront without the artist answers) are not documented by
// Apple: they are named constants. SONGS_VIEW_LIMIT and ADD_BATCH_SIZE both worked in a live run on 2026-12-21 (48
// artists, 144 songs); the true maximums are still unknown.

import { AppleMusicError, CONCURRENCY } from './apple-music.js';
import { mapLimit } from './spotify.js';
import { APPLE_PLAYLIST_DESCRIPTION, LEFT_OUT, TRACKS_PER_ARTIST, batches, chooseAppleSongs, playlistName } from '../core/playlist.js';
import { appleLibraryPlaylistUrl } from '../core/links.js';
import { log } from '../log.js';

/** Songs asked for in one top-songs view; only the first few that pass the song rules are used. Apple states no maximum; 10 worked in a live run on 2026-12-21 (48 artists, 144 songs), the true maximum is unknown. */
export const SONGS_VIEW_LIMIT = 10;
/** Songs in one add request. Apple states no limit; 25 worked in a live run on 2026-12-21 (144 songs), the true maximum is unknown. */
export const ADD_BATCH_SIZE = 25;
/** The storefront used when `me/storefront` cannot be read. */
export const DEFAULT_STOREFRONT = 'us';

const ID_RE = /^[A-Za-z0-9._-]{1,64}$/; // a library playlist id looks like "p.AbC123": safe in a URL path
const STOREFRONT_RE = /^[a-z]{2,10}$/;

function safeCallback(fn) {
  return (p) => {
    if (typeof fn !== 'function') return;
    try { fn(p); } catch { /* the caller's display code is not the engine's business */ }
  };
}

const isFatal = (err) => !(err instanceof AppleMusicError) || err.kind === 'auth' || err.kind === 'forbidden' || err.kind === 'network';

/** The visitor's storefront id, or DEFAULT_STOREFRONT when Apple's answer cannot be read. Auth, permission, rate and network failures reject. */
async function readStorefront(api) {
  try {
    const page = await api.get('me/storefront');
    const id = page?.data?.[0]?.id;
    return typeof id === 'string' && STOREFRONT_RE.test(id.toLowerCase()) ? id.toLowerCase() : DEFAULT_STOREFRONT;
  } catch (err) {
    if (isFatal(err) || err.kind === 'rate') throw err;
    return DEFAULT_STOREFRONT;
  }
}

/**
 * Looks up the top songs of every planned artist. Never rejects after a partial result except for fatal errors.
 * @returns {Promise<{ artists: { n: number, name: string, songs: object[], failed?: boolean }[], stopReason: string|null, incomplete: Set<number> }>}
 */
async function lookupSongs(api, plan, storefront, { emit, concurrency }) {
  const planned = Array.isArray(plan?.artists) ? plan.artists : [];
  const found = planned.map((a) => ({ n: a.n, name: a.name, songs: [], failed: false }));
  const incomplete = new Set();
  let stopReason = null;
  let fatal = null;
  let done = 0;
  emit({ phase: 'lookup', done: 0, total: planned.length });
  await mapLimit(planned, Math.max(1, Math.min(concurrency, CONCURRENCY)), async (artist, i) => {
    if (fatal) return;
    if (stopReason) { // Apple stopped answering: this artist was not looked up
      incomplete.add(artist.n);
      return;
    }
    try {
      const page = await api.get(`catalog/${storefront}/artists/${artist.appleIds[0]}/view/top-songs?limit=${SONGS_VIEW_LIMIT}`);
      found[i].songs = Array.isArray(page?.data) ? page.data : [];
    } catch (err) {
      if (fatal) return;
      if (err instanceof AppleMusicError && err.kind === 'rate') {
        stopReason = stopReason ?? 'rate';
        incomplete.add(artist.n);
      } else if (isFatal(err)) {
        fatal = err;
        throw err;
      } else if (err instanceof AppleMusicError && err.status === 404) {
        // The artist is not in this storefront's catalogue: no songs, not a failure.
      } else {
        found[i].failed = true; // another error (a 5xx, an unreadable answer): this artist only
        log.warn('Apple Music top songs failed', err?.status ?? err?.kind);
      }
    }
    if (!fatal) emit({ phase: 'lookup', done: ++done, total: planned.length });
  });
  if (fatal) throw fatal;
  return { artists: found, stopReason, incomplete };
}

/**
 * Makes the playlist. See the header for the request sequence and the failure rules.
 * @param {{ api: { get: Function, post: Function }, plan: { artists: { n: number, name: string, appleIds: string[] }[], leftOut?: object[] },
 *   year: number|string, now?: Date, onProgress?: (p: object) => void, concurrency?: number }} options
 * @returns {Promise<{ status: 'created'|'incomplete'|'unconfirmed'|'empty', playlistId: string|null, playlistUrl: string|null, name: string,
 *   songCount: number, artistCount: number, plannedSongs: number, leftOut: { n: number, name: string, reason: string }[],
 *   stopReason: string|null, error: object|null }>}
 *   rejects before anything was created on a 401, 403, a network failure during lookups, a 429 or other 4xx on the
 *   create request. `onProgress` may throw: it is caught and ignored.
 */
export async function createApplePlaylist({ api, plan, year, now = new Date(), onProgress = () => {}, concurrency = CONCURRENCY }) {
  const emit = safeCallback(onProgress);
  const storefront = await readStorefront(api);
  const found = await lookupSongs(api, plan, storefront, { emit, concurrency });

  // Share the songs out in page order, so the result does not depend on which lookup answered first.
  const claimed = new Set();
  const perArtist = found.artists.map((a) => {
    const ids = chooseAppleSongs(a.songs, { limit: TRACKS_PER_ARTIST, exclude: claimed });
    for (const id of ids) claimed.add(id);
    return { n: a.n, name: a.name, ids, failed: a.failed };
  });
  const songIds = perArtist.flatMap((a) => a.ids);
  const leftOut = [
    ...(Array.isArray(plan?.leftOut) ? plan.leftOut : []),
    ...perArtist.filter((a) => a.ids.length === 0).map((a) => ({
      n: a.n, name: a.name,
      reason: found.incomplete.has(a.n) ? LEFT_OUT.QUOTA : a.failed ? LEFT_OUT.LOOKUP_FAILED : LEFT_OUT.NO_TRACKS,
    })),
  ];
  const name = playlistName(year, now);
  const result = {
    status: 'empty', playlistId: null, playlistUrl: null, name,
    songCount: 0, artistCount: 0, plannedSongs: songIds.length,
    leftOut, stopReason: found.stopReason, error: null,
  };
  if (songIds.length === 0) return result;

  emit({ phase: 'create' });
  const unconfirmed = (cause) => {
    result.status = 'unconfirmed';
    result.error = { kind: 'unconfirmed', cause };
    log.warn('Apple Music playlist create not confirmed', cause);
    return result;
  };
  let created;
  try {
    created = await api.post('me/library/playlists', { attributes: { name, description: APPLE_PLAYLIST_DESCRIPTION } });
  } catch (err) {
    // No answer, or a 5xx: the request may have reached Apple and made the playlist. 401, 403, 429 (after its retries) or
    // another 4xx is a clear refusal and stays a rejection.
    if (err instanceof AppleMusicError && (err.kind === 'network' || (err.kind === 'http' && err.status >= 500))) return unconfirmed(err.kind);
    throw err;
  }
  const id = created?.data?.[0]?.id;
  if (typeof id !== 'string' || !ID_RE.test(id)) return unconfirmed('response'); // a 2xx answer: Apple did make something
  result.playlistId = id;
  result.playlistUrl = appleLibraryPlaylistUrl(id); // opens it for its owner; Apple's answer carries no ready-made web address

  let added = 0;
  try {
    for (const batch of batches(songIds, ADD_BATCH_SIZE)) {
      await api.post(`me/library/playlists/${id}/tracks`, { data: batch.map((songId) => ({ id: songId, type: 'songs' })) });
      added += batch.length;
      emit({ phase: 'add', done: added, total: songIds.length });
    }
    result.status = 'created';
  } catch (err) {
    result.status = 'incomplete';
    const cause = err instanceof AppleMusicError ? (err.kind ?? 'http') : 'network';
    result.error = { kind: 'incomplete', cause };
    log.warn('Apple Music playlist add stopped', cause, `${added}/${songIds.length}`);
  }
  result.songCount = added;
  const addedIds = new Set(songIds.slice(0, added));
  result.artistCount = perArtist.filter((a) => a.ids.some((songId) => addedIds.has(songId))).length;
  return result;
}
