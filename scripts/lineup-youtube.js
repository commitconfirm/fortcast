#!/usr/bin/env node
/**
 * Stage 4b (run by hand for now; not part of `npm run lineup`): YouTube Music artist ids.
 * Finds the "<Name> - Topic" channel of lineup artists MusicBrainz has no YouTube Music id for, with one YouTube
 * search each, and accepts a channel only when its song titles match titles known from MusicBrainz or the artist's
 * official channel. Ids found here are re-checked after 25 days (YouTube's policy: refresh or delete within 30).
 * See scripts/lib/youtube.js.
 *
 * Needs YOUTUBE_API_KEY (.env.local); without it the stage says so and exits 0. Budgets (printed at the end):
 * FORTCAST_YT_SEARCH_BUDGET searches per run (default 85; the daily allowance is 100 and resets at midnight
 * Pacific) and 3,000 units for everything else. A spent quota stops the stage cleanly with progress saved.
 *
 * A first pass runs before the search and needs no search: for artists with a festival YouTube link it scans the
 * artist's own playlists for tracks owned by a channel titled exactly "<Artist> - Topic" (see findTopicFromPlaylists).
 *
 * Usage: node scripts/lineup-youtube.js [--refresh] [--playlists-only]
 *   --refresh: ignore cached answers; --playlists-only: refresh ids and run the playlist pass, no searches
 *   (FORTCAST_YT_SEARCH_BUDGET=0 also means no searches, and the playlist pass still runs)
 */
import { envSetting, loadEnv, loadOverrides, loadState, paths, saveState, today } from './lib/store.js';
import { indexOverrides, overrideFor } from './lib/overrides.js';
import { createClient, musicbrainzClassify } from './lib/http.js';
import { processItems, progressLine } from './lib/stage.js';
import { MUSICBRAINZ_MIN_INTERVAL_MS, MUSICBRAINZ_USER_AGENT, YT_DEFAULT_SEARCH_BUDGET, YT_OTHER_UNITS_BUDGET } from './lib/constants.js';
import {
  applyRefresh,
  buildKnown,
  createBudget,
  createYouTubeApi,
  findTopicChannel,
  makeClaimer,
  runPlaylistPass,
  usedYoutubeIds,
  hasOtherYoutubeMusicId,
  musicbrainzTitles,
  needsYoutubeRefresh,
  needsYoutubeSearch,
  officialVideoTitles,
  redactKey,
  sharedWith,
  titleOwners,
} from './lib/youtube.js';

let key = '';

async function main() {
  loadEnv();
  key = (process.env.YOUTUBE_API_KEY ?? '').trim();
  if (!key) {
    console.log('YouTube: YOUTUBE_API_KEY is not set (see .env.local.example). Nothing to do.');
    return;
  }
  const date = today();
  const refreshCache = process.argv.includes('--refresh');
  const playlistsOnly = process.argv.includes('--playlists-only');
  const requested = Number.parseInt(envSetting('YT_SEARCH_BUDGET') ?? '', 10);
  const budget = createBudget({
    searches: Number.isInteger(requested) && requested >= 0 ? requested : YT_DEFAULT_SEARCH_BUDGET,
    otherUnits: YT_OTHER_UNITS_BUDGET,
  });
  const api = createYouTubeApi({ apiKey: key, budget, cacheDir: paths.cache('youtube'), date, useCache: !refreshCache, log: console.log });
  // Reads only what the cache already holds, for the shared-title check; never sends a request or spends budget.
  const cacheApi = createYouTubeApi({ apiKey: key, budget: createBudget({ searches: 0, otherUnits: 0 }), cacheDir: paths.cache('youtube'), date, useCache: !refreshCache, cacheOnly: true });
  const mbClient = createClient({
    cacheDir: paths.cache('musicbrainz'),
    useCache: !refreshCache,
    minIntervalMs: MUSICBRAINZ_MIN_INTERVAL_MS,
    headers: { 'User-Agent': MUSICBRAINZ_USER_AGENT },
    maxAttempts: 8,
    log: console.log,
  });
  const mbGet = async (path) => (await mbClient.getJson(`https://musicbrainz.org/ws/2/${path}`, { cacheKey: path, classify: musicbrainzClassify })).body;
  const mbPeek = async (path) => mbClient.peek(path, musicbrainzClassify)?.body ?? null;

  const state = loadState();
  const index = indexOverrides(loadOverrides());
  const ov = (r) => overrideFor(index, r);
  const active = state.artists.filter((r) => !r.removed);
  let changed = false;

  // An id MusicBrainz or an override now supplies replaces one this stage found.
  for (const r of active) {
    if (r.ytTopic && hasOtherYoutubeMusicId(r, ov(r))) {
      if (r.ytTopic.source === 'playlist') delete r.ytPlaylistPass;
      delete r.ytTopic;
      changed = true;
    }
  }

  // 1. Refresh ids found earlier, 50 to a call. A failed call changes nothing.
  const stale = active.filter((r) => needsYoutubeRefresh(r, ov(r), date));
  let refreshed = { kept: 0, removed: 0 };
  let stopped = null;
  for (let i = 0; i < stale.length && !stopped; i += 50) {
    const batch = stale.slice(i, i + 50);
    try {
      const body = await api.channels(batch.map((r) => r.ytTopic.id), { fresh: true });
      const res = applyRefresh(batch, body, date);
      refreshed = { kept: refreshed.kept + res.kept, removed: refreshed.removed + res.removed };
      changed = true;
    } catch (err) {
      console.log(`  refresh of ${batch.length} id(s) failed: ${redactKey(err.message, key)}`);
      if (err.abort) stopped = err;
    }
  }
  if (changed) {
    state.lastUpdated = today();
    saveState(state);
  }
  if (stale.length) console.log(`YouTube: re-checked ${stale.length} id(s): kept ${refreshed.kept}, removed ${refreshed.removed}`);

  // Titles known per artist. The shared-title check (titles that several lineup artists hold prove nothing) is built
  // up front from every active artist's titles that are already in the cache, so the same cache gives the same
  // decisions in any order and under any budget. An artist whose titles are not cached yet contributes nothing.
  const titlesOf = async (record, mb, yt) => {
    const mbid = ov(record).mbid ?? record.mbid;
    const link = (ov(record).links ?? {}).youtube ?? record.links?.youtube ?? null;
    const mbTitles = mbid ? await musicbrainzTitles(mb, mbid) : [];
    const videos = link ? await officialVideoTitles(yt, link) : [];
    return buildKnown(mbTitles, videos, record.name);
  };

  const owners = titleOwners(
    await Promise.all(active.map(async (r) => ({ n: r.n, keys: (await titlesOf(r, mbPeek, cacheApi)).keys })))
  );
  const withSources = active.filter((r) => ov(r).mbid ?? r.mbid ?? (ov(r).links ?? {}).youtube ?? r.links?.youtube);
  const uncached = (await Promise.all(withSources.map(async (r) => (await titlesOf(r, mbPeek, cacheApi)).total === 0))).filter(Boolean).length;
  console.log(`YouTube: shared-title check built from cached titles of ${active.length - uncached} artist(s) (${uncached} with a MusicBrainz id or official channel have no cached titles yet and add nothing)`);

  const knownCache = new Map();
  const used = usedYoutubeIds(active, ov);
  const claim = makeClaimer({ records: active, ov, used, date });
  const deps = {
    known: async (record) => {
      if (!knownCache.has(record.n)) knownCache.set(record.n, await titlesOf(record, mbGet, api));
      return knownCache.get(record.n);
    },
    search: (name) => api.searchVideos(`${name} - Topic`),
    sharedFor: (record) => sharedWith(owners, record.n),
    claim,
  };


  // 2. First pass, no search: the artist's own playlists. Draws on the other-units budget.
  let passStop = null;
  if (!stopped) {
    const pass = await runPlaylistPass({
      records: active,
      api,
      ov,
      used,
      claim,
      date,
      key,
      log: console.log,
      save: () => {
        state.lastUpdated = today();
        saveState(state);
      },
      known: deps.known,
      shared: deps.sharedFor,
    });
    if (pass.eligible) {
      console.log(`YouTube playlist pass: ${pass.eligible} artist(s) with a festival YouTube link and no id; looked at ${pass.examined}, accepted ${pass.accepted}, ambiguous ${pass.ambiguous}, dead or unreadable channels ${pass.noChannel}, failed ${pass.failed}, not reached ${pass.notReached}`);
      changed = true;
    }
    passStop = pass.stopped;
  }
  const usedLine = () => console.log(`  used: ${budget.used.searches} of ${budget.limits.searches} searches, ${budget.used.other} of ${budget.limits.otherUnits} other units, ${budget.units()} units in all; from cache ${api.stats.cached}`);
  if (passStop?.clean) {
    // The budget or the daily quota is spent: the search needs the same allowance for its known titles, so it is skipped.
    console.log(`  stopped: ${redactKey(passStop.message, key)}`);
    console.log('  the search pass was skipped because the playlist pass used the budget (or the quota); progress is saved, run again later');
    usedLine();
    return;
  }
  if (passStop) console.log(`  playlist pass stopped early (${redactKey(passStop.message, key)}); progress is saved and the search pass still runs`);
  if (playlistsOnly) {
    usedLine();
    if (passStop) process.exit(1);
    return;
  }

  // 3. Search.
  const todo = active.filter((r) => needsYoutubeSearch(r, ov(r), date));
  console.log(`YouTube: ${todo.length} artist(s) without an id to look at; search budget ${budget.limits.searches}, other units ${budget.limits.otherUnits}`);

  let notSearched = 0;
  let clean = null;
  const result =
    todo.length && !stopped
      ? await processItems(
          todo,
          async (record) => {
            const res = await findTopicChannel(record, deps, date);
            if (res.searched) changed = true;
            else notSearched++;
          },
          {
            save: () => {
              if (changed) state.lastUpdated = today();
              saveState(state);
            },
            onItem: progressLine(),
            onError: (r, err) => {
              console.log(`\n  ${r.name}: ${redactKey(err.message, key)}`);
              if (err.clean) clean = err;
            },
          }
        )
      : { ok: 0, failed: [], notReached: [], aborted: null };

  if (changed && !todo.length) saveState(state);
  console.log(`\n  done ${result.ok} (${result.ok - notSearched} searched, ${notSearched} with no known titles, so not searched), failed ${result.failed.length}, not reached ${result.notReached.length}`);
  console.log(`  used: ${budget.used.searches} of ${budget.limits.searches} searches, ${budget.used.other} of ${budget.limits.otherUnits} other units, ${budget.units()} units in all; from cache ${api.stats.cached}`);
  if (clean || stopped?.clean) {
    console.log(`  stopped: ${redactKey((clean ?? stopped).message, key)}`);
    return;
  }
  if (stopped || passStop || result.aborted || result.failed.length) {
    console.error(`\n${result.failed.length} failed${result.aborted ? `; stopped: ${redactKey(result.aborted, key)}` : ''}. Run again to continue.`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(`\nError: ${redactKey(err.message, key)}`);
  process.exit(1);
});
