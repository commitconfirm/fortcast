/**
 * YouTube Music artist ids from the YouTube Data API. Pure logic plus a thin budgeted API wrapper; no file I/O.
 *
 * The app confirms a YouTube Music library match when a song's channel id equals the lineup artist's
 * ids.youtubeMusic, the id of the artist's auto-generated "<Name> - Topic" channel. MusicBrainz knows that id for
 * few artists. This stage finds the rest:
 *   1. one search.list call per artist (type=video, q="<Name> - Topic"). Its results carry each video's channel id
 *      and title, so every result on a channel titled "<Name> - Topic" is a candidate channel together with the
 *      song titles the search showed for it. (A Topic channel's own uploads cannot be listed with the cheap
 *      calls: its uploads playlist answers 404 and playlists.list is empty. Search is the only way in.)
 *   2. the candidate's song titles are compared with titles known from elsewhere (MusicBrainz recordings, the
 *      artist's official channel). Several unrelated artists can share one Topic title, so a candidate is
 *      accepted only on evidence (decide).
 *
 * Stored on the state record (never on the output): `ytTopic` {id, source, found, verified, hits, evidence} for an
 * accepted id and `ytTopicSearch` {searched, result, ...} for the last search. YouTube's policy asks for
 * API-derived data to be refreshed or deleted within 30 days, so an id is re-checked after YT_REFRESH_AFTER_DAYS.
 */
import { normalizeName } from '../../src/core/normalize.js';
import { ApiError, createClient } from './http.js';
import {
  MB_RECORDING_PAGES,
  YT_FEW_KNOWN_TITLES,
  YT_MIN_INTERVAL_MS,
  YT_MIN_TITLE_CHARS,
  YT_REFRESH_AFTER_DAYS,
  YT_RESEARCH_AFTER_DAYS,
  YT_SEARCH_COST,
  YT_SINGLE_HIT_MIN_CHARS,
} from './constants.js';

export const YT_API = 'https://www.googleapis.com/youtube/v3';
const QUOTA_REASONS = new Set(['quotaExceeded', 'dailyLimitExceeded', 'rateLimitExceeded', 'userRateLimitExceeded']);
const FATAL_REASONS = new Set(['keyInvalid', 'accessNotConfigured', 'ipRefererBlocked', 'forbidden', 'badRequest', 'keyExpired']);

/** A stop that is not a failure: the budget is spent or the daily quota is gone. Progress is saved, exit code 0. */
export class StageStop extends ApiError {
  constructor(message) {
    super(message, { abort: true });
    this.name = 'StageStop';
    this.clean = true;
  }
}

/** @returns {string} text with the API key removed (the key is only ever sent in a header, this is belt and braces) */
export const redactKey = (text, key) => {
  const s = String(text);
  return key ? s.split(key).join('REDACTED') : s;
};

/** Titles in API answers carry HTML entities ("I&#39;m", "&amp;"). */
export function decodeEntities(text) {
  return String(text ?? '')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

// ---------------------------------------------------------------- titles

const TOPIC_SUFFIX = /\s+-\s+topic\s*$/i;

/** True when a channel title is exactly "<name> - Topic" once the name part is normalised. */
export function isTopicTitleOf(channelTitle, name) {
  const t = decodeEntities(channelTitle);
  if (!TOPIC_SUFFIX.test(t)) return false;
  const key = normalizeName(name);
  return key !== '' && normalizeName(t.replace(TOPIC_SUFFIX, '')) === key;
}

/**
 * Comparable forms of a song title: the whole title, and the title without bracketed parts and a " - suffix"
 * ("Idaho - Live at Palisade Studios" -> "idaho"). Forms under YT_MIN_TITLE_CHARS are dropped.
 * @returns {string[]} the last entry identifies the song
 */
export function titleKeys(title) {
  const t = decodeEntities(title);
  const full = normalizeName(t);
  const stripped = normalizeName(t.replace(/[([{][^)\]}]*[)\]}]/g, ' ').replace(/\s+-\s+.*$/, ''));
  return [...new Set([full, stripped])].filter((k) => k.length >= YT_MIN_TITLE_CHARS);
}

/** Titles in a MusicBrainz recording browse answer. */
export const parseRecordingTitles = (body) => (Array.isArray(body?.recordings) ? body.recordings.map((r) => r?.title).filter((t) => typeof t === 'string') : []);

/**
 * Candidate Topic channels from a search.list answer (type=video).
 * @param {object} body
 * @param {string} name the artist
 * @returns {{channelId: string, titles: string[], rank: number}[]} in order of first appearance; titles are decoded and distinct
 */
export function parseCandidates(body, name) {
  const out = new Map();
  (Array.isArray(body?.items) ? body.items : []).forEach((item, rank) => {
    const s = item?.snippet;
    if (!s || typeof s.channelId !== 'string' || !isTopicTitleOf(s.channelTitle, name)) return;
    if (!out.has(s.channelId)) out.set(s.channelId, { channelId: s.channelId, titles: [], rank });
    const title = decodeEntities(s.title);
    const c = out.get(s.channelId);
    if (title && !c.titles.includes(title)) c.titles.push(title);
  });
  return [...out.values()];
}

/**
 * What is known about an artist's songs from outside YouTube's Topic channels.
 * @param {string[]} mbTitles MusicBrainz recording titles
 * @param {string[]} videoTitles titles of videos on the artist's official channel
 * @returns {{mb: Set<string>, videos: string[], total: number}} mb: comparable keys; videos: normalised and space-padded
 */
export function buildKnown(mbTitles, videoTitles) {
  const mb = new Set();
  for (const t of mbTitles) for (const k of titleKeys(t)) mb.add(k);
  const videos = [...new Set(videoTitles.map((t) => normalizeName(decodeEntities(t))).filter(Boolean))].map((v) => ` ${v} `);
  const mbSongs = new Set(mbTitles.map((t) => titleKeys(t).at(-1)).filter(Boolean));
  return { mb, videos, total: mbSongs.size + videos.length };
}

/** Title keys that belong to the known titles of more than one lineup artist; they prove nothing. */
export function sharedTitleKeys(mbKeySets) {
  const seen = new Map();
  for (const set of mbKeySets) for (const k of set) seen.set(k, (seen.get(k) ?? 0) + 1);
  return new Set([...seen].filter(([, n]) => n > 1).map(([k]) => k));
}

/**
 * Which of a candidate's song titles name a known song.
 * A MusicBrainz title counts when a comparable form is equal. An official-channel video title counts when the
 * song title appears in it as whole words ("Fat Dog - Running (Official Video)" names "Running").
 * @returns {{ids: string[], sources: ('musicbrainz'|'channel')[]}} ids: one normalised key per distinct song
 */
export function candidateHits(titles, known, shared = new Set()) {
  const ids = new Set();
  const sources = new Set();
  for (const title of titles) {
    const keys = titleKeys(title);
    if (!keys.length) continue;
    const viaMb = keys.find((k) => known.mb.has(k) && !shared.has(k));
    const viaChannel = keys.find((k) => !shared.has(k) && known.videos.some((v) => v.includes(` ${k} `)));
    if (!viaMb && !viaChannel) continue;
    ids.add(keys.at(-1)); // the shortest form, so "Snakes" and "Snakes (Live)" are one song
    if (viaMb) sources.add('musicbrainz');
    if (viaChannel) sources.add('channel');
  }
  return { ids: [...ids], sources: [...sources] };
}

/**
 * Accept a candidate or say why not. Pure.
 * Accepted only with at least 2 distinct title hits (1 when the artist has under 5 known titles and the hit title
 * is at least 8 characters) and when no other candidate has half as many hits or more.
 * @param {{channelId: string, hits: string[], sources: string[]}[]} candidates
 * @param {number} knownTotal how many titles are known for the artist
 * @returns {{status: 'accepted', channelId: string, hits: number, evidence: string}
 *   | {status: 'no-candidate'|'no-titles'|'no-evidence'} | {status: 'ambiguous', candidates: number}}
 */
export function decide(candidates, knownTotal) {
  if (!candidates.length) return { status: 'no-candidate' };
  if (knownTotal <= 0) return { status: 'no-titles' };
  const ranked = [...candidates].sort((a, b) => b.hits.length - a.hits.length);
  const best = ranked[0];
  const enough = best.hits.length >= 2 || (best.hits.length === 1 && knownTotal < YT_FEW_KNOWN_TITLES && best.hits[0].length >= YT_SINGLE_HIT_MIN_CHARS);
  if (!enough) return { status: 'no-evidence' };
  if (ranked.slice(1).some((c) => c.hits.length > 0 && c.hits.length * 2 >= best.hits.length)) return { status: 'ambiguous', candidates: candidates.length };
  const evidence = best.sources.length > 1 ? 'both' : (best.sources[0] ?? 'musicbrainz');
  return { status: 'accepted', channelId: best.channelId, hits: best.hits.length, evidence };
}

// ---------------------------------------------------------------- state rules

export const daysBetween = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);

/** An id from an override (even a null one: the owner said none) or from MusicBrainz is never touched. */
export const hasOtherYoutubeMusicId = (record, override) => 'youtubeMusic' in (override.ids ?? {}) || Boolean(record.ids?.youtubeMusic);

/** True when the stage should search for this artist. */
export function needsYoutubeSearch(record, override, date) {
  if (record.removed || hasOtherYoutubeMusicId(record, override) || record.ytTopic) return false;
  const s = record.ytTopicSearch;
  return !s || daysBetween(s.searched, date) >= YT_RESEARCH_AFTER_DAYS;
}

/** True when an id this stage found is old enough to re-check. */
export function needsYoutubeRefresh(record, override, date) {
  if (record.removed || hasOtherYoutubeMusicId(record, override) || !record.ytTopic) return false;
  return daysBetween(record.ytTopic.verified, date) > YT_REFRESH_AFTER_DAYS;
}

/**
 * Apply a channels.list answer to the records whose ids were asked for. A failed call must not reach this function.
 * @param {object[]} records records with ytTopic
 * @param {object} body channels.list?part=snippet&id=... answer
 * @param {string} date
 * @returns {{kept: number, removed: number}}
 */
export function applyRefresh(records, body, date) {
  const byId = new Map((Array.isArray(body?.items) ? body.items : []).map((i) => [i?.id, i?.snippet?.title]));
  let kept = 0;
  let removed = 0;
  for (const r of records) {
    const title = byId.get(r.ytTopic.id);
    if (typeof title === 'string' && isTopicTitleOf(title, r.name)) {
      r.ytTopic.verified = date;
      kept++;
    } else {
      delete r.ytTopic;
      delete r.ytTopicSearch;
      removed++;
    }
  }
  return { kept, removed };
}

/**
 * Search for one artist and record the outcome on the record. Throws (record unchanged) when anything fails.
 * @param {object} record
 * @param {object} deps {known(record): Promise<{mb, videos, total}>, search(name): Promise<object>, shared: Set<string>}
 * @param {string} date
 * @returns {Promise<{searched: boolean, decision?: object}>} searched false: no known titles, nothing spent, nothing recorded
 */
export async function findTopicChannel(record, deps, date) {
  const known = await deps.known(record);
  if (known.total === 0) return { searched: false };
  const body = await deps.search(record.name);
  const candidates = parseCandidates(body, record.name).map((c) => {
    const h = candidateHits(c.titles, known, deps.shared);
    return { channelId: c.channelId, hits: h.ids, sources: h.sources };
  });
  const decision = decide(candidates, known.total);
  record.ytTopicSearch = { searched: date, result: decision.status, ...(decision.status === 'ambiguous' && { candidates: decision.candidates }) };
  if (decision.status === 'accepted') {
    record.ytTopic = { id: decision.channelId, source: 'search', found: date, verified: date, hits: decision.hits, evidence: decision.evidence };
  }
  return { searched: true, decision };
}

// ---------------------------------------------------------------- channel urls

/** @returns {{kind: 'id'|'handle'|'user', value: string}|null} how to reach a channel from the festival's or MusicBrainz's link */
export function parseChannelUrl(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const parts = u.pathname.split('/').filter(Boolean).map((p) => decodeURIComponent(p));
  if (parts[0] === 'channel' && /^UC[A-Za-z0-9_-]{22}$/.test(parts[1] ?? '')) return { kind: 'id', value: parts[1] };
  if (parts[0]?.startsWith('@') && parts[0].length > 1) return { kind: 'handle', value: parts[0] };
  if (parts[0] === 'user' && parts[1]) return { kind: 'user', value: parts[1] };
  return null;
}

/** The uploads playlist of a channel id: UU + the id without its UC prefix. */
export const uploadsPlaylistId = (channelId) => `UU${channelId.slice(2)}`;

// ---------------------------------------------------------------- budget and API

export function createBudget({ searches, otherUnits }) {
  const used = { searches: 0, other: 0 };
  return {
    used,
    units: () => used.searches * YT_SEARCH_COST + used.other,
    canSearch: () => used.searches < searches,
    canOther: () => used.other < otherUnits,
    chargeSearch: () => void used.searches++,
    chargeOther: () => void used.other++,
    limits: { searches, otherUnits },
  };
}

/**
 * Judge a YouTube answer. A spent quota or a bad key stops the stage (they are thrown, never cached).
 * 200 and 404 (a missing playlist or channel) are answers.
 */
export function youtubeClassify(status, body) {
  if (body === null) return 'retry';
  if (status === 200 || status === 404) return 'ok';
  const reason = body?.error?.errors?.[0]?.reason ?? body?.error?.status ?? '';
  if (QUOTA_REASONS.has(reason) || status === 429) throw new StageStop(`YouTube quota reached (${reason || `HTTP ${status}`}); progress is saved, run again after midnight Pacific`);
  if (FATAL_REASONS.has(reason)) throw new ApiError(`YouTube refused the request (HTTP ${status}, ${reason})`, { status, abort: true });
  return status >= 500 ? 'retry' : 'fail';
}

/**
 * The YouTube Data API calls this stage uses, with the budgets enforced. The key goes only in the X-goog-api-key
 * header; cache keys and errors never contain it.
 * @param {object} opts
 * @param {string} opts.apiKey
 * @param {ReturnType<typeof createBudget>} opts.budget
 * @param {string|null} [opts.cacheDir]
 * @param {string} [opts.date] cache keys of searches carry it, so a cached search never outlives its day
 */
export function createYouTubeApi({ apiKey, budget, cacheDir = null, date = '', fetchImpl, sleep, now, useCache = true, log }) {
  const client = createClient({
    cacheDir,
    minIntervalMs: YT_MIN_INTERVAL_MS,
    headers: { 'X-goog-api-key': apiKey },
    maxAttempts: 3,
    timeoutMs: 30000,
    useCache,
    ...(fetchImpl && { fetchImpl }),
    ...(sleep && { sleep }),
    ...(now && { now }),
    ...(log && { log }),
  });

  async function call(endpoint, params, search) {
    if (search ? !budget.canSearch() : !budget.canOther()) throw new StageStop(`${search ? 'search' : 'request'} budget for this run is spent`);
    const qs = new URLSearchParams(params).toString();
    const path = `${endpoint}?${qs}`;
    try {
      const res = await client.getJson(`${YT_API}/${path}`, { cacheKey: `yt:${search ? date : 'any'}:${path}`, classify: youtubeClassify });
      if (!res.cached) (search ? budget.chargeSearch : budget.chargeOther)();
      return res;
    } catch (err) {
      const safe = new ApiError(redactKey(err.message, apiKey), { status: err.status, abort: err.abort });
      if (err.clean) safe.clean = true;
      throw safe;
    }
  }

  return {
    stats: client.stats,
    /** search.list, type=video, up to 50 results: 100 units */
    searchVideos: async (query) =>
      (await call('search', { part: 'snippet', type: 'video', maxResults: '50', q: query }, true)).body,
    /** channels.list for up to 50 ids: 1 unit */
    channels: async (ids, part = 'snippet') => (await call('channels', { part, id: ids.join(',') }, false)).body,
    channelByHandle: async (handle) => (await call('channels', { part: 'contentDetails', forHandle: handle }, false)).body,
    channelByUsername: async (user) => (await call('channels', { part: 'contentDetails', forUsername: user }, false)).body,
    /** playlistItems.list: 1 unit; a missing playlist answers 404 and gives an empty body */
    playlistItems: async (playlistId, pageToken) =>
      (await call('playlistItems', { part: 'snippet', maxResults: '50', playlistId, ...(pageToken && { pageToken }) }, false)).body,
  };
}

/**
 * Titles of the first `max` videos on an artist's official channel, from the link the festival or MusicBrainz gave.
 * A link that cannot be resolved gives [].
 */
export async function officialVideoTitles(api, url, max = 100) {
  const target = parseChannelUrl(url);
  if (!target) return [];
  let playlistId;
  if (target.kind === 'id') playlistId = uploadsPlaylistId(target.value);
  else {
    const body = target.kind === 'handle' ? await api.channelByHandle(target.value) : await api.channelByUsername(target.value);
    playlistId = body?.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
    if (!playlistId) return [];
  }
  const titles = [];
  let pageToken;
  while (titles.length < max) {
    const body = await api.playlistItems(playlistId, pageToken);
    for (const item of Array.isArray(body?.items) ? body.items : []) if (typeof item?.snippet?.title === 'string') titles.push(item.snippet.title);
    pageToken = body?.nextPageToken;
    if (!pageToken) break;
  }
  return titles.slice(0, max);
}

/** MusicBrainz recording titles for an artist: up to MB_RECORDING_PAGES pages of 100. `get(path)` returns the parsed body. */
export async function musicbrainzTitles(get, mbid) {
  const titles = [];
  for (let page = 0; page < MB_RECORDING_PAGES; page++) {
    const body = await get(`recording?artist=${mbid}&limit=100&offset=${page * 100}&fmt=json`);
    titles.push(...parseRecordingTitles(body));
    const total = Number(body?.['recording-count']);
    if (!Number.isFinite(total) || (page + 1) * 100 >= total) break;
  }
  return titles;
}
