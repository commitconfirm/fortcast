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
import { festivalLinksFor } from './festival.js';
import { processItems } from './stage.js';
import {
  MB_RECORDING_PAGES,
  YT_CACHE_MAX_AGE_DAYS,
  YT_LOOSE_TITLE_CHARS,
  YT_SHIP_MAX_AGE_DAYS,
  YT_FEW_KNOWN_TITLES,
  YT_MAX_PLAYLISTS,
  YT_MIN_INTERVAL_MS,
  YT_MIN_OWNED_VIDEOS,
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

const BRACKETS = /[([{][^)\]}]*[)\]}]/g;
// Words that name a kind of upload, not a song, when they stand alone between separators in a video title.
const VIDEO_NOISE = new Set([
  'official', 'official video', 'official music video', 'official audio', 'official lyric video', 'official visualizer',
  'audio', 'video', 'music video', 'lyric video', 'lyrics', 'visualizer', 'live', 'teaser', 'trailer',
]);

/** The song a title names without bracketed parts or a " - suffix" ("Idaho - Live at Palisade Studios" -> "idaho"). */
export const strippedTitle = (title) => normalizeName(decodeEntities(title).replace(BRACKETS, ' ').replace(/\s+-\s+.*$/, ''));
/** The whole title, normalised. */
export const fullTitle = (title) => normalizeName(decodeEntities(title));

/**
 * What an official-channel video title can name: its parts between " - ", "|" or ": " once bracketed parts are gone,
 * without the artist's own name and without words like "Official Video". "Fat Dog - Running (Official Video)" -> {"running"}.
 */
export function videoSongKeys(title, artistKey) {
  const parts = decodeEntities(title).replace(BRACKETS, ' ').split(/\s+[-\u2013\u2014|]\s+|\s*\|\s*|:\s+/);
  return parts.map((p) => normalizeName(p)).filter((k) => k && k !== artistKey && !VIDEO_NOISE.has(k));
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
 * @param {string} artistName the artist's own name never counts as a song
 * @returns {{mb: Map<string, Set<string>>, videos: Set<string>, keys: Set<string>, total: number}}
 *   mb: stripped title -> the full titles seen for it; videos: song keys read from video titles;
 *   keys: every key, for the shared-title check; total: distinct songs known
 */
export function buildKnown(mbTitles, videoTitles, artistName = '') {
  const artistKey = normalizeName(artistName);
  const mb = new Map();
  for (const t of mbTitles) {
    const stripped = strippedTitle(t);
    if (!stripped || stripped === artistKey) continue;
    if (!mb.has(stripped)) mb.set(stripped, new Set());
    mb.get(stripped).add(fullTitle(t));
  }
  const videos = new Set();
  for (const t of videoTitles) for (const k of videoSongKeys(t, artistKey)) videos.add(strippedTitle(k) || k);
  const keys = new Set([...mb.keys(), ...videos]);
  return { mb, videos, keys, total: keys.size };
}

/**
 * Who holds which known title, for the shared-title check. Titles several lineup artists hold prove nothing.
 * @param {{n: number, keys: Iterable<string>}[]} entries every artist's known keys
 * @returns {Map<string, Set<number>>}
 */
export function titleOwners(entries) {
  const owners = new Map();
  for (const { n, keys } of entries) for (const k of keys) (owners.get(k) ?? owners.set(k, new Set()).get(k)).add(n);
  return owners;
}

/** The titles another lineup artist also holds, as a set-like with `has`. */
export const sharedWith = (owners, n) => ({ has: (k) => [...(owners.get(k) ?? [])].some((o) => o !== n) });

/**
 * Which of a candidate's song titles name a known song of this artist.
 * Both sides are compared as stripped titles by equality, never by substring. A title that is the artist's own name,
 * is under 4 characters or is shared with another lineup artist never counts. A MusicBrainz match needs a stripped
 * title of 6 or more characters unless the full titles are equal too. An official-channel match (the song read from
 * a video title) needs 6 or more.
 * @returns {{ids: string[], sources: ('musicbrainz'|'channel')[]}} ids: one stripped title per distinct song
 */
export function candidateHits(titles, known, shared = new Set(), artistName = '') {
  const artistKey = normalizeName(artistName);
  const ids = new Set();
  const sources = new Set();
  for (const title of titles) {
    const stripped = strippedTitle(title);
    const full = fullTitle(title);
    if (stripped.length < YT_MIN_TITLE_CHARS || stripped === artistKey || full === artistKey || shared.has(stripped)) continue;
    const seen = known.mb.get(stripped);
    const viaMb = Boolean(seen) && (stripped.length >= YT_LOOSE_TITLE_CHARS || seen.has(full));
    const viaChannel = stripped.length >= YT_LOOSE_TITLE_CHARS && known.videos.has(stripped);
    if (!viaMb && !viaChannel) continue;
    ids.add(stripped);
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

/** An id from an override (even a null one: the owner said none), from MusicBrainz or from the festival's own link is never touched. */
export const hasOtherYoutubeMusicId = (record, override) =>
  'youtubeMusic' in (override.ids ?? {}) || Boolean(record.ids?.youtubeMusic) || Boolean(festivalLinksFor(record).ids.youtubeMusic);

/** True when a searched id may ship: verified at most YT_SHIP_MAX_AGE_DAYS before `date`. With no date nothing expires. */
export const searchedIdIsFresh = (ytTopic, date) => Boolean(ytTopic?.id) && (!date || (typeof ytTopic.verified === 'string' && daysBetween(ytTopic.verified, date) <= YT_SHIP_MAX_AGE_DAYS));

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
 * Apply a channels.list answer to the records whose ids were asked for. Throws, changing nothing, when the answer is
 * not a well-formed list or returns fewer than half of several ids.
 * @param {object[]} records records with ytTopic
 * @param {object} body channels.list?part=snippet&id=... answer
 * @param {string} date
 * @returns {{kept: number, removed: number}}
 */
export function applyRefresh(records, body, date) {
  // An error body, a missing items list or an empty answer for several ids says nothing about the channels: change nothing.
  if (!Array.isArray(body?.items)) throw new ApiError('unexpected channels answer; nothing changed');
  if (records.length > 1 && body.items.length * 2 < records.length) throw new ApiError(`channels answer returned ${body.items.length} of ${records.length} ids; nothing changed`);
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
 * @param {object} deps {known(record): Promise<known>, search(name): Promise<object>, sharedFor(record): set-like, or shared}
 * @param {string} date
 * @returns {Promise<{searched: boolean, decision?: object}>} searched false: no known titles, nothing spent, nothing recorded
 */
export async function findTopicChannel(record, deps, date) {
  const known = await deps.known(record);
  if (known.total === 0) return { searched: false };
  const body = await deps.search(record.name);
  const shared = deps.sharedFor ? deps.sharedFor(record) : (deps.shared ?? new Set());
  const candidates = parseCandidates(body, record.name).map((c) => {
    const h = candidateHits(c.titles, known, shared, record.name);
    return { channelId: c.channelId, hits: h.ids, sources: h.sources };
  });
  const decision = decide(candidates, known.total);
  record.ytTopicSearch = { searched: date, result: decision.status, ...(decision.status === 'ambiguous' && { candidates: decision.candidates }) };
  if (decision.status === 'accepted') {
    record.ytTopic = { id: decision.channelId, source: 'search', found: date, verified: date, hits: decision.hits, evidence: decision.evidence };
  }
  return { searched: true, decision };
}

// ---------------------------------------------------------------- playlist pass

const RELEASE_TITLE = /\b(albums?|eps?|singles?|discography|releases?|lps?|(?:19|20)\d{2})\b/i;

/**
 * The playlists of an artist's own channel worth scanning: at most YT_MAX_PLAYLISTS, those whose title suggests
 * releases (album, EP, single, discography, release, a year, the artist's name) first, the rest in the API's order.
 * @param {object} body playlists.list answer
 * @param {string} name the artist
 * @returns {{id: string, title: string}[]}
 */
export function orderPlaylists(body, name) {
  const key = normalizeName(name);
  const all = (Array.isArray(body?.items) ? body.items : [])
    .filter((p) => typeof p?.id === 'string' && p.id)
    .map((p) => ({ id: p.id, title: decodeEntities(p.snippet?.title) }));
  const preferred = (p) => RELEASE_TITLE.test(p.title) || (key !== '' && normalizeName(p.title).includes(key));
  return [...all.filter(preferred), ...all.filter((p) => !preferred(p))].slice(0, YT_MAX_PLAYLISTS);
}

/**
 * Add the videos in `items` that sit on a channel titled exactly "<name> - Topic" to `owned`
 * (channel id -> video id -> song title). Videos on any other channel are ignored.
 * @param {object[]} items playlistItems.list items
 * @param {string} name
 * @param {Map<string, Map<string, string>>} owned
 */
export function topicVideosIn(items, name, owned) {
  for (const it of Array.isArray(items) ? items : []) {
    const s = it?.snippet;
    const channelId = s?.videoOwnerChannelId;
    const videoId = s?.resourceId?.videoId;
    if (typeof channelId !== 'string' || typeof videoId !== 'string' || !isTopicTitleOf(s.videoOwnerChannelTitle, name)) continue;
    if (!owned.has(channelId)) owned.set(channelId, new Map());
    owned.get(channelId).set(videoId, decodeEntities(s.title));
  }
}

/**
 * Accept a channel from the playlist pass or say why not. Pure. `owned` holds only channels titled exactly
 * "<Artist> - Topic". Accepted only when exactly one such channel exists (a second, even with one video, makes it
 * ambiguous), it owns at least YT_MIN_OWNED_VIDEOS distinct videos and no other lineup artist holds its id.
 * @param {Map<string, Map<string, string>>} owned
 * @param {(channelId: string) => boolean} taken true when a different lineup artist already has this id
 * @returns {{status: 'accepted', channelId: string, videos: number} | {status: 'ambiguous', candidates: number} | {status: 'no-topic'|'one-video'|'taken'}}
 */
export function decidePlaylistPass(owned, taken) {
  if (owned.size === 0) return { status: 'no-topic' };
  if (owned.size > 1) return { status: 'ambiguous', candidates: owned.size };
  const [[channelId, videos]] = [...owned];
  if (videos.size < YT_MIN_OWNED_VIDEOS) return { status: 'one-video' };
  if (taken(channelId)) return { status: 'taken' };
  return { status: 'accepted', channelId, videos: videos.size };
}

/** Every YouTube Music id held by an active artist, from any source: channel id -> set of artist numbers. */
export function usedYoutubeIds(records, ov) {
  const used = new Map();
  for (const r of records) {
    const ids = [r.ytTopic?.id, r.ids?.youtubeMusic, festivalLinksFor(r).ids.youtubeMusic, ov(r).ids?.youtubeMusic];
    for (const id of ids) if (typeof id === 'string' && id) (used.get(id) ?? used.set(id, new Set()).get(id)).add(r.n);
  }
  return used;
}

const festivalYoutubeLink = (record) => (typeof record.festival?.links?.youtube === 'string' ? record.festival.links.youtube : null);

/** True when the playlist pass should look at this artist: a festival YouTube link it can follow, no id from anywhere, not looked at within YT_REFRESH_AFTER_DAYS. */
export function needsYoutubePlaylistPass(record, override, date) {
  if (record.removed || hasOtherYoutubeMusicId(record, override) || record.ytTopic) return false;
  const link = festivalYoutubeLink(record);
  if (!link || !parseChannelUrl(link)) return false;
  const p = record.ytPlaylistPass;
  return !p || daysBetween(p.examined, date) >= YT_REFRESH_AFTER_DAYS;
}

/**
 * The first-pass lookup for one artist: read the artist's own playlists and accept the Topic channel that owns their
 * tracks (see decidePlaylistPass). Throws, record unchanged, when any call fails. Costs 1 unit for a handle or user
 * link, 1 for the playlists and 1 per playlist scanned (at most YT_MAX_PLAYLISTS, first page of 50 items each).
 * @param {object} record
 * @param {object} deps {api, taken(channelId), knownPeek?(record)}; knownPeek (cache only) adds a title-hit count, never required
 * @returns {Promise<{examined: boolean, decision?: object}>} examined false: the link could not be resolved, nothing recorded
 */
export async function findTopicFromPlaylists(record, deps, date) {
  const target = parseChannelUrl(festivalYoutubeLink(record) ?? '');
  if (!target) return { examined: false };
  let channelId = target.value;
  if (target.kind !== 'id') {
    const body = target.kind === 'handle' ? await deps.api.channelByHandle(target.value) : await deps.api.channelByUsername(target.value);
    channelId = body?.items?.[0]?.id;
    if (typeof channelId !== 'string' || !channelId) return { examined: false };
  }
  const playlists = orderPlaylists(await deps.api.playlistsOf(channelId), record.name);
  const owned = new Map();
  let decision = { status: 'no-topic' };
  for (const p of playlists) {
    topicVideosIn((await deps.api.playlistItems(p.id))?.items, record.name, owned);
    decision = decidePlaylistPass(owned, deps.taken);
    if (!['no-topic', 'one-video'].includes(decision.status)) break;
  }
  record.ytPlaylistPass = { examined: date, result: decision.status, ...(decision.status === 'ambiguous' && { candidates: decision.candidates }) };
  if (decision.status === 'accepted') {
    record.ytTopic = { id: decision.channelId, source: 'playlist', found: date, verified: date, videos: decision.videos };
    const known = deps.knownPeek ? await deps.knownPeek(record) : null;
    if (known && known.total > 0) record.ytTopic.titleHits = candidateHits([...owned.get(decision.channelId).values()], known, new Set(), record.name).ids.length;
  }
  return { examined: true, decision };
}

/**
 * Run the playlist pass over the artists that need it, one after another, stopping when the "other units" budget or
 * the daily quota is spent. `save` is called while running and at the end, so progress is never lost.
 * @param {object} args {records, api, ov, used, date, save?, log?, key?, knownPeek?}; `used` is usedYoutubeIds(...), updated as ids are accepted
 */
export async function runPlaylistPass({ records, api, ov, used, date, save = () => {}, log = () => {}, key = '', knownPeek }) {
  const todo = records.filter((r) => needsYoutubePlaylistPass(r, ov(r), date));
  const tally = { eligible: todo.length, examined: 0, accepted: 0, ambiguous: 0, failed: 0, notReached: 0, stopped: null };
  if (!todo.length) return tally;
  const result = await processItems(
    todo,
    async (record) => {
      const taken = (id) => [...(used.get(id) ?? [])].some((n) => n !== record.n);
      const res = await findTopicFromPlaylists(record, { api, taken, knownPeek }, date);
      if (!res.examined) return;
      tally.examined++;
      if (res.decision.status === 'accepted') {
        tally.accepted++;
        (used.get(record.ytTopic.id) ?? used.set(record.ytTopic.id, new Set()).get(record.ytTopic.id)).add(record.n);
      }
      if (res.decision.status === 'ambiguous') tally.ambiguous++;
    },
    {
      save,
      onError: (r, err) => {
        log(`  playlist pass, ${r.name}: ${redactKey(err.message, key)}`);
        if (err.abort) tally.stopped = err;
      },
    }
  );
  tally.failed = result.failed.length - (tally.stopped ? 1 : 0);
  tally.notReached = result.notReached.length;
  if (result.aborted && !tally.stopped) tally.stopped = new ApiError(result.aborted, { abort: true });
  return tally;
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
 * Judge a YouTube answer for one endpoint. A spent quota or a bad key stops the stage (thrown, never cached).
 * 200 is an answer; 404 is an answer only for playlistItems (a hidden or missing playlist), for no other endpoint.
 * @param {string} endpoint
 * @param {{requireItems?: boolean}} [opts] requireItems: a 200 must carry an `items` array
 */
export const youtubeClassifier = (endpoint, { requireItems = false } = {}) => (status, body) => {
  if (body === null) return 'retry';
  if (status === 200) return requireItems && !Array.isArray(body?.items) ? 'fail' : 'ok';
  if (status === 404 && endpoint === 'playlistItems') return 'ok';
  const reason = body?.error?.errors?.[0]?.reason ?? body?.error?.status ?? '';
  if (QUOTA_REASONS.has(reason) || status === 429) throw new StageStop(`YouTube quota reached (${reason || `HTTP ${status}`}); progress is saved, run again after midnight Pacific`);
  if (FATAL_REASONS.has(reason)) throw new ApiError(`YouTube refused the request (HTTP ${status}, ${reason})`, { status, abort: true });
  return status >= 500 ? 'retry' : 'fail';
};

/**
 * The YouTube Data API calls this stage uses, with the budgets enforced. The key goes only in the X-goog-api-key
 * header; cache keys and errors never contain it. Every network attempt, a retry included, is charged before it is
 * sent; an answer from the cache costs nothing. Cached answers expire after YT_CACHE_MAX_AGE_DAYS (and a search is
 * cached under its day), so nothing from the API is reused beyond YouTube's 30-day limit.
 * @param {object} opts
 * @param {string} opts.apiKey
 * @param {ReturnType<typeof createBudget>} opts.budget
 * @param {string|null} [opts.cacheDir]
 * @param {string} [opts.date]
 * @param {boolean} [opts.cacheOnly] answer from the cache only: a miss gives a null body, nothing is sent or charged
 */
export function createYouTubeApi({ apiKey, budget, cacheDir = null, date = '', fetchImpl, sleep, now, useCache = true, log, cacheOnly = false }) {
  let exhausted = false;
  const realFetch = fetchImpl ?? ((...a) => fetch(...a));
  const countingFetch = async (url, init) => {
    const isSearch = String(url).startsWith(`${YT_API}/search?`);
    if (isSearch ? !budget.canSearch() : !budget.canOther()) {
      exhausted = true;
      throw new Error('budget spent');
    }
    (isSearch ? budget.chargeSearch : budget.chargeOther)();
    return realFetch(url, init);
  };
  const client = createClient({
    cacheDir,
    minIntervalMs: YT_MIN_INTERVAL_MS,
    headers: { 'X-goog-api-key': apiKey },
    maxAttempts: 3,
    timeoutMs: 30000,
    useCache,
    maxAgeMs: YT_CACHE_MAX_AGE_DAYS * 86400000,
    fetchImpl: countingFetch,
    ...(sleep && { sleep }),
    ...(now && { now }),
    ...(log && { log }),
  });

  async function call(endpoint, params, { fresh = false, requireItems = false } = {}) {
    const search = endpoint === 'search';
    const qs = new URLSearchParams(params).toString();
    const path = `${endpoint}?${qs}`;
    const cacheKey = `yt:${search ? date : 'any'}:${path}`;
    const classify = youtubeClassifier(endpoint, { requireItems });
    if (!fresh) {
      const hit = client.peek(cacheKey, classify);
      if (hit) return hit;
    }
    if (cacheOnly) return { status: 0, body: null, cached: false };
    if (search ? !budget.canSearch() : !budget.canOther()) throw new StageStop(`${search ? 'search' : 'request'} budget for this run is spent`);
    exhausted = false;
    try {
      return await client.getJson(`${YT_API}/${path}`, { cacheKey, classify, fresh: true });
    } catch (err) {
      const safe = exhausted
        ? new StageStop(`${search ? 'search' : 'request'} budget for this run is spent`)
        : new ApiError(redactKey(err.message, apiKey), { status: err.status, abort: err.abort });
      if (err.clean) safe.clean = true;
      throw safe;
    }
  }

  return {
    stats: client.stats,
    /** search.list, type=video, up to 50 results: 100 units */
    searchVideos: async (query) => (await call('search', { part: 'snippet', type: 'video', maxResults: '50', q: query })).body,
    /** channels.list for up to 50 ids: 1 unit. fresh: skip the cache (a re-check must see today's answer). The answer must carry an items list. */
    channels: async (ids, { fresh = false } = {}) => (await call('channels', { part: 'snippet', id: ids.join(',') }, { fresh, requireItems: true })).body,
    channelByHandle: async (handle) => (await call('channels', { part: 'contentDetails', forHandle: handle })).body,
    channelByUsername: async (user) => (await call('channels', { part: 'contentDetails', forUsername: user })).body,
    /** playlistItems.list: 1 unit; a missing playlist answers 404 and gives an empty body */
    /** playlists.list for one channel, first page of 50: 1 unit. The answer must carry an items list. */
    playlistsOf: async (channelId) => (await call('playlists', { part: 'snippet', channelId, maxResults: '50' }, { requireItems: true })).body,
    playlistItems: async (playlistId, pageToken) =>
      (await call('playlistItems', { part: 'snippet', maxResults: '50', playlistId, ...(pageToken && { pageToken }) })).body,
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
