// Library source: YouTube Music, read-only. Reads the visitor's Liked Music and any of their own playlists they
// choose, and turns them into ONE pool source ('youtube') of { name, weight } items. A sibling of sources/spotify.js
// with the same shape. docs/ARCHITECTURE.md, "App modules".
//
// YouTube has no artist ids. The only artist signal is the channel an item belongs to: songs YouTube files under an
// artist sit on that artist's "Name - Topic" channel. Only such items are used, the name is the channel title without
// the suffix, and everything else is counted as skipped. That channel's id IS the artist's YouTube Music id, so each
// item carries it (ids.youtubeMusic) and the app keeps it only where it equals a lineup artist's (keepLineupIds, as
// for Apple Music); such a match is by id, every other one is by normalised name and shows as "unconfirmed". A name
// whose songs sit on several Topic channels (several artists with one name) gives one item per channel.
//
// Every call costs quota from one daily budget shared by every visitor, so this is frugal: pages are read one after
// another with a short pause, a 4xx is never retried, and a network error or 5xx is retried once. The paging logic
// takes an injected fetch and sleep and is unit tested without a network (tests/youtube-source.test.js). The bearer
// token is only ever sent to https://www.googleapis.com/youtube/.

import { clearYouTubeAuth, getYouTubeToken, revokeYouTubeToken, startYouTubeAuth } from '../youtube-auth.js';
import { YOUTUBE_CLIENT_ID, YOUTUBE_PUBLIC, YOUTUBE_REGISTERED_ORIGINS } from '../youtube.config.js';
import { youtubeOfferedAt, youtubePreviewRequested } from '../core/site.js';
import { likedSongsWeight } from '../core/pool.js';
import { normalizeName } from '../core/normalize.js';
import { log } from '../log.js';

export const SOURCE_ID = 'youtube';
const API_BASE = 'https://www.googleapis.com/youtube/v3/';
export const PAGE_SIZE = 50;
export const PAGE_DELAY_MS = 100;
/** Items read from chosen playlists in one import, all together (Liked Music is not counted). */
export const PLAYLIST_ITEM_CAP = 5000;
/** Liked Music pages read at most (a guard against an endless page chain; 10,000 songs). */
export const MAX_LIKED_PAGES = 200;
const MAX_PLAYLIST_LIST_PAGES = 20;
const TOPIC_SUFFIX = ' - Topic';
/** YouTube Music's own "Liked Music" list. Not documented, but readable; videos?myRating=like is the fallback. */
export const LIKED_MUSIC_ID = 'LM';
/** Generic Topic channels that name no artist (compared after normalising); counted as skipped. */
export const GENERIC_TOPIC_KEYS = new Set(['various artists', 'various', 'va', 'release', 'topic']);
const QUOTA_REASONS = new Set(['quotaExceeded', 'dailyLimitExceeded', 'rateLimitExceeded', 'userRateLimitExceeded']);

export const QUOTA_MESSAGE = 'YouTube’s daily limit for Fortcast has been reached. Try again tomorrow.';
export const EXPIRED_MESSAGE = 'Google’s permission lasts an hour, and it has run out. Connect again to carry on.';

/** A YouTube call that failed. kind: 'auth' (401), 'quota', 'forbidden', 'notFound', 'http', 'network'. */
export class YouTubeError extends Error {
  constructor(message, { kind, status } = {}) {
    super(message);
    this.name = 'YouTubeError';
    this.kind = kind;
    this.status = status;
  }
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A GET client for the YouTube Data API.
 * @param {{ token: string, fetch?: typeof fetch, sleep?: (ms: number) => Promise<void> }} options
 * @returns {{ get: (path: string) => Promise<any> }} path relative to /youtube/v3/, e.g. 'playlists?mine=true'
 */
export function createYouTubeApi({ token, fetch: fetchFn = (...a) => globalThis.fetch(...a), sleep = defaultSleep }) {
  async function get(path) {
    const url = new URL(path, API_BASE).href;
    if (!url.startsWith(API_BASE)) throw new Error('Refusing to send the access token to an unexpected host');
    const init = { headers: { Authorization: `Bearer ${token}` } };
    for (let attempt = 1; ; attempt++) {
      let res;
      try {
        res = await fetchFn(url, init);
      } catch {
        if (attempt < 2) {
          await sleep(1000);
          continue;
        }
        throw new YouTubeError('Could not reach YouTube. Check your connection and try again.', { kind: 'network' });
      }
      if (res.ok) return res.json();
      if (res.status >= 500 && attempt < 2) {
        await sleep(1000);
        continue;
      }
      if (res.status === 401) throw new YouTubeError(EXPIRED_MESSAGE, { kind: 'auth', status: 401 });
      if (res.status === 403 || res.status === 429) {
        let body = null;
        try { body = await res.json(); } catch { /* missing or not JSON */ }
        const reasons = (Array.isArray(body?.error?.errors) ? body.error.errors : []).map((e) => e?.reason);
        if (res.status === 429 || reasons.some((r) => QUOTA_REASONS.has(r))) throw new YouTubeError(QUOTA_MESSAGE, { kind: 'quota', status: res.status });
        throw new YouTubeError('YouTube did not allow this request.', { kind: 'forbidden', status: 403 });
      }
      if (res.status === 404) throw new YouTubeError('YouTube could not find this list.', { kind: 'notFound', status: 404 });
      throw new YouTubeError(`YouTube returned an error (${res.status}). Please try again.`, { kind: 'http', status: res.status });
    }
  }
  return { get };
}

/**
 * The artist named by a channel title: "Name - Topic" gives "Name"; anything else gives null.
 * @param {unknown} title
 * @returns {string|null}
 */
export function topicArtist(title) {
  if (typeof title !== 'string' || !title.endsWith(TOPIC_SUFFIX)) return null;
  const name = title.slice(0, -TOPIC_SUFFIX.length).trim();
  return name || null;
}

const channelOf = (artist, id) => {
  let c = artist.channels.get(id);
  if (!c) {
    c = { videos: new Set(), anon: 0 };
    artist.channels.set(id, c);
  }
  return c;
};

/**
 * Per-artist tallies across everything read in one import. A song counts once per artist even when it is both liked
 * and in a playlist, and a skipped video counts once, by video id (items without one always count).
 */
export function createTally() {
  const artists = new Map(); // key -> { name, channels: Map<channelId|'', { videos: Set, anon }> }
  const skippedVideos = new Set();
  let skippedAnon = 0;
  const hasId = (videoId) => typeof videoId === 'string' && videoId.length > 0;
  return {
    /**
     * @param {string|null|undefined} channelTitle
     * @param {string|null|undefined} videoId
     */
    add(channelTitle, videoId, channelId) {
      const name = topicArtist(channelTitle);
      const key = name && normalizeName(name);
      if (!key || GENERIC_TOPIC_KEYS.has(key)) {
        if (hasId(videoId)) skippedVideos.add(videoId);
        else skippedAnon++;
        return;
      }
      let a = artists.get(key);
      if (!a) {
        a = { name, channels: new Map() };
        artists.set(key, a);
      }
      const c = channelOf(a, typeof channelId === 'string' ? channelId : '');
      if (hasId(videoId)) c.videos.add(videoId);
      else c.anon++;
    },
    /** Add everything another tally holds (a playlist read in full) into this one, deduplicating by video id. */
    merge(other) {
      for (const [key, b] of other.artists) {
        let a = artists.get(key);
        if (!a) {
          a = { name: b.name, channels: new Map() };
          artists.set(key, a);
        }
        for (const [id, bc] of b.channels) {
          const c = channelOf(a, id);
          for (const v of bc.videos) c.videos.add(v);
          c.anon += bc.anon;
        }
      }
      for (const v of other.skippedVideos) skippedVideos.add(v);
      skippedAnon += other.skippedAnon;
    },
    artists,
    skippedVideos,
    get skippedAnon() {
      return skippedAnon;
    },
    get skipped() {
      return skippedVideos.size + skippedAnon;
    },
    /**
     * @returns {{ name: string, ids?: { youtubeMusic: string }, weight: number }[]} one item per artist channel, weighted
     * by how many songs it holds; songs with no channel id give an item without ids
     */
    items() {
      const out = [];
      for (const a of artists.values()) {
        for (const [id, c] of a.channels) {
          const weight = likedSongsWeight(c.videos.size + c.anon);
          out.push(id ? { name: a.name, ids: { youtubeMusic: id }, weight } : { name: a.name, weight });
        }
      }
      return out;
    },
  };
}

const pageItems = (page) => (Array.isArray(page?.items) ? page.items : []);
const nextToken = (page) => (typeof page?.nextPageToken === 'string' && page.nextPageToken ? page.nextPageToken : null);
const withToken = (path, token) => (token ? `${path}&pageToken=${encodeURIComponent(token)}` : path);
const totalOf = (page) => (Number.isInteger(page?.pageInfo?.totalResults) && page.pageInfo.totalResults >= 0 ? page.pageInfo.totalResults : 0);

/** Add a page of playlist items to the tally. */
function tallyPlaylistItems(items, tally) {
  for (const it of items) tally.add(it?.snippet?.videoOwnerChannelTitle, it?.snippet?.resourceId?.videoId, it?.snippet?.videoOwnerChannelId);
}

/**
 * Read pages of one list one after another.
 * @param {{ get: Function }} api
 * @param {string} path first page's path
 * @param {{ maxPages: number, maxItems?: number, sleep: Function, onPage: (items: object[], total: number) => void }} options
 *   maxItems: stop once this many items were read (the last page is cut to fit)
 * @returns {Promise<{ read: number, total: number, cut: boolean }>} cut: items were left unread
 */
async function readPages(api, path, { maxPages, maxItems = Infinity, sleep, onPage }) {
  let token = null;
  let read = 0;
  let total = 0;
  const seen = new Set();
  for (let page = 0; page < maxPages; page++) {
    if (page > 0) await sleep(PAGE_DELAY_MS);
    const data = await api.get(withToken(path, token));
    total = Math.max(total, totalOf(data));
    let items = pageItems(data);
    const sliced = read + items.length > maxItems;
    if (sliced) items = items.slice(0, maxItems - read);
    read += items.length;
    onPage(items, total);
    if (sliced) return { read, total, cut: true };
    token = nextToken(data);
    if (!token || seen.has(token)) return { read, total, cut: false };
    if (read >= maxItems) return { read, total, cut: true };
    seen.add(token);
  }
  return { read, total, cut: Boolean(token) };
}

/**
 * Liked Music: the "LM" list first, and if its first page is refused with a 4xx or comes back empty (it is
 * undocumented), the liked videos (videos?myRating=like, which YouTube stops near 1,000). An expired login or the daily
 * limit stops at once.
 * @param {{ get: Function }} api
 * @param {ReturnType<typeof createTally>} tally
 * @param {{ sleep?: Function, onProgress?: Function }} [options] onProgress({ phase: 'liked', done, total })
 * @returns {Promise<{ read: number, total: number, via: 'LM'|'likes', capped: boolean }>}
 */
export async function fetchLikedMusic(api, tally, { sleep = defaultSleep, onProgress = () => {} } = {}) {
  let done = 0;
  try {
    const r = await readPages(api, `playlistItems?part=snippet&playlistId=${LIKED_MUSIC_ID}&maxResults=${PAGE_SIZE}`, {
      maxPages: MAX_LIKED_PAGES,
      sleep,
      onPage: (items, total) => {
        tallyPlaylistItems(items, tally);
        done += items.length;
        onProgress({ phase: 'liked', done, total: Math.max(total, done) });
      },
    });
    if (r.read > 0) return { read: r.read, total: r.total, via: 'LM', capped: r.cut };
    log.warn('Liked Music list empty; reading liked videos instead');
  } catch (err) {
    const fallback = done === 0 && err?.status >= 400 && err.status < 500 && err.kind !== 'auth' && err.kind !== 'quota';
    if (!fallback) throw err;
    log.warn('Liked Music list refused; reading liked videos instead');
  }
  const r = await readPages(api, `videos?part=snippet&myRating=like&maxResults=${PAGE_SIZE}`, {
    maxPages: MAX_LIKED_PAGES,
    sleep,
    onPage: (items, total) => {
      for (const v of items) tally.add(v?.snippet?.channelTitle, typeof v?.id === 'string' ? v.id : null, v?.snippet?.channelId);
      done += items.length;
      onProgress({ phase: 'liked', done, total: Math.max(total, done) });
    },
  });
  return { read: r.read, total: r.total, via: 'likes', capped: r.cut };
}

/**
 * The visitor's own playlists, largest first. "Liked Music" and liked videos are not offered (always included).
 * @param {{ get: Function }} api
 * @param {{ sleep?: Function }} [options]
 * @returns {Promise<{ id: string, title: string, itemCount: number }[]>}
 */
export async function fetchMyPlaylists(api, { sleep = defaultSleep } = {}) {
  const out = [];
  await readPages(api, `playlists?part=snippet,contentDetails&mine=true&maxResults=${PAGE_SIZE}`, {
    maxPages: MAX_PLAYLIST_LIST_PAGES,
    sleep,
    onPage: (items) => {
      for (const p of items) {
        if (typeof p?.id !== 'string' || !p.id || p.id === LIKED_MUSIC_ID || p.id === 'LL') continue;
        const title = typeof p?.snippet?.title === 'string' && p.snippet.title.trim() ? p.snippet.title.trim() : 'Untitled playlist';
        const n = p?.contentDetails?.itemCount;
        out.push({ id: p.id, title, itemCount: Number.isInteger(n) && n >= 0 ? n : 0 });
      }
    },
  });
  return out.sort((a, b) => b.itemCount - a.itemCount);
}

/**
 * Read the library: Liked Music, then each chosen playlist, all into one tally. A chosen playlist that YouTube refuses
 * (403 other than the daily limit, or 404) is skipped and reported; an expired login, the daily limit or a network
 * failure stops the whole import (nothing is reported as a success).
 * @param {{ get: Function }} api
 * @param {{ playlists?: { id: string, title: string, itemCount?: number }[], sleep?: Function, onProgress?: Function, cap?: number }} [options]
 *   onProgress: { phase: 'liked', done, total } then { phase: 'playlist', title, index, count, done, total }
 * @returns {Promise<{ items: { name: string, ids?: { youtubeMusic: string }, weight: number }[], liked: number, likedTotal: number, via: 'LM'|'likes', likedCapped: boolean, playlistsRead: string[], failed: string[], cutShort: string[], songs: number, skipped: number }>}
 */
export async function importYouTube(api, { playlists = [], sleep = defaultSleep, onProgress = () => {}, cap = PLAYLIST_ITEM_CAP } = {}) {
  const tally = createTally();
  const liked = await fetchLikedMusic(api, tally, { sleep, onProgress });
  let budget = cap;
  let songs = liked.read;
  const playlistsRead = [];
  const failed = [];
  const cutShort = [];
  for (const [index, p] of playlists.entries()) {
    if (budget <= 0) {
      cutShort.push(p.title);
      continue;
    }
    let done = 0;
    const announce = (total) => onProgress({ phase: 'playlist', title: p.title, index, count: playlists.length, done, total: Math.max(total, done) });
    announce(p.itemCount ?? 0);
    const part = createTally(); // merged only when the whole playlist was read, so a refused playlist adds nothing
    try {
      await sleep(PAGE_DELAY_MS);
      const r = await readPages(api, `playlistItems?part=snippet&playlistId=${encodeURIComponent(p.id)}&maxResults=${PAGE_SIZE}`, {
        maxPages: Math.ceil(budget / PAGE_SIZE) + 1,
        maxItems: budget,
        sleep,
        onPage: (items, total) => {
          tallyPlaylistItems(items, part);
          done += items.length;
          announce(total);
        },
      });
      tally.merge(part);
      budget -= r.read;
      songs += r.read;
      playlistsRead.push(p.title);
      if (r.cut) cutShort.push(p.title);
    } catch (err) {
      if (err?.kind !== 'forbidden' && err?.kind !== 'notFound') throw err;
      log.warn('A chosen playlist could not be read; skipped');
      failed.push(p.title);
    }
  }
  const items = tally.items();
  log.info(`YouTube import: ${songs} songs read (${liked.via}), ${items.length} artists, ${tally.skipped} not from a Topic channel`);
  return { items, liked: liked.read, likedTotal: liked.total, via: liked.via, likedCapped: liked.capped, playlistsRead, failed, cutShort, songs, skipped: tally.skipped };
}

// Only when YOUTUBE_PUBLIC is false: the import is offered just on a page opened with ?youtube=1, and on
// the page Google returns to after a login started there. Remembered for this page load only (the app later cleans the
// address bar); nothing is stored.
let previewOpen = false;

/** Offer the import for the rest of this page load: called when the page is Google's answer to a login. */
export function openYouTubePreview() {
  previewOpen = true;
}

function importOpen() {
  if (YOUTUBE_PUBLIC) return true;
  if (youtubePreviewRequested(window.location.search)) previewOpen = true;
  return previewOpen;
}

/** The YouTube Music source, as the app uses it. */
export const youtubeSource = {
  id: SOURCE_ID,
  label: 'YouTube Music',
  /**
   * @returns {boolean} whether the import is offered here: a client id is set, this origin is registered with Google,
   * and the import is public or this page load was opened for review
   */
  isAvailable: () =>
    typeof window !== 'undefined' &&
    youtubeOfferedAt({ clientId: YOUTUBE_CLIENT_ID, origin: window.location.origin, registeredOrigins: YOUTUBE_REGISTERED_ORIGINS }) &&
    importOpen(),
  /** Redirects to Google. */
  connect: () => startYouTubeAuth(YOUTUBE_CLIENT_ID),
  /** @returns {boolean} whether a token from this page load is still good (so no new login is needed) */
  isConnected: () => Boolean(getYouTubeToken()),
  /** Forget the token (after a 401). */
  disconnect: () => clearYouTubeAuth(),
  /** Take back the app's access at Google (best effort, never rejects); the token is forgotten either way. */
  revoke: () => revokeYouTubeToken(),
  /** @returns {Promise<{ id: string, title: string, itemCount: number }[]>} */
  listPlaylists() {
    const token = getYouTubeToken();
    if (!token) return Promise.reject(new YouTubeError(EXPIRED_MESSAGE, { kind: 'auth' }));
    return fetchMyPlaylists(createYouTubeApi({ token }));
  },
  /**
   * @param {{ id: string, title: string, itemCount?: number }[]} playlists the chosen playlists (Liked Music is always read)
   * @param {(p: object) => void} [onProgress]
   */
  fetchArtists(playlists, onProgress) {
    const token = getYouTubeToken();
    if (!token) return Promise.reject(new YouTubeError(EXPIRED_MESSAGE, { kind: 'auth' }));
    return importYouTube(createYouTubeApi({ token }), { playlists, onProgress });
  },
};
