// Library source: Apple Music, read-only. Reads the artists in the visitor's Apple Music library and turns them into
// ONE pool source ('apple') of { name, ids: { appleMusic }, weight } items. A sibling of sources/spotify.js and
// sources/youtube.js. docs/ARCHITECTURE.md, "App modules".
//
// GET /v1/me/library/artists?limit=100&include=catalog. Facts measured live: 100 is the largest page (101 is a 400);
// the `next` link Apple returns drops `limit` and `include`, so each page's URL is built here with its own `offset` and
// `next` is only read as "there is more"; about 6% of library artists have no catalogue artist (then there is no id and
// the artist goes in by name); no rate-limit headers are exposed. The first page gives meta.total, the rest are read at
// most CONCURRENCY at a time. A network error or 5xx is retried once. A 429 (Apple's rate limit, seen on a first import
// from a phone) is retried up to RATE_RETRIES times after a growing pause; any other 4xx is never retried.
//
// The developer token (src/apple.config.js) and the visitor's Music User Token (from MusicKit JS, src/apple-auth.js)
// are only ever sent to https://api.music.apple.com/v1/. The paging logic takes an injected fetch and sleep and is unit
// tested without a network (tests/apple-music-source.test.js).

import { APPLE_MUSIC_ORIGINS, APPLE_MUSIC_TOKEN, APPLE_MUSIC_TOKEN_EXP } from '../apple.config.js';
import { appleMusicOfferedAt } from '../core/site.js';
import { likedSongsWeight } from '../core/pool.js';
import { mapLimit } from './spotify.js';
import { log } from '../log.js';

export const SOURCE_ID = 'apple';
const API_BASE = 'https://api.music.apple.com/v1/';
/** The largest page Apple accepts for library artists (101 answers 400). */
export const PAGE_LIMIT = 100;
export const CONCURRENCY = 2;
/** How often one request is tried again after a 429, and the pause before the first retry (doubled each time). */
export const RATE_RETRIES = 3;
export const RATE_PAUSE_MS = 2000;
/** Library artists read at most in one import. */
export const ARTIST_CAP = 10000;
/** A library artist: the visitor saved at least one of their songs (the count is not known), as one liked song. */
export const WEIGHT_LIBRARY = likedSongsWeight(1);
/** An artist the visitor marked as a favourite in Apple Music. */
export const WEIGHT_FAVOURITE = 1;

export const BUSY_MESSAGE = 'Apple Music is busy right now. Try again later.';
export const SIGN_IN_MESSAGE = 'Apple Music asks you to sign in again.';

/** An Apple Music call that failed. kind: 'auth' (401), 'forbidden' (403), 'rate' (429), 'http', 'network'. */
export class AppleMusicError extends Error {
  constructor(message, { kind, status } = {}) {
    super(message);
    this.name = 'AppleMusicError';
    this.kind = kind;
    this.status = status;
  }
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The path of one page of library artists, relative to /v1/. Built in full every time (Apple's `next` link would lose
 * the page size and the catalogue relationship).
 * @param {number} offset
 * @returns {string}
 */
export function libraryArtistsPath(offset) {
  return `me/library/artists?limit=${PAGE_LIMIT}&include=catalog&offset=${offset}`;
}

/**
 * A client for the Apple Music API: `get` (reads) and `post` (the two writes of the playlist feature).
 * Both tokens go only to https://api.music.apple.com/v1/. A 429 is retried after a growing pause in both, because Apple
 * refused the request and nothing happened. A GET is also tried once more after a network error or a 5xx; a POST never
 * is (the write may have reached Apple, and a second one could add the songs twice). A POST answered 204 (no body) is
 * a success and resolves null.
 * @param {{ developerToken: string, userToken: string, fetch?: typeof fetch, sleep?: (ms: number) => Promise<void> }} options
 * @returns {{ get: (path: string, options?: { signal?: AbortSignal }) => Promise<any>,
 *   post: (path: string, body: object, options?: { signal?: AbortSignal }) => Promise<any> }} a signal that is aborted
 *   cancels the request and stops its retry
 */
export function createAppleApi({ developerToken, userToken, fetch: fetchFn = (...a) => globalThis.fetch(...a), sleep = defaultSleep }) {
  async function request(method, path, body, { signal } = {}) {
    const url = new URL(path, API_BASE).href;
    // Both tokens must only ever go to Apple's API host.
    if (!url.startsWith(API_BASE)) throw new Error('Refusing to send the tokens to an unexpected host');
    const write = method !== 'GET';
    const init = { headers: { Authorization: `Bearer ${developerToken}`, 'Music-User-Token': userToken } };
    if (write) {
      init.method = method;
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    if (signal) init.signal = signal;
    const stopped = () => new AppleMusicError('The import was stopped.', { kind: 'aborted' });
    let rateTries = 0;
    for (let attempt = 1; ; attempt++) {
      if (signal?.aborted) throw stopped();
      let res;
      try {
        res = await fetchFn(url, init);
      } catch {
        if (signal?.aborted) throw stopped();
        if (!write && attempt < 2) {
          await sleep(1000);
          continue;
        }
        throw new AppleMusicError('Could not reach Apple Music. Check your connection and try again.', { kind: 'network' });
      }
      if (res.ok) {
        if (!write) return res.json();
        // A write answers 201 with a body or 204 without one: read only what is there, and never fail a success on it.
        if (res.status === 204) return null;
        const text = typeof res.text === 'function' ? await res.text().catch(() => '') : '';
        if (!text) return null;
        try {
          return JSON.parse(text);
        } catch {
          return null;
        }
      }
      if (res.status >= 500 && !write && attempt < 2 && !signal?.aborted) {
        await sleep(1000);
        continue;
      }
      if (res.status === 401) throw new AppleMusicError(SIGN_IN_MESSAGE, { kind: 'auth', status: 401 });
      if (res.status === 403) throw new AppleMusicError('Apple Music did not allow this request.', { kind: 'forbidden', status: 403 });
      if (res.status === 429) {
        if (rateTries < RATE_RETRIES && !signal?.aborted) {
          await sleep(RATE_PAUSE_MS * 2 ** rateTries++);
          attempt--; // a rate-limit wait does not use up the one retry for a network error or 5xx
          continue;
        }
        throw new AppleMusicError(BUSY_MESSAGE, { kind: 'rate', status: 429 });
      }
      throw new AppleMusicError(`Apple Music returned an error (${res.status}). Please try again.`, { kind: 'http', status: res.status });
    }
  }
  return {
    get: (path, options) => request('GET', path, undefined, options),
    post: (path, body, options) => request('POST', path, body, options),
  };
}

/**
 * One library artist as a pool item, or null when it has no usable name.
 * @param {unknown} raw a `library-artists` resource
 * @returns {{ name: string, ids: { appleMusic?: string }, weight: number }|null}
 */
export function libraryArtistItem(raw) {
  const name = typeof raw?.attributes?.name === 'string' ? raw.attributes.name.trim() : '';
  if (!name) return null;
  const catalog = raw?.relationships?.catalog?.data;
  const id = Array.isArray(catalog) ? catalog[0]?.id : undefined;
  const ids = typeof id === 'string' && /^\d{1,20}$/.test(id) ? { appleMusic: id } : {};
  return { name, ids, weight: raw?.attributes?.inFavorites === true ? WEIGHT_FAVOURITE : WEIGHT_LIBRARY };
}

const pageData = (page) => (Array.isArray(page?.data) ? page.data : []);
const hasMore = (page) => pageData(page).length >= PAGE_LIMIT && typeof page?.next === 'string' && page.next.length > 0;
const totalOf = (page) => (Number.isInteger(page?.meta?.total) && page.meta.total >= 0 ? page.meta.total : null);

/**
 * Read every library artist (up to `cap`).
 * @param {{ get: Function }} api
 * @param {{ onProgress?: (p: { phase: 'artists', done: number, total: number }) => void, cap?: number, concurrency?: number }} [options]
 * @returns {Promise<{ items: { name: string, ids: object, weight: number }[], read: number, total: number, withoutCatalog: number, capped: boolean, requests: number }>}
 *   read: library artists read; total: Apple's count (or read, if it gave none); capped: some were left unread
 */
export async function importAppleLibrary(api, { onProgress = () => {}, cap = ARTIST_CAP, concurrency = CONCURRENCY } = {}) {
  const pages = new Map(); // offset -> data
  let requests = 0;
  // Once one page has failed for good the import is over: the other readers start no request, report no progress,
  // and their requests in flight are aborted (the user token must not go on being used).
  const controller = new AbortController();
  let failed = false;
  const fetchPage = async (offset) => {
    if (failed) return null;
    requests++;
    try {
      const page = await api.get(libraryArtistsPath(offset), { signal: controller.signal });
      if (failed) return null;
      pages.set(offset, pageData(page));
      return page;
    } catch (err) {
      if (!failed) {
        failed = true;
        controller.abort();
      }
      throw err;
    }
  };
  const report = (p) => {
    if (!failed) onProgress(p);
  };
  let done = 0;
  const first = await fetchPage(0);
  const reported = totalOf(first);
  const target = () => Math.min(cap, Math.max(reported ?? 0, done));
  done += pageData(first).length;
  report({ phase: 'artists', done: Math.min(done, cap), total: target() });

  let more = hasMore(first);
  let offset = PAGE_LIMIT;
  if (more && reported !== null) {
    // Apple gave a total: read the remaining pages a few at a time.
    const offsets = [];
    for (let o = PAGE_LIMIT; o < Math.min(reported, cap); o += PAGE_LIMIT) offsets.push(o);
    let last = first;
    await mapLimit(offsets, Math.max(1, Math.min(concurrency, CONCURRENCY)), async (o) => {
      const page = await fetchPage(o);
      if (failed) return; // another page failed: take no more offsets, say nothing more
      done += pageData(page).length;
      if (o === offsets[offsets.length - 1]) last = page;
      report({ phase: 'artists', done: Math.min(done, cap), total: target() });
    });
    offset = PAGE_LIMIT * (offsets.length + 1);
    more = hasMore(last);
  }
  // No total, or the total was too low: carry on one page at a time while pages come back full.
  while (more && offset < cap) {
    const page = await fetchPage(offset);
    done += pageData(page).length;
    report({ phase: 'artists', done: Math.min(done, cap), total: target() });
    more = hasMore(page);
    offset += PAGE_LIMIT;
  }

  const raw = [...pages.keys()].sort((a, b) => a - b).flatMap((o) => pages.get(o));
  const capped = raw.length > cap || (more && offset >= cap) || (reported !== null && reported > cap);
  const items = [];
  let withoutCatalog = 0;
  for (const r of raw.slice(0, cap)) {
    const item = libraryArtistItem(r);
    if (!item) continue;
    if (!item.ids.appleMusic) withoutCatalog++;
    items.push(item);
  }
  const read = Math.min(raw.length, cap);
  log.info(`Apple Music import: ${read} library artists in ${requests} requests, ${withoutCatalog} without a catalogue id${capped ? ' (capped)' : ''}`);
  return { items, read, total: reported ?? read, withoutCatalog, capped, requests };
}

/** The Apple Music source, as the app uses it. Sign-in is MusicKit JS's, in src/apple-auth.js. */
export const appleMusicSource = {
  id: SOURCE_ID,
  label: 'Apple Music',
  /** @returns {boolean} whether the build has a developer token that is still good for this page's origin */
  isAvailable: () =>
    typeof window !== 'undefined' &&
    appleMusicOfferedAt({ token: APPLE_MUSIC_TOKEN, expiresAt: APPLE_MUSIC_TOKEN_EXP, origins: APPLE_MUSIC_ORIGINS, origin: window.location.origin, now: Date.now() }),
  /** The developer token MusicKit JS is configured with. */
  developerToken: () => APPLE_MUSIC_TOKEN,
  /**
   * @param {string} userToken the Music User Token from the sign-in, held in memory by the caller
   * @param {(p: object) => void} [onProgress]
   */
  fetchArtists(userToken, onProgress) {
    if (!userToken) return Promise.reject(new AppleMusicError(SIGN_IN_MESSAGE, { kind: 'auth' }));
    return importAppleLibrary(createAppleApi({ developerToken: APPLE_MUSIC_TOKEN, userToken }), { onProgress });
  },
};
