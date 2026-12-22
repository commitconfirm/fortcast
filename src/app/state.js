// Everything about the main page that can be decided without a DOM: pool -> matches -> recommendations -> what each
// list shows, the wording of reasons, band grouping, autocomplete suggestions, example validation, share picks, the
// wording of the playlist panel (before, during and after making a playlist), the wording and expiry of the YouTube
// Music import, the wording of the Apple Music import, and dev diagnostics. Pure functions over plain data, unit tested in tests/app-state.test.js. The UI modules in src/ui/
// only render what these return.

import { normalizeName } from '../core/normalize.js';
import { addPicked, addTyped, clearSource, MAX_POOL_ENTRIES, SOURCE_PICKED, SOURCE_TYPED } from '../core/pool.js';
import { matchPool } from '../core/match.js';
import { recommend, BAND_GOOD, BAND_STRONG } from '../core/recommend.js';
import { appleLibraryPlaylistUrl, listenLinks, spotifyArtistUrl } from '../core/links.js';
import { decodeShare, encodeShare } from '../core/share.js';
import { LEFT_OUT, MAX_PLAYLIST_ARTISTS, TRACKS_PER_ARTIST, planEstimate } from '../core/playlist.js';

/** Sources the visitor adds one artist at a time; everything else is a library import shown as one summary chip. */
export const MANUAL_SOURCES = [SOURCE_TYPED, SOURCE_PICKED];
export const LIBRARY_LABELS = { spotify: 'Spotify library', youtube: 'YouTube Music', apple: 'Apple Music' };

const LIBRARY_SERVICES = { spotify: 'spotify', youtube: 'youtubeMusic', apple: 'appleMusic' };

/**
 * The listen service a finished library import switches to: that library's own service, but only while the visitor has
 * no saved service and no other library is connected (so it was the first). The switch saves the service, so it happens at most once.
 * @param {string} sourceId pool source id of the import: 'spotify', 'youtube' or 'apple'
 * @param {boolean} hasSavedService whether a service choice is already stored
 * @param {boolean} [otherLibraryConnected] whether another library's artists are already in the pool
 * @returns {string|null} a service id, or null to leave the service alone
 */
export function serviceForImport(sourceId, hasSavedService, otherLibraryConnected = false) {
  if (hasSavedService || otherLibraryConnected || !Object.hasOwn(LIBRARY_SERVICES, sourceId)) return null;
  return LIBRARY_SERVICES[sourceId];
}

/**
 * Large libraries saturate the absolute bands (seen with a 1,300-artist library): with this many pool artists or more, and
 * more than RELATIVE_STRONG results in the strong band, the bands are assigned by rank instead.
 */
export const LARGE_POOL = 100;

/** What "unconfirmed" means: shown above the Playing Treefort list and in the badge's pop-up. */
export const UNCONFIRMED_NOTE = '“unconfirmed” means we matched by name, or our link to the festival act is not verified. Check before you go.';
export const RELATIVE_STRONG = 10;
export const RELATIVE_GOOD = 10;

export const BAND_LABELS = { strong: 'Strong match', good: 'Good match', 'worth-a-listen': 'Worth a listen' };
const BAND_ORDER = ['strong', 'good', 'worth-a-listen'];

const EMPTY_SIMILARITY = Object.freeze({
  size: 0,
  has: () => false,
  edgesFor: () => [],
  nameFor: () => null,
  search: () => [],
});

const isManual = (entry) => entry.sources.some((s) => MANUAL_SOURCES.includes(s));

/** "1,341" — fixed locale so output does not depend on the visitor's settings or the test machine. */
export const formatCount = (n) => Number(n).toLocaleString('en-US');

/** "1,341 artists" */
export function artistCountText(count) {
  return `${formatCount(count)} artist${count === 1 ? '' : 's'}`;
}

/** "YouTube Music · 1,341 artists" */
export function libraryChipText(label, count) {
  return `${label} · ${artistCountText(count)}`;
}

/**
 * Where the Spotify library chip links back to: the visitor's Liked Songs on Spotify, the main part of the import.
 * Spotify's Design & Branding Guidelines ask that Spotify data link back to Spotify and carry its logo.
 */
export const SPOTIFY_LIBRARY_URL = 'https://open.spotify.com/collection/tracks';

/** Pool entries that came from one library source: the number the chip shows. */
export function libraryCount(pool, sourceId) {
  return pool.entries.filter((e) => e.sources.includes(sourceId)).length;
}

/**
 * The status line after a library import. `count` must be the pool's own count for the source (libraryCount), so it
 * matches the chip; the imported item count can be higher because artists that share a normalised name merge.
 * @param {{ count: number, songs: number, missing?: string[] }} p missing: optional parts that failed, e.g. 'top artists'
 * @returns {string}
 */
export function importSummaryText({ count, songs, missing = [] }) {
  if (!count) return 'Your Spotify library had no artists to add.';
  const parts = [`${formatCount(songs)} liked song${songs === 1 ? '' : 's'}`];
  if (!missing.includes('top artists')) parts.push('your top artists');
  if (!missing.includes('followed artists')) parts.push('the artists you follow');
  let text = `Imported ${formatCount(count)} artist${count === 1 ? '' : 's'} from ${joinNames(parts)}.`;
  if (missing.length) text += ` Your ${missing.join(' and ')} could not be read, so they were left out.`;
  return text;
}

/**
 * What the "My artists" area shows: one chip per hand-added artist, and one summary chip per library source.
 * @param {{ entries: object[] }} pool
 * @returns {{ manual: { key: string, name: string }[], libraries: { sourceId: string, label: string, count: number, text: string,
 *   brand: 'spotify'|null, link: { url: string, text: string, label: string }|null }[] }}
 *   brand: the chip shows that service's logo before the text; link: a link back to the service
 */
export function poolChips(pool) {
  const manual = [];
  const counts = new Map();
  for (const e of pool.entries) {
    if (isManual(e)) manual.push({ key: e.key, name: e.name });
    for (const s of e.sources) if (!MANUAL_SOURCES.includes(s)) counts.set(s, (counts.get(s) ?? 0) + 1);
  }
  const libraries = [...counts].map(([sourceId, count]) => {
    const label = LIBRARY_LABELS[sourceId] ?? sourceId;
    if (sourceId === 'spotify') {
      // The Spotify logo names the source (it must not stand in for a word), so the text is only the count.
      return { sourceId, label, count, text: artistCountText(count), brand: 'spotify', link: { url: SPOTIFY_LIBRARY_URL, text: 'Open Spotify', label: 'Open Spotify to see your Liked Songs' } };
    }
    return { sourceId, label, count, text: libraryChipText(label, count), brand: null, link: null };
  });
  return { manual, libraries };
}

/**
 * How a name the visitor typed or tapped resolves. `pending` means the similarity index is not loaded yet.
 * @returns {{ kind: 'lineup', artist: object } | { kind: 'outside', name: string } | { kind: 'unknown' } | { kind: 'pending' }}
 */
export function resolveName(name, lineup, similarity) {
  const key = normalizeName(name);
  if (!key) return { kind: 'unknown' };
  const artist = lineup.byKey(key);
  if (artist) return { kind: 'lineup', artist };
  if (!similarity) return { kind: 'pending' };
  return similarity.has(key) ? { kind: 'outside', name: similarity.nameFor(key) } : { kind: 'unknown' };
}

/**
 * Add an artist by name (typed and submitted, or an example chip). Unknown names are not added.
 * @returns {{ pool: object, outcome: 'added'|'already'|'unknown'|'pending', name: string }}
 */
export function addByName(pool, name, lineup, similarity) {
  const r = resolveName(name, lineup, similarity);
  if (r.kind === 'unknown' || r.kind === 'pending') return { pool, outcome: r.kind, name: String(name ?? '').trim() };
  return r.kind === 'lineup' ? addSuggestion(pool, { kind: 'lineup', n: r.artist.n, name: r.artist.name }) : addSuggestion(pool, { kind: 'outside', name: r.name });
}

/**
 * Add an autocomplete suggestion.
 * @param {{ entries: object[] }} pool
 * @param {{ kind: 'lineup'|'outside', name: string, n?: number }} suggestion
 * @returns {{ pool: object, outcome: 'added'|'already', name: string }}
 */
export function addSuggestion(pool, suggestion) {
  const key = normalizeName(suggestion.name);
  const existing = pool.entries.find((e) => e.key === key);
  if (existing && isManual(existing)) return { pool, outcome: 'already', name: existing.name };
  const next = suggestion.kind === 'lineup' ? addPicked(pool, { n: suggestion.n, name: suggestion.name }) : addTyped(pool, suggestion.name);
  return { pool: next, outcome: 'added', name: suggestion.name };
}

/**
 * Example chips that resolve to something. Before the similarity index loads, names that are not on the lineup
 * are kept (they are re-checked once it loads).
 * @param {string[]} names
 * @returns {string[]}
 */
export function validExamples(names, lineup, similarity) {
  return (Array.isArray(names) ? names : []).filter((n) => typeof n === 'string' && resolveName(n, lineup, similarity).kind !== 'unknown');
}

/**
 * Autocomplete over both indexes: lineup artists first (marked as playing), then outside artists.
 * @returns {{ id: string, kind: 'lineup'|'outside', name: string, n?: number }[]}
 */
export function suggestions(query, lineup, similarity, { limit = 8, lineupMax = 4 } = {}) {
  const out = [];
  for (const hit of lineup.search(query, { limit: lineupMax })) out.push({ id: `l${hit.n}`, kind: 'lineup', name: hit.name, n: hit.n });
  if (similarity && out.length < limit) {
    const seen = new Set(out.map((s) => normalizeName(s.name)));
    for (const hit of similarity.search(query, { limit: limit - out.length + lineupMax })) {
      if (out.length >= limit) break;
      if (seen.has(hit.key)) continue;
      out.push({ id: `o${hit.key}`, kind: 'outside', name: hit.name });
    }
  }
  return out;
}

/**
 * Matches and recommendations for a pool. Without the similarity index (still loading) outside artists contribute
 * nothing and nothing is reported as "no data".
 * @returns {{ matches: object[], recommendations: object[], noData: { key: string, name: string }[], stats: object }}
 *   noData lists only artists the visitor added by hand (never library imports).
 */
export function computeResults(pool, lineup, similarity) {
  const matches = matchPool(pool, lineup);
  const r = recommend(pool, lineup, similarity ?? EMPTY_SIMILARITY);
  const manualKeys = new Set(pool.entries.filter(isManual).map((e) => e.key));
  const noData = similarity ? r.noData.filter((e) => manualKeys.has(e.key)) : [];
  return { matches, recommendations: r.recommendations, noData, stats: r.stats };
}

/** "A", "A and B", "A, B and C" */
export function joinNames(names) {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/**
 * The reason line under a recommendation.
 * @param {{ reasons: { name: string, kind: 'outside'|'lineup' }[] }} rec
 * @returns {string} e.g. "because you like Loathe, Deftones and Jawbox"
 */
export function reasonText(rec) {
  const reasons = Array.isArray(rec?.reasons) ? rec.reasons : [];
  if (!reasons.length) return '';
  if (reasons.length === 1 && reasons[0].kind === 'lineup') return `because you like ${reasons[0].name}, who is also playing`;
  return `because you like ${joinNames(reasons.map((r) => r.name))}`;
}

/**
 * The reason line as pieces, so names that came from a Spotify import can link to their Spotify page.
 * Joined, the pieces' text equals reasonText(rec).
 * @param {{ reasons: { name: string, kind: 'outside'|'lineup', spotifyId?: string }[] }} rec
 * @returns {{ text: string, url?: string }[]}
 */
export function reasonParts(rec) {
  const reasons = Array.isArray(rec?.reasons) ? rec.reasons : [];
  if (!reasons.length) return [];
  const name = (r) => {
    const url = spotifyArtistUrl(r.spotifyId);
    return url ? { text: r.name, url } : { text: r.name };
  };
  if (reasons.length === 1 && reasons[0].kind === 'lineup') return [{ text: 'because you like ' }, name(reasons[0]), { text: ', who is also playing' }];
  const out = [{ text: 'because you like ' }];
  reasons.forEach((r, i) => {
    if (i > 0) out.push({ text: i === reasons.length - 1 ? ' and ' : ', ' });
    out.push(name(r));
  });
  return out;
}

/** Whether a pool this large has saturated the absolute bands, so bands should go by rank. */
export function useRelativeBands(poolSize, recommendations) {
  return poolSize >= LARGE_POOL && recommendations.filter((r) => r.score >= BAND_STRONG).length > RELATIVE_STRONG;
}

/**
 * Group recommendations under band headings, in score order; empty groups are left out.
 * @param {{ score: number, band: string }[]} recommendations sorted best first
 * @param {{ relative?: boolean }} [options] rank-based bands: the first RELATIVE_STRONG strong, the next RELATIVE_GOOD good
 * @returns {{ band: string, label: string, items: object[] }[]}
 */
export function groupByBand(recommendations, { relative = false } = {}) {
  const groups = new Map(BAND_ORDER.map((b) => [b, []]));
  recommendations.forEach((r, i) => {
    let band = r.band;
    if (relative) band = i < RELATIVE_STRONG ? 'strong' : i < RELATIVE_STRONG + RELATIVE_GOOD ? 'good' : 'worth-a-listen';
    (groups.get(band) ?? groups.get('worth-a-listen')).push(r);
  });
  return BAND_ORDER.filter((b) => groups.get(b).length).map((b) => ({ band: b, label: BAND_LABELS[b], items: groups.get(b) }));
}

/**
 * The listen link for the chosen service, and the others for the "more" control.
 * @param {{ name: string, links?: object }} artist
 * @param {string} service one of LISTEN_PLATFORMS
 * @returns {{ primary: { platform: string, label: string, url: string, kind: string, text: string }|null, others: object[] }}
 *   text: every link names its service: "Listen on Tidal" for a verified link, "Search on Tidal" for a generated
 *   search (Spotify's guidelines ask for "Listen on Spotify" on a link back to Spotify; the others match it)
 */
export function listenFor(artist, service) {
  const all = listenLinks(artist).map((l) => ({ ...l, text: l.kind === 'verified' ? `Listen on ${l.label}` : `Search on ${l.label}` }));
  const primary = all.find((l) => l.platform === service) ?? all[0] ?? null;
  return { primary, others: all.filter((l) => l !== primary) };
}

/** Label for the signal that linked two lineup artists in the [+] expansion. */
export function signalLabel(signal) {
  return signal === 'tags' ? 'similar tags' : 'similar listeners';
}

/**
 * Lineup artists similar to one lineup artist, for its [+] expansion.
 * @returns {{ n: number, name: string, artist: object, label: string }[]}
 */
export function similarFor(n, lineup) {
  return lineup.neighbours(n).flatMap((nb) => {
    const artist = lineup.byN(nb.n);
    return artist ? [{ n: nb.n, name: artist.name, artist, label: signalLabel(nb.signal) }] : [];
  });
}

/** Lineup numbers in the visitor's two lists (Treefort picks only, never the pool), ascending. */
export function sharePicks(matches, recommendations) {
  return [...new Set([...matches.map((m) => m.n), ...recommendations.map((r) => r.n)])].sort((a, b) => a - b);
}

/** The full share URL for the picks, or null if there are none. */
export function shareUrl(origin, year, picks) {
  if (!picks.length) return null;
  return `${origin}/#${encodeShare({ year, picks })}`;
}

/**
 * The shared-picks view for a location hash, or null when the fragment is not a valid share with at least one
 * artist this lineup knows (such fragments are ignored).
 * @returns {{ artists: object[] }|null} lineup artists, sorted by name
 */
export function sharedFromHash(hash, lineup) {
  const decoded = decodeShare(hash, lineup);
  if (!decoded || !decoded.picks.length) return null;
  const artists = decoded.picks.map((n) => lineup.byN(n)).filter(Boolean);
  artists.sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
  return { artists };
}

/**
 * Dev-only numbers logged after each recompute (read from the console when testing a real library).
 * @returns {{ poolSize: number, contributors: number, candidates: number, min: number|null, median: number|null,
 *   max: number|null, bands: { strong: number, good: number, worth: number }, relative: boolean }}
 */
export function diagnostics(pool, results) {
  const scores = results.stats?.scores ?? [];
  const sorted = [...scores].sort((a, b) => a - b);
  const round = (x) => (x === undefined ? null : Math.round(x * 1000) / 1000);
  return {
    poolSize: pool.entries.length,
    contributors: results.stats?.contributors ?? 0,
    candidates: scores.length,
    min: round(sorted[0]),
    median: round(sorted[Math.floor(sorted.length / 2)]),
    max: round(sorted[sorted.length - 1]),
    bands: {
      strong: scores.filter((s) => s >= BAND_STRONG).length,
      good: scores.filter((s) => s < BAND_STRONG && s >= BAND_GOOD).length,
      worth: scores.filter((s) => s < BAND_GOOD).length,
    },
    relative: useRelativeBands(pool.entries.length, results.recommendations),
  };
}


// --- playlist ------------------------------------------------------------------------------------
// Wording for the "Make a Spotify playlist" panel. The engine is src/sources/spotify-playlist.js. Two rules hold for
// every string here (tested): an outcome where a playlist may already exist ('incomplete', 'unconfirmed') never says to
// try again, and nothing calls what the app makes a "private playlist" (the API cannot make one).

/** Shown after a playlist was made: what Spotify does with its visibility, and how to change it. */
export const PLAYLIST_VISIBILITY_NOTE = 'Spotify labels this playlist “Public Playlist”, and anyone who has its link can open it. It is not shown on your profile. To change that, open it in Spotify, open its ••• menu and choose Make private.';

const plural = (n, one, many) => `${formatCount(n)} ${n === 1 ? one : many}`;

/** How many picks were beyond the cap, from a plan's `beyondCap`; junk counts as none. */
const picksBeyondCap = (n) => (Number.isInteger(n) && n > 0 ? n : 0);

/**
 * What the outcome says about picks beyond the cap, or null. They are not "left out": nothing is wrong with them, so
 * they get a count and no list of names.
 * @param {unknown} beyondCap from playlistPlan
 * @returns {string|null}
 */
export function beyondCapText(beyondCap) {
  const n = picksBeyondCap(beyondCap);
  if (!n) return null;
  return `A playlist takes tracks from ${formatCount(MAX_PLAYLIST_ARTISTS)} picks at most. ${formatCount(n)} of your picks ${n === 1 ? 'was' : 'were'} further down your lists and ${n === 1 ? 'is' : 'are'} not in it.`;
}

/**
 * The panel before anything is made.
 * @param {{ artists: object[], leftOut: object[], beyondCap?: number }} plan from playlistPlan
 * @param {{ tokenReady?: boolean, madeBefore?: boolean }} [options] tokenReady: a playlist login is in memory (no
 *   redirect needed); madeBefore: a playlist was made (or may have been) in this visit
 * @returns {{ status: 'none'|'ready', summary: string, notes: string[], buttonText: string }}
 */
export function playlistIntro(plan, { tokenReady = false, madeBefore = false } = {}) {
  const { artists, tracks } = planEstimate(plan);
  const leftOut = Array.isArray(plan?.leftOut) ? plan.leftOut.length : 0;
  const buttonText = tokenReady ? 'Make the playlist' : 'Continue to Spotify';
  if (!artists) {
    const summary = leftOut
      ? 'None of your Treefort picks has a Spotify page we are sure of, so there is nothing to put in a playlist.'
      : 'Nothing to make a playlist from yet. Add artists until something appears in your lists.';
    return { status: 'none', summary, notes: [], buttonText };
  }
  const beyond = picksBeyondCap(plan?.beyondCap);
  // Capped: say so in the first sentence. "The first 100 of your N" counts every pick, as the lists do.
  const from = beyond
    ? `the first ${formatCount(artists)} of your ${formatCount(artists + leftOut + beyond)} Treefort picks`
    : `${formatCount(artists)} of your Treefort picks`;
  const summary = `Fortcast will make one new playlist in your Spotify account, with about ${formatCount(tracks)} tracks: up to ${TRACKS_PER_ARTIST} each from ${from}, in the order they are listed. Nothing else in your account is changed.`;
  const notes = [];
  if (beyond) notes.push(`A playlist takes tracks from ${formatCount(MAX_PLAYLIST_ARTISTS)} picks at most, so the ${formatCount(beyond)} further down your lists ${beyond === 1 ? 'is' : 'are'} not included.`);
  if (leftOut) notes.push(`${formatCount(leftOut)} of your picks ${leftOut === 1 ? 'has' : 'have'} no Spotify page we are sure of and will be left out. You will see which afterwards.`);
  if (madeBefore) notes.push('You already made a playlist in this visit. This makes another one; it does not replace the first.');
  return { status: 'ready', summary, notes, buttonText };
}

/**
 * The visible progress line while a playlist is made.
 * @param {{ phase?: string, done?: number, total?: number }} p a progress event from createPlaylist
 * @returns {string}
 */
export function playlistProgressText(p) {
  const done = formatCount(p?.done ?? 0);
  const total = formatCount(p?.total ?? 0);
  if (p?.phase === 'lookup') return `Looking up tracks… ${done} of ${total} artists`;
  if (p?.phase === 'create') return 'Creating the playlist…';
  if (p?.phase === 'add') return `Adding tracks… ${done} of ${total}`;
  return 'Getting your picks ready…';
}

const APPLE_LEFT_OUT_LABELS = [
  [LEFT_OUT.UNVERIFIED, 'We are not sure which Apple Music artist this is, so we did not guess:'],
  [LEFT_OUT.NO_APPLE, 'No Apple Music artist page that we know of:'],
  [LEFT_OUT.NO_TRACKS, 'No songs found on Apple Music:'],
  [LEFT_OUT.QUOTA, 'Apple Music stopped answering lookups before we got to them:'],
  [LEFT_OUT.LOOKUP_FAILED, 'The lookup failed for them:'],
];

const SPOTIFY_LEFT_OUT_LABELS = [
  [LEFT_OUT.UNVERIFIED, 'We are not sure which Spotify artist this is, so we did not guess:'],
  [LEFT_OUT.NO_SPOTIFY, 'No Spotify page that we know of:'],
  [LEFT_OUT.NO_TRACKS, 'No tracks of their own found on Spotify:'],
  [LEFT_OUT.QUOTA, 'Spotify stopped answering lookups before we got to them:'],
  [LEFT_OUT.LOOKUP_FAILED, 'The lookup failed for them:'],
];

/**
 * Left-out artists grouped by reason, in a fixed order; empty groups are omitted, artists keep the order given.
 * @param {unknown} leftOut [{ n, name, reason }] from createPlaylist
 * @param {'spotify'|'apple'} [service] which service's wording the labels use
 * @returns {{ reason: string, label: string, artists: { n: number, name: string }[] }[]}
 */
export function leftOutGroups(leftOut, service = 'spotify') {
  const LEFT_OUT_LABELS = service === 'apple' ? APPLE_LEFT_OUT_LABELS : SPOTIFY_LEFT_OUT_LABELS;
  const known = new Map(LEFT_OUT_LABELS.map(([reason]) => [reason, []]));
  const other = [];
  for (const a of Array.isArray(leftOut) ? leftOut : []) {
    if (!a || typeof a !== 'object') continue;
    const item = { n: a.n, name: typeof a.name === 'string' ? a.name : '' };
    (known.get(a.reason) ?? other).push(item);
  }
  const groups = LEFT_OUT_LABELS.filter(([reason]) => known.get(reason).length).map(([reason, label]) => ({ reason, label, artists: known.get(reason) }));
  if (other.length) groups.push({ reason: 'other', label: 'Left out:', artists: other });
  return groups;
}

const SEARCH_STOP_TEXT = {
  quota: 'Spotify’s daily search limit for your Client ID was reached part-way through, so for the remaining artists we looked at their newest releases instead. The limit can take up to a day to clear.',
  rate: 'Spotify started refusing searches part-way through (too many requests), so for the remaining artists we looked at their newest releases instead. If that was a daily limit, it can take up to a day to clear.',
  errors: 'Spotify’s search kept failing part-way through, so for the remaining artists we looked at their newest releases instead.',
  network: 'A search got no answer part-way through, so for the remaining artists we looked at their newest releases instead.',
};

const RELEASES_STOP_TEXT = {
  quota: 'Spotify’s daily limit for your Client ID was reached while we were looking at newest releases, so the artists not yet looked up were left out. The limit can take up to a day to clear.',
  rate: 'Spotify started refusing requests (too many requests) while we were looking at newest releases, so the artists not yet looked up were left out. If that was a daily limit, it can take up to a day to clear.',
};

// When the site ships its own Client ID (shared mode) the daily limit is Fortcast's, shared by every visitor, and a
// refusal is most likely Spotify not letting this account in yet: these replace the entries that mention "your Client ID".
const SHARED_SEARCH_STOP_TEXT = {
  ...SEARCH_STOP_TEXT,
  quota: 'Spotify’s daily search limit for Fortcast was reached part-way through, so for the remaining artists we looked at their newest releases instead. The limit can take up to a day to clear.',
};
const SHARED_RELEASES_STOP_TEXT = {
  ...RELEASES_STOP_TEXT,
  quota: 'Spotify’s daily limit for Fortcast was reached while we were looking at newest releases, so the artists not yet looked up were left out. The limit can take up to a day to clear.',
};

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const own = (table, key) => (typeof key === 'string' && hasOwn(table, key) ? table[key] : null);

/**
 * Why search was switched off part-way (createPlaylist's searchStopReason), or null.
 * @param {string} reason
 * @param {{ shared?: boolean }} [options] `shared`: the site ships its own Client ID
 */
export function searchStopText(reason, { shared = false } = {}) {
  return own(shared ? SHARED_SEARCH_STOP_TEXT : SEARCH_STOP_TEXT, reason);
}

/**
 * Why the newest-releases route stopped (createPlaylist's releasesStopReason), or null.
 * @param {string} reason
 * @param {{ shared?: boolean }} [options] `shared`: the site ships its own Client ID
 */
export function releasesStopText(reason, { shared = false } = {}) {
  return own(shared ? SHARED_RELEASES_STOP_TEXT : RELEASES_STOP_TEXT, reason);
}

const nonNegative = (n) => (Number.isFinite(n) && n > 0 ? n : 0);

/**
 * What the panel says after createPlaylist resolved. Reads `status` first and never `error`.
 * @param {object} result from createPlaylist
 * @param {{ beyondCap?: number, shared?: boolean }} [options] the plan's count of picks beyond the cap; whether the site
 *   ships its own Client ID
 * @returns {{ status: string, heading: string, lines: string[], link: { url: string, text: string, label: string }|null,
 *   visibility: boolean, notes: string[], capNote: string|null, newest: { label: string, names: string[] }|null,
 *   leftOut: { reason: string, label: string, artists: { n: number, name: string }[] }[], announce: string }}
 */
export function playlistOutcome(result, { beyondCap = 0, shared = false } = {}) {
  const status = result?.status;
  const name = typeof result?.name === 'string' && result.name ? result.name : '';
  const quoted = name ? `“${name}”` : 'the playlist';
  if (status !== 'created' && status !== 'incomplete' && status !== 'empty') {
    const look = `Look in your Spotify library for ${name ? quoted : 'it'} before you make another one.`;
    return {
      status: 'unconfirmed',
      heading: 'We cannot tell whether your playlist was made',
      lines: [
        `Spotify did not confirm it. ${look}`,
        'If it is there, it is empty: no tracks were added, and you can delete it in Spotify. If it is not there, nothing was created.',
      ],
      link: null,
      visibility: false,
      notes: [],
      capNote: null,
      newest: null,
      leftOut: [],
      announce: 'Spotify did not confirm that the playlist was made. Look in your Spotify library before making another.',
    };
  }
  const notes = [searchStopText(result.searchStopReason, { shared }), releasesStopText(result.releasesStopReason, { shared })].filter(Boolean);
  const leftOut = leftOutGroups(result.leftOut);
  const capNote = beyondCapText(beyondCap);
  if (status === 'empty') {
    return {
      status,
      heading: 'No playlist was made',
      lines: ['No tracks were found on Spotify for your picks, so nothing was created in your account.'],
      link: null,
      visibility: false,
      notes,
      capNote,
      newest: null,
      leftOut,
      announce: 'No playlist was made: no tracks were found.',
    };
  }
  const trackCount = nonNegative(result.trackCount);
  const artistCount = nonNegative(result.artistCount);
  const plannedTracks = nonNegative(result.plannedTracks);
  const url = typeof result.url === 'string' ? result.url : null;
  const link = url ? { url, text: 'Open Spotify', label: 'Open Spotify to see your playlist' } : null;
  const names = (Array.isArray(result.newestReleases) ? result.newestReleases : []).map((a) => (typeof a?.name === 'string' ? a.name : '')).filter(Boolean);
  const newest = names.length ? { label: 'Tracks from newest releases were used for:', names } : null;
  const tracks = plural(trackCount, 'track', 'tracks');
  const artists = plural(artistCount, 'artist', 'artists');
  if (status === 'incomplete') {
    return {
      status,
      heading: 'Your playlist was made, but it is not complete',
      lines: [
        trackCount > 0
          ? `Spotify stopped accepting tracks part-way. At least ${formatCount(trackCount)} of ${formatCount(plannedTracks)} tracks are in ${quoted}.`
          : `Spotify stopped accepting tracks before any were confirmed, so ${quoted} may be empty.`,
        'Open it in Spotify to see what it holds. Making a playlist again would create a second one; it would not finish this one.',
      ],
      link,
      visibility: true,
      notes,
      capNote,
      newest,
      leftOut,
      announce: 'Your playlist was made, but not every track was added.',
    };
  }
  return {
    status,
    heading: 'Your playlist is ready',
    lines: [`${tracks} from ${artists} ${trackCount === 1 ? 'is' : 'are'} in ${quoted}.`],
    link,
    visibility: true,
    notes,
    capNote,
    newest,
    leftOut,
    announce: `Your playlist is ready: ${tracks} from ${artists}.`,
  };
}

const FAILURE_TEXT = {
  auth: 'Your Spotify login had expired before anything was created. Log in again to make the playlist.',
  forbidden: 'Spotify refused the request, so nothing was created. Check that you approved the playlist permission, and that you logged in with the Spotify account your Client ID belongs to.',
  quota: 'Spotify’s daily limit for your Client ID has been reached, so nothing was created. It can take up to a day to clear.',
  rate: 'Spotify is refusing requests right now (too many requests), so nothing was created. Wait a while before trying again; if it is a daily limit, it can take up to a day to clear.',
  http: 'Spotify returned an error, so nothing was created. You can try again.',
  network: 'Spotify could not be reached, so nothing was created. Check your connection and try again.',
  data: 'We could not load the artist data, so nothing was created. You can try again.',
};
FAILURE_TEXT.scope = FAILURE_TEXT.forbidden;

const SHARED_FAILURE_TEXT = {
  ...FAILURE_TEXT,
  forbidden: 'Spotify refused the request, so nothing was created. Check that you approved the playlist permission. Fortcast’s Spotify connection is also not open to everyone yet, so Spotify may not have let this account in.',
  quota: 'Spotify’s daily limit for Fortcast has been reached, so nothing was created. It can take up to a day to clear.',
};
SHARED_FAILURE_TEXT.scope = SHARED_FAILURE_TEXT.forbidden;

/**
 * What the panel says when createPlaylist rejected (nothing was created), or the run could not start.
 * @param {{ kind?: string }|null|undefined} err
 * @param {{ shared?: boolean }} [options] `shared`: the site ships its own Client ID
 * @returns {{ kind: string, heading: string, text: string, announce: string }}
 */
export function playlistFailure(err, { shared = false } = {}) {
  const table = shared ? SHARED_FAILURE_TEXT : FAILURE_TEXT;
  const kind = typeof err?.kind === 'string' && hasOwn(table, err.kind) ? err.kind : 'other';
  const text = table[kind] ?? 'Something went wrong before the playlist was made, so nothing was created. You can try again.';
  return { kind, heading: 'No playlist was made', text, announce: `No playlist was made. ${text}` };
}

/**
 * Whether a Spotify failure kind means the login in memory cannot be used again: 'auth' (401, expired or revoked) and
 * 'forbidden' (403, the same token will be refused every time). The caller then clears it, so the next attempt goes
 * through a fresh login.
 * @param {string|undefined|null} kind
 * @returns {boolean}
 */
export function loginIsDead(kind) {
  return kind === 'auth' || kind === 'forbidden';
}

/**
 * Shared mode, a refused library read. The error carries only the status (src/sources/spotify.js does not read a 403's
 * body), so it cannot be told from an account Spotify has not let in; the wording says "may".
 */
const SHARED_IMPORT_FORBIDDEN_TEXT =
  'Spotify refused to let Fortcast read your library. Fortcast’s Spotify connection may not be open to everyone yet, so it may not have let this account in. You can still add your artists by typing their names.';

/**
 * What the "My artists" status line says when a Spotify library import failed.
 * @param {{ kind?: string, message?: string }|null|undefined} err a SpotifyError (src/sources/spotify.js)
 * @param {{ shared?: boolean }} [options] `shared`: the site ships its own Client ID. A refused library read (403) then
 *   may mean Spotify does not let this account in yet, and the daily limit is Fortcast's, not the visitor's.
 * @returns {string}
 */
export function spotifyImportFailureText(err, { shared = false } = {}) {
  if (err?.kind === 'auth') return 'Your Spotify login has expired. Use Refresh to connect again.';
  if (shared && err?.kind === 'forbidden') return SHARED_IMPORT_FORBIDDEN_TEXT;
  if (shared && err?.kind === 'quota') return 'Spotify’s daily limit for Fortcast has been reached. It can take up to a day to clear.';
  return err?.message || 'Reading your Spotify library failed. Please try again.';
}


// --- YouTube Music import ------------------------------------------------------------------------
// Wording for the YouTube Music panel and chooser, and the 30-day limit on keeping its artists. The engine is
// src/sources/youtube.js. The app only reads from YouTube, so nothing here talks about changing anything there.

export const YOUTUBE_SOURCE = 'youtube';
/** YouTube's rules: data from its API may be kept this long without being refreshed. */
export const YOUTUBE_MAX_AGE_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

export const SPOTIFY_SOURCE = 'spotify';
export const SPOTIFY_EXPIRED_NOTICE = 'Your Spotify library artists were removed after 30 days. Connect again to refresh them.';
export const SPOTIFY_REMOVED_NOTE =
  'Removed your Spotify library. To take back Fortcast’s access as well, open the Apps page of your Spotify account and choose Remove access.';

export const YOUTUBE_EXPIRED_NOTICE = 'Your YouTube Music artists were removed after 30 days, as YouTube’s rules require. Connect again to refresh them.';
// Said when the YouTube Music artists are removed: YouTube's rules ask that the deletion notice says YouTube's own data is untouched.
export const YOUTUBE_REMOVED_NOTE = 'Removed your YouTube Music artists. Nothing on YouTube was deleted or changed.';
export const YOUTUBE_REVOKED_NOTE = 'Fortcast’s access to your YouTube account was taken back.';
export const YOUTUBE_REVOKE_FAILED_NOTE = 'Google would not confirm that Fortcast’s access was taken back. You can do it in your Google Account permissions.';

/**
 * What to add to a "removed" message once the revoke has finished. Only a confirmed revoke (and a refusal worth acting
 * on) says anything: with no token in memory, or no readable answer, the page says nothing new.
 * @param {'revoked'|'failed'|'unconfirmed'|'none'} outcome
 * @returns {string} '' or a sentence
 */
export function youtubeRevokeNote(outcome) {
  if (outcome === 'revoked') return YOUTUBE_REVOKED_NOTE;
  if (outcome === 'failed') return YOUTUBE_REVOKE_FAILED_NOTE;
  return '';
}

/** Said when Refresh is pressed on the Spotify chip while the Spotify connection is not open (Spotify is reviewing the app). */
export const SPOTIFY_PAUSED_NOTE =
  'Spotify is still reviewing Fortcast, so the Spotify connection is not open to everyone yet. Your artists stay as they are.';

/**
 * Whether "Make a Spotify playlist" is offered: a Spotify library is connected (libraryCount of the Spotify source) and
 * the Spotify connection is open on this page load. Permanent: a visitor with only YouTube Music or Apple Music never
 * sees it.
 * @param {{ spotifyCount: number, connectionOpen: boolean }} p
 * @returns {boolean}
 */
export function playlistOffered({ spotifyCount, connectionOpen }) {
  return spotifyCount > 0 && connectionOpen;
}

/** Said when Refresh is pressed on the YouTube Music entry where the import is not offered (for example on a preview). */
export const YOUTUBE_PAUSED_NOTE = 'The YouTube Music import is not available on this page. Your artists stay as they are.';

export const YOUTUBE_RELOGIN_NOTE = 'Google’s permission lasts an hour, and it has run out. Continue to ask Google again, then choose what to import.';

/**
 * Drop the YouTube Music artists from a saved pool once they are older than YOUTUBE_MAX_AGE_DAYS. An import time that
 * is missing (while the pool holds YouTube artists) or in the future (by more than a day) counts as expired.
 * @param {{ entries: object[] }} pool
 * @param {number|null} importedAt milliseconds since the epoch, from the store
 * @param {number} now
 * @returns {{ pool: { entries: object[] }, expired: boolean, clearTime: boolean }} expired: artists were removed (show
 *   the notice); clearTime: the stored import time should be forgotten
 */
export function expireYouTube(pool, importedAt, now) {
  const has = pool.entries.some((e) => e.sources.includes(YOUTUBE_SOURCE));
  if (!has) return { pool, expired: false, clearTime: importedAt !== null };
  const valid = Number.isFinite(importedAt) && importedAt > 0 && importedAt <= now + DAY_MS;
  if (valid && now - importedAt <= YOUTUBE_MAX_AGE_DAYS * DAY_MS) return { pool, expired: false, clearTime: false };
  return { pool: clearSource(pool, YOUTUBE_SOURCE), expired: true, clearTime: true };
}

/**
 * Drop the Spotify library artists from a saved pool once they are older than 30 days (the same limit as YouTube).
 * Unlike YouTube, a pool that has Spotify artists but no valid import time (saved before the time was kept) is not
 * removed: the caller stamps the current time, so its 30 days start now. A time more than a day in the future counts
 * as expired.
 * @param {{ entries: object[] }} pool
 * @param {number|null} importedAt milliseconds since the epoch, from the store
 * @param {number} now
 * @returns {{ pool: { entries: object[] }, expired: boolean, clearTime: boolean, stampNow: boolean }} expired: artists
 *   were removed (show the notice); clearTime: forget the stored time; stampNow: store `now` as the import time
 */
export function expireSpotify(pool, importedAt, now) {
  const has = pool.entries.some((e) => e.sources.includes(SPOTIFY_SOURCE));
  if (!has) return { pool, expired: false, clearTime: importedAt !== null, stampNow: false };
  const present = Number.isFinite(importedAt) && importedAt > 0;
  if (!present) return { pool, expired: false, clearTime: false, stampNow: true };
  if (importedAt <= now + DAY_MS && now - importedAt <= YOUTUBE_MAX_AGE_DAYS * DAY_MS) return { pool, expired: false, clearTime: false, stampNow: false };
  return { pool: clearSource(pool, SPOTIFY_SOURCE), expired: true, clearTime: true, stampNow: false };
}

/**
 * The chooser's playlist options, largest first.
 * @param {{ id: string, title: string, itemCount: number }[]} playlists
 * @returns {{ id: string, title: string, count: number, label: string }[]} label: "Road trip · 120 tracks"
 */
export function youtubeChooserItems(playlists) {
  return (Array.isArray(playlists) ? playlists : [])
    .filter((p) => typeof p?.id === 'string' && p.id)
    .map((p) => ({ id: p.id, title: String(p.title ?? ''), count: Number.isInteger(p.itemCount) && p.itemCount > 0 ? p.itemCount : 0 }))
    .sort((a, b) => b.count - a.count)
    .map(({ id, title, count }) => ({ id, title, count, label: `${title} · ${plural(count, 'track', 'tracks')}` }));
}

/**
 * The progress line while YouTube Music is read.
 * @param {{ phase?: string, done?: number, total?: number, title?: string, index?: number, count?: number }} p
 * @returns {string}
 */
export function youtubeProgressText(p) {
  const done = Number.isFinite(p?.done) ? p.done : 0;
  if (p?.phase === 'liked') return `Reading your Liked Music… ${formatCount(done)} song${done === 1 ? '' : 's'}`;
  if (p?.phase === 'playlist') {
    const of = p.count > 1 ? ` (${formatCount(p.index + 1)} of ${formatCount(p.count)})` : '';
    return `Reading “${p.title}”${of}… ${formatCount(done)} song${done === 1 ? '' : 's'}`;
  }
  return 'Connecting to YouTube…';
}

/**
 * The status line after a YouTube Music import. `count` is the pool's own count for the source (libraryCount).
 * @param {{ count: number, liked: number, playlistsRead?: string[], failed?: string[], cutShort?: string[], skipped?: number, likedCapped?: boolean, via?: 'LM'|'likes', likedTotal?: number }} r
 * @returns {string}
 */
export function youtubeImportSummary({ count, liked, playlistsRead = [], failed = [], cutShort = [], skipped = 0, likedCapped = false, via = 'LM', likedTotal = 0 }) {
  const fallback = via === 'likes';
  const from = [fallback ? plural(liked, 'liked video', 'liked videos') : `${plural(liked, 'song', 'songs')} in your Liked Music`];
  if (playlistsRead.length) from.push(plural(playlistsRead.length, 'playlist', 'playlists'));
  let text = count
    ? `Imported ${plural(count, 'artist', 'artists')} from ${joinNames(from)}.`
    : `Your YouTube Music had no artists we could name (read: ${joinNames(from)}).`;
  if (fallback) text += ' YouTube Music’s Liked Music could not be read, so your liked videos were read instead: YouTube gives at most about 1,000 of them, and they include videos that are not songs.';
  // totalResults is approximate, so ignore gaps under 10 items or 2% of the total
  else if (!likedCapped && likedTotal - liked >= Math.max(10, likedTotal * 0.02)) text += ` YouTube reported ${plural(likedTotal, 'song', 'songs')} in your Liked Music, but only ${formatCount(liked)} could be read.`;
  if (skipped) text += ` ${plural(skipped, 'item was', 'items were')} not music we can name (only songs on an artist’s “Topic” channel name an artist), so ${skipped === 1 ? 'it was' : 'they were'} skipped.`;
  if (likedCapped) text += ' Only the first 10,000 songs of your Liked Music were read.';
  if (cutShort.length) text += ` Fortcast reads at most 5,000 playlist songs in one import, so ${joinNames(cutShort.map((t) => `“${t}”`))} ${cutShort.length === 1 ? 'was' : 'were'} not read in full.`;
  if (failed.length) text += ` YouTube would not let Fortcast read ${joinNames(failed.map((t) => `“${t}”`))}, so ${failed.length === 1 ? 'it was' : 'they were'} left out.`;
  return text;
}

/**
 * What to say when reading YouTube failed (nothing was imported).
 * @param {{ kind?: string, message?: string }|null|undefined} err
 * @returns {{ text: string, reconnect: boolean }} reconnect: offer to log in again (the hour is up)
 */
export function youtubeFailure(err) {
  if (err?.kind === 'auth') return { text: 'Google’s permission lasts an hour, and it has run out, so nothing was imported. Connect again to carry on.', reconnect: true };
  if (err?.kind === 'quota') return { text: 'YouTube’s daily limit for Fortcast has been reached. Try again tomorrow.', reconnect: false };
  if (err?.kind === 'network') return { text: 'YouTube could not be reached, so nothing was imported. Check your connection and try again.', reconnect: false };
  return { text: 'Reading your YouTube Music failed, so nothing was imported. Please try again.', reconnect: false };
}

// --- Apple Music import --------------------------------------------------------------------------
// Wording for the Apple Music panel, its progress line, outcome and failures. The engine is src/sources/apple-music.js
// and the sign-in src/apple-auth.js. The import only reads from Apple Music, so nothing here talks about changing anything
// there. The sign-in is kept in the page's memory until the page is closed or reloaded (never saved on the device), so
// import, Refresh and the playlist reuse it; Remove, "Forget my data" or a refusal from Apple ends it.

export const APPLE_SOURCE = 'apple';

export const APPLE_LOADING_NOTE = 'Loading Apple’s sign-in…';
export const APPLE_READY_NOTE = 'Apple’s sign-in is ready. Press “Sign in to Apple Music” to open it in a pop-up window.';
export const APPLE_REFRESH_NOTE = 'Sign in to Apple Music to refresh your artists. Fortcast keeps the sign-in only until you close or reload this page.';
export const APPLE_NOT_AVAILABLE = 'The Apple Music import is not available right now.';
export const APPLE_UNAVAILABLE_NOTE = `${APPLE_NOT_AVAILABLE} Your Apple Music artists cannot be refreshed, and they stay in your artists until you remove them.`;

/**
 * Why Continue or "Sign in to Apple Music" must not start now, or ''. Checked on every click, not only at page load:
 * the developer token can run out while the page is open.
 * @param {{ available: boolean, playlistBusy: boolean, importing: boolean }} p available: appleMusicSource.isAvailable() now
 * @returns {string}
 */
export function appleStartBlock({ available, playlistBusy, importing }) {
  if (!available) return APPLE_NOT_AVAILABLE;
  if (playlistBusy) return 'A playlist is being made. Wait for it to finish, then connect.';
  if (importing) return 'Your library is being read. Wait for it to finish, then connect.';
  return '';
}

/**
 * The progress line while the Apple Music library is read.
 * @param {{ phase?: string, done?: number, total?: number }} p
 * @returns {string}
 */
export function appleProgressText(p) {
  if (p?.phase !== 'artists') return 'Connecting to Apple Music…';
  const done = Number.isFinite(p.done) ? p.done : 0;
  const total = Number.isFinite(p.total) && p.total >= done ? p.total : done;
  return `Reading your Apple Music library… ${formatCount(done)} of ${plural(total, 'artist', 'artists')}`;
}

/**
 * The status line after an Apple Music import. `count` is the pool's own count for the source (libraryCount).
 * @param {{ count: number, read: number, byId?: number, capped?: boolean, poolFull?: boolean, cap?: number }} r
 *   byId: artists that matched the lineup by Apple Music id; poolFull: the pool reached its limit; cap: artists read at most
 * @returns {string}
 */
export function appleImportSummary({ count, read, byId = 0, capped = false, poolFull = false, cap = 10000 }) {
  let text = count
    ? `Imported ${plural(count, 'artist', 'artists')} from your Apple Music library.`
    : 'Your Apple Music library had no artists to add.';
  if (byId) text += ` ${plural(byId, 'of them was', 'of them were')} matched to the lineup by Apple Music id.`;
  if (capped) text += ` Fortcast reads at most ${formatCount(cap)} artists in one import, so only the first ${formatCount(read)} were read.`;
  if (poolFull) text += ` Fortcast keeps at most ${formatCount(MAX_POOL_ENTRIES)} artists in all, so some were left out.`;
  text += ' Your Apple Music sign-in stays in this page until you close or reload it.';
  return text;
}

const APPLE_FAILURE_TEXT = {
  load: 'Apple’s sign-in could not be loaded, so nothing was imported. The network or a content blocker may have stopped it. Check, then try again.',
  config: 'Apple’s sign-in could not be started, so nothing was imported. Please try again later.',
  popup: 'Apple’s sign-in window did not open, or it was closed before you finished, so nothing was imported. If your browser blocked a pop-up, allow pop-ups for this site and sign in again.',
  declined: 'Apple Music access was not allowed, so nothing was imported.',
  subscription: 'Apple Music did not let Fortcast read your library, so nothing was imported. This needs an active Apple Music subscription on the Apple Account you sign in with.',
  forbidden: 'Apple Music did not let Fortcast read your library, so nothing was imported. This needs an active Apple Music subscription on the Apple Account you sign in with.',
  auth: 'Apple Music asked you to sign in again, so nothing was imported.',
  rate: 'Apple Music is busy right now, so nothing was imported. Try again later.',
  network: 'Apple Music could not be reached, so nothing was imported. Check your connection and try again.',
};

/**
 * What to say when signing in or reading Apple Music failed (nothing was imported).
 * @param {{ kind?: string }|null|undefined} err an AppleAuthError or AppleMusicError
 * @returns {{ text: string, reconnect: boolean }} reconnect: offer to sign in again
 */
export function appleFailure(err) {
  const kind = typeof err?.kind === 'string' && hasOwn(APPLE_FAILURE_TEXT, err.kind) ? err.kind : null;
  const text = kind ? APPLE_FAILURE_TEXT[kind] : 'Reading your Apple Music library failed, so nothing was imported. Please try again.';
  return { text, reconnect: kind === 'auth' || kind === 'popup' };
}

// --- Apple Music playlist ------------------------------------------------------------------------
// Wording for the "Make an Apple Music playlist" panel. The engine is src/sources/apple-playlist.js. The same rules hold
// as for the Spotify playlist (tested): an outcome where a playlist may already exist never says to try again, and the
// words never say whether the playlist is private or public (Apple documents no way to tell). No song titles, cover art
// or Apple badge appear: only counts and the names of lineup artists.

export const APPLE_PLAYLIST_BUTTON = 'Make an Apple Music playlist';
export const APPLE_PLAYLIST_NOT_OFFERED = 'Making an Apple Music playlist is not available right now.';

/**
 * Whether the Apple Music playlist panel may be closed by itself because the button is no longer offered. Never while
 * a run is going or while a result or failure is on show: an "unconfirmed" or "incomplete" outcome tells the visitor to
 * look in their library, and stays until they close it or use "Forget my data".
 * @param {{ offered: boolean, panelOpen: boolean, busy: boolean, outcomeShowing: boolean }} p
 * @returns {boolean}
 */
export function applePlaylistPanelShouldClose({ offered, panelOpen, busy, outcomeShowing }) {
  return !offered && panelOpen && !busy && !outcomeShowing;
}

export const APPLE_PLAYLIST_WHERE = 'Look for it under Playlists in your Apple Music library. It can take a moment to appear.';
export const APPLE_PLAYLIST_WHERE_LINKED = 'It can take a moment to appear. If the link does not open it, look under Playlists in your Apple Music library.';
export const APPLE_PLAYLIST_LINK_TEXT = 'Open the playlist in Apple Music';

/**
 * Whether "Make an Apple Music playlist" is offered. All of these must hold: an Apple Music library is connected
 * (libraryCount of the Apple source, at least one artist); no Spotify library is in the pool (Spotify's rules forbid
 * moving Spotify data to another service); the Apple Music import is available on this page; the feature is open (to
 * everyone, or on the ?appleplaylist=1 link when turned off); and the page is not the read-only Shared picks view.
 * @param {{ appleCount: number, spotifyCount: number, importAvailable: boolean, open: boolean, sharedView?: boolean }} p
 * @returns {boolean}
 */
export function applePlaylistOffered({ appleCount, spotifyCount, importAvailable, open, sharedView = false }) {
  return appleCount > 0 && !(spotifyCount > 0) && importAvailable === true && open === true && !sharedView;
}

/**
 * The panel before anything is made.
 * @param {{ artists: object[], leftOut: object[], beyondCap?: number }} plan from applePlaylistPlan
 * @param {{ madeBefore?: boolean }} [options] madeBefore: a playlist was made (or may have been) in this visit
 * @returns {{ status: 'none'|'ready', summary: string, notes: string[], buttonText: string }}
 */
export function applePlaylistIntro(plan, { madeBefore = false } = {}) {
  const { artists, tracks } = planEstimate(plan);
  const leftOut = Array.isArray(plan?.leftOut) ? plan.leftOut.length : 0;
  const buttonText = 'Continue';
  if (!artists) {
    const summary = leftOut
      ? 'None of your Treefort picks has an Apple Music artist page we are sure of, so there is nothing to put in a playlist.'
      : 'Nothing to make a playlist from yet. Add artists until something appears in your lists.';
    return { status: 'none', summary, notes: [], buttonText };
  }
  const beyond = picksBeyondCap(plan?.beyondCap);
  const from = beyond
    ? `the first ${formatCount(artists)} of your ${formatCount(artists + leftOut + beyond)} Treefort picks`
    : `${formatCount(artists)} of your Treefort picks`;
  const summary = `Fortcast will make one new playlist in your Apple Music library, with about ${formatCount(tracks)} songs: up to ${TRACKS_PER_ARTIST} each from ${from}, in the order they are listed. Nothing else in your library is changed.`;
  const notes = [];
  if (beyond) notes.push(`A playlist takes songs from ${formatCount(MAX_PLAYLIST_ARTISTS)} picks at most, so the ${formatCount(beyond)} further down your lists ${beyond === 1 ? 'is' : 'are'} not included.`);
  if (leftOut) notes.push(`${formatCount(leftOut)} of your picks ${leftOut === 1 ? 'has' : 'have'} no Apple Music artist page we are sure of and will be left out. You will see which afterwards.`);
  if (madeBefore) notes.push('You already made a playlist in this visit. This makes another one; it does not replace the first.');
  return { status: 'ready', summary, notes, buttonText };
}

/**
 * The visible progress line while an Apple Music playlist is made.
 * @param {{ phase?: string, done?: number, total?: number }} p a progress event from createApplePlaylist
 * @returns {string}
 */
export function applePlaylistProgressText(p) {
  const done = formatCount(p?.done ?? 0);
  const total = formatCount(p?.total ?? 0);
  if (p?.phase === 'lookup') return `Looking up songs… ${done} of ${total} artists`;
  if (p?.phase === 'create') return 'Creating the playlist…';
  if (p?.phase === 'add') return `Adding songs… ${done} of ${total}`;
  return 'Getting your picks ready…';
}

const APPLE_STOP_TEXT = {
  rate: 'Apple Music started refusing lookups part-way through (too many requests), so the artists not yet looked up were left out.',
};

/**
 * What the panel says after createApplePlaylist resolved. Reads `status` first and never `error`.
 * @param {object} result from createApplePlaylist
 * @param {{ beyondCap?: number }} [options] the plan's count of picks beyond the cap
 * @returns {{ status: string, heading: string, lines: string[], link: { url: string, text: string, label: string }|null, afterLink: string[], visibility: boolean, notes: string[],
 *   capNote: string|null, newest: null, leftOut: { reason: string, label: string, artists: { n: number, name: string }[] }[], announce: string }}
 */
export function applePlaylistOutcome(result, { beyondCap = 0 } = {}) {
  const status = result?.status;
  const name = typeof result?.name === 'string' && result.name ? result.name : '';
  const quoted = name ? `“${name}”` : 'the playlist';
  const url = status === 'empty' ? null : appleLibraryPlaylistUrl(result?.playlistId);
  const link = url ? { url, text: APPLE_PLAYLIST_LINK_TEXT, label: `${APPLE_PLAYLIST_LINK_TEXT} (opens for the account that made it)`, plain: true } : null;
  const base = { link, afterLink: [], visibility: false, newest: null };
  if (status !== 'created' && status !== 'incomplete' && status !== 'empty') {
    return {
      ...base,
      status: 'unconfirmed',
      heading: 'We cannot tell whether your playlist was made',
      lines: [
        `Apple Music did not confirm it. Look under Playlists in your Apple Music library for ${name ? quoted : 'it'} before you make another one.`,
        'If it is there, it is empty: no songs were added, and you can delete it in Apple Music. If it is not there, nothing was created.',
      ],
      notes: [],
      capNote: null,
      leftOut: [],
      announce: 'Apple Music did not confirm that the playlist was made. Look in your Apple Music library before making another.',
    };
  }
  const notes = [own(APPLE_STOP_TEXT, result.stopReason)].filter(Boolean);
  const leftOut = leftOutGroups(result.leftOut, 'apple');
  const capNote = beyondCapText(beyondCap);
  if (status === 'empty') {
    return {
      ...base,
      status,
      heading: 'No playlist was made',
      lines: ['No songs were found on Apple Music for your picks, so nothing was created in your library.'],
      notes,
      capNote,
      leftOut,
      announce: 'No playlist was made: no songs were found.',
    };
  }
  const songCount = nonNegative(result.songCount);
  const artistCount = nonNegative(result.artistCount);
  const plannedSongs = nonNegative(result.plannedSongs);
  const songs = plural(songCount, 'song', 'songs');
  const artists = plural(artistCount, 'artist', 'artists');
  if (status === 'incomplete') {
    return {
      ...base,
      status,
      heading: 'Your playlist was made, but it is not complete',
      lines: [
        songCount > 0
          ? `Apple Music stopped accepting songs part-way. At least ${formatCount(songCount)} of ${formatCount(plannedSongs)} songs are in ${quoted}.`
          : `Apple Music stopped accepting songs before any were confirmed, so ${quoted} may be empty.`,
        ...(link ? [] : [`${APPLE_PLAYLIST_WHERE} Making a playlist again would create a second one; it would not finish this one.`]),
      ],
      ...(link ? { afterLink: [`${APPLE_PLAYLIST_WHERE_LINKED} Making a playlist again would create a second one; it would not finish this one.`] } : {}),
      notes,
      capNote,
      leftOut,
      announce: 'Your playlist was made, but not every song was added.',
    };
  }
  return {
    ...base,
    status,
    heading: 'Your playlist is ready',
    lines: [`${songs} from ${artists} ${songCount === 1 ? 'is' : 'are'} in ${quoted}.`, ...(link ? [] : [APPLE_PLAYLIST_WHERE])],
    ...(link ? { afterLink: [APPLE_PLAYLIST_WHERE_LINKED] } : {}),
    notes,
    capNote,
    leftOut,
    announce: `Your playlist is ready: ${songs} from ${artists}.`,
  };
}

const APPLE_PLAYLIST_FAILURE_TEXT = {
  load: 'Apple’s sign-in could not be loaded, so nothing was created. The network or a content blocker may have stopped it. Check, then try again.',
  config: 'Apple’s sign-in could not be started, so nothing was created. Please try again later.',
  popup: 'Apple’s sign-in window did not open, or it was closed before you finished, so nothing was created. If your browser blocked a pop-up, allow pop-ups for this site and sign in again.',
  declined: 'Apple Music access was not allowed, so nothing was created.',
  subscription: 'Apple Music did not let Fortcast make a playlist, so nothing was created. This needs an active Apple Music subscription on the Apple Account you sign in with.',
  forbidden: 'Apple Music did not let Fortcast make a playlist, so nothing was created. This needs an active Apple Music subscription on the Apple Account you sign in with.',
  auth: 'Apple Music asked you to sign in again, so nothing was created.',
  rate: 'Apple Music is busy right now, so nothing was created. Try again later.',
  network: 'Apple Music could not be reached, so nothing was created. Check your connection and try again.',
  data: 'We could not load the artist data, so nothing was created. You can try again.',
};

/**
 * What the panel says when the sign-in or createApplePlaylist failed with nothing created.
 * @param {{ kind?: string }|null|undefined} err an AppleAuthError or AppleMusicError
 * @returns {{ kind: string, heading: string, text: string, announce: string }}
 */
export function applePlaylistFailure(err) {
  const kind = typeof err?.kind === 'string' && hasOwn(APPLE_PLAYLIST_FAILURE_TEXT, err.kind) ? err.kind : 'other';
  const text = APPLE_PLAYLIST_FAILURE_TEXT[kind] ?? 'Something went wrong before the playlist was made, so nothing was created. You can try again.';
  return { kind, heading: 'No playlist was made', text, announce: `No playlist was made. ${text}` };
}

/** The button after the no-data message; it opens the genre picker. */
export const NO_DATA_ACTION_LABEL = 'Pick the genres you like instead';

/**
 * What to say when a typed name has no data: nobody on the lineup is a close enough match. Not an error,
 * and common for very well-known artists. The name is returned inside plain text; the caller renders it as text.
 * @param {string} name the name as the visitor typed it
 * @returns {string}
 */
export function noDataText(name) {
  return `No one playing Treefort this year is a close enough match to “${name}” in our similar-artist data. That’s common for very well-known artists.`;
}
