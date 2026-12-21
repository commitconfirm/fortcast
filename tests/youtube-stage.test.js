import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  applyRefresh,
  buildKnown,
  candidateHits,
  createBudget,
  createYouTubeApi,
  decide,
  decodeEntities,
  findTopicChannel,
  isTopicTitleOf,
  musicbrainzTitles,
  needsYoutubeRefresh,
  needsYoutubeSearch,
  officialVideoTitles,
  parseCandidates,
  parseChannelUrl,
  redactKey,
  sharedTitleKeys,
  StageStop,
  titleKeys,
  uploadsPlaylistId,
} from '../scripts/lib/youtube.js';
import { buildOutputs, resolveRecord } from '../scripts/lib/build.js';

const KEY = 'AIzaSECRETKEY1234567890';
const UC = (c) => `UC${String(c).padEnd(22, 'x')}`;
const hit = (channelId, channelTitle, title) => ({ snippet: { channelId, channelTitle, title } });
const answer = (status, body, headers = {}) => ({ status, headers: { get: (k) => headers[k.toLowerCase()] ?? null }, text: async () => JSON.stringify(body) });
const noSleep = async () => {};

describe('titles', () => {
  it('decodes entities and matches the Topic title after the shared normaliser', () => {
    expect(decodeEntities('I&#39;m &amp; you &quot;x&quot;')).toBe('I\'m & you "x"');
    expect(isTopicTitleOf('Fat Dog - Topic', 'Fat Dog')).toBe(true);
    expect(isTopicTitleOf('FAT DOG - Topic', 'fat dog')).toBe(true);
    expect(isTopicTitleOf('Sunn O))) - Topic', 'Sunn O)))')).toBe(true);
    expect(isTopicTitleOf('The Wombats - Topic', 'Wombats')).toBe(true); // the shared normaliser drops a leading "the"
    expect(isTopicTitleOf('Fat Dog', 'Fat Dog')).toBe(false);
    expect(isTopicTitleOf('Fat Dog Mendoza - Topic', 'Fat Dog')).toBe(false);
    expect(isTopicTitleOf('Fat Dog - Topic Tutorials', 'Fat Dog')).toBe(false);
    expect(isTopicTitleOf('Fat Dog (Official) - Topic', 'Fat Dog')).toBe(false);
  });

  it('keeps the whole title and the title without a bracket or dash suffix, and drops short ones', () => {
    expect(titleKeys('Idaho - Live at Palisade Studios')).toEqual(['idaho live at palisade studios', 'idaho']);
    expect(titleKeys('Running (Remix)')).toEqual(['running remix', 'running']);
    expect(titleKeys('Go')).toEqual([]);
  });
});

describe('parseCandidates', () => {
  const body = {
    items: [
      hit(UC('a'), 'Fat Dog', 'Fat Dog - Running (Official Video)'),
      hit(UC('b'), 'Fat Dog - Topic', 'Bad Dog'),
      hit(UC('c'), 'Fat Dog Mendoza - Topic', 'Theme'),
      hit(UC('d'), 'Fat Dog - Topic', 'I&#39;m Not Scoobidoobidoo'),
      hit(UC('b'), 'Fat Dog - Topic', 'Snakes'),
      hit(UC('b'), 'Fat Dog - Topic', 'Snakes'),
    ],
  };
  it('takes only exactly titled Topic channels, at any rank, grouped with their song titles', () => {
    expect(parseCandidates(body, 'Fat Dog')).toEqual([
      { channelId: UC('b'), titles: ['Bad Dog', 'Snakes'], rank: 1 },
      { channelId: UC('d'), titles: ["I'm Not Scoobidoobidoo"], rank: 3 },
    ]);
  });
  it('ignores near-miss titles and malformed answers', () => {
    expect(parseCandidates({ items: [hit(UC('c'), 'Fat Dog Mendoza - Topic', 'x')] }, 'Fat Dog')).toEqual([]);
    expect(parseCandidates(null, 'Fat Dog')).toEqual([]);
    expect(parseCandidates({ items: [{}, null] }, 'Fat Dog')).toEqual([]);
  });
});

describe('evidence', () => {
  it('counts MusicBrainz titles by equality of a comparable form, each song once', () => {
    const known = buildKnown(['Bad Dog', 'Snakes', 'Vigilante', 'Running', 'King of the Slugs', 'Wither'], []);
    const h = candidateHits(['Bad Dog', 'Snakes (Live)', 'Snakes', 'Unrelated Song', 'Go'], known);
    expect(h.ids.sort()).toEqual(['bad dog', 'snakes']);
    expect(h.sources).toEqual(['musicbrainz']);
  });

  it('counts a song title found as whole words in an official-channel video title, at least 4 characters', () => {
    const known = buildKnown([], ['Fat Dog - Running (Official Video)', 'Fat Dog - All The Same | Later with Jools', 'Fat Dog - Ra (Live)']);
    const h = candidateHits(['Running', 'All The Same', 'Run', 'Ra', 'Runni'], known);
    expect(h.ids.sort()).toEqual(['all the same', 'running']);
    expect(h.sources).toEqual(['channel']);
  });

  it('reports both sources when both agree, and counts the known titles', () => {
    const known = buildKnown(['Snakes', 'Bad Dog'], ['Fat Dog - Snakes (Official Video)']);
    expect(known.total).toBe(3);
    expect(candidateHits(['Snakes', 'Bad Dog'], known).sources.sort()).toEqual(['channel', 'musicbrainz']);
  });

  it('does not count titles that another lineup artist also has', () => {
    const shared = sharedTitleKeys([new Set(['intro', 'bad dog']), new Set(['intro', 'other song'])]);
    expect([...shared]).toEqual(['intro']);
    const known = buildKnown(['Intro', 'Bad Dog'], []);
    expect(candidateHits(['Intro', 'Bad Dog'], known, shared).ids).toEqual(['bad dog']);
  });
});

describe('decide', () => {
  const c = (channelId, hits, sources = ['musicbrainz']) => ({ channelId, hits, sources });
  it('says no candidate, no known titles, no evidence', () => {
    expect(decide([], 10).status).toBe('no-candidate');
    expect(decide([c('A', ['x'.repeat(9)])], 0).status).toBe('no-titles');
    expect(decide([c('A', [])], 10).status).toBe('no-evidence');
    expect(decide([c('A', ['short'])], 10).status).toBe('no-evidence'); // one hit is not enough with 5 or more known titles
    expect(decide([c('A', ['short'])], 3).status).toBe('no-evidence'); // few known titles but the hit title is under 8 characters
  });
  it('accepts a lone candidate only with evidence', () => {
    expect(decide([c('A', ['one', 'two'])], 40)).toEqual({ status: 'accepted', channelId: 'A', hits: 2, evidence: 'musicbrainz' });
    expect(decide([c('A', ['long enough title'])], 4).status).toBe('accepted'); // one long hit, fewer than 5 known titles
    expect(decide([c('A', ['long enough title'])], 5).status).toBe('no-evidence');
  });
  it('is ambiguous when another candidate has half as many hits or more', () => {
    expect(decide([c('A', ['a', 'b', 'c', 'd']), c('B', ['a', 'b'])], 30)).toEqual({ status: 'ambiguous', candidates: 2 });
    expect(decide([c('A', ['a', 'b']), c('B', ['a', 'b'])], 30).status).toBe('ambiguous');
    expect(decide([c('A', ['long enough title']), c('B', ['long enough title'])], 3).status).toBe('ambiguous');
  });
  it('accepts when the others are clearly behind', () => {
    const res = decide([c('B', ['a']), c('A', ['a', 'b', 'c', 'd', 'e']), c('C', [])], 30);
    expect(res).toMatchObject({ status: 'accepted', channelId: 'A', hits: 5 });
  });
  it('names the evidence source', () => {
    expect(decide([c('A', ['a', 'b'], ['channel'])], 30).evidence).toBe('channel');
    expect(decide([c('A', ['a', 'b'], ['musicbrainz', 'channel'])], 30).evidence).toBe('both');
  });
});

describe('rules on the record', () => {
  const D = '2027-01-10';
  it('searches artists without an id, once, again only after the research interval', () => {
    expect(needsYoutubeSearch({ n: 1 }, {}, D)).toBe(true);
    expect(needsYoutubeSearch({ n: 1, removed: '2027-01-01' }, {}, D)).toBe(false);
    expect(needsYoutubeSearch({ n: 1, ids: { youtubeMusic: UC('m') } }, {}, D)).toBe(false);
    expect(needsYoutubeSearch({ n: 1 }, { ids: { youtubeMusic: UC('o') } }, D)).toBe(false);
    expect(needsYoutubeSearch({ n: 1 }, { ids: { youtubeMusic: null } }, D)).toBe(false); // the owner said none
    expect(needsYoutubeSearch({ n: 1, ytTopicSearch: { searched: '2027-01-05', result: 'no-evidence' } }, {}, D)).toBe(false);
    expect(needsYoutubeSearch({ n: 1, ytTopicSearch: { searched: '2026-10-01', result: 'no-evidence' } }, {}, D)).toBe(true);
    expect(needsYoutubeSearch({ n: 1, ytTopic: { id: UC('t'), verified: D } }, {}, D)).toBe(false);
  });

  it('refreshes ids after 25 days, never an override or MusicBrainz id', () => {
    const rec = (verified, extra = {}) => ({ n: 1, ytTopic: { id: UC('t'), verified }, ...extra });
    expect(needsYoutubeRefresh(rec('2027-01-05'), {}, D)).toBe(false);
    expect(needsYoutubeRefresh(rec('2027-01-15'), {}, '2027-02-09')).toBe(false); // exactly 25 days
    expect(needsYoutubeRefresh(rec('2027-01-15'), {}, '2027-02-10')).toBe(true);
    expect(needsYoutubeRefresh(rec('2026-12-01', { ids: { youtubeMusic: UC('m') } }), {}, D)).toBe(false);
    expect(needsYoutubeRefresh(rec('2026-12-01'), { ids: { youtubeMusic: UC('o') } }, D)).toBe(false);
  });

  it('keeps an id that still exists with its title, removes the rest', () => {
    const a = { name: 'Fat Dog', ytTopic: { id: UC('a'), verified: '2026-12-01' }, ytTopicSearch: { searched: '2026-12-01', result: 'accepted' } };
    const b = { name: 'Bleary Eyed', ytTopic: { id: UC('b'), verified: '2026-12-01' }, ytTopicSearch: { searched: '2026-12-01', result: 'accepted' } };
    const c = { name: 'Gone', ytTopic: { id: UC('c'), verified: '2026-12-01' } };
    const body = { items: [{ id: UC('a'), snippet: { title: 'Fat Dog - Topic' } }, { id: UC('b'), snippet: { title: 'Bleary Eyed Official' } }] };
    expect(applyRefresh([a, b, c], body, D)).toEqual({ kept: 1, removed: 2 });
    expect(a.ytTopic.verified).toBe(D);
    expect(b.ytTopic).toBeUndefined();
    expect(b.ytTopicSearch).toBeUndefined();
    expect(c.ytTopic).toBeUndefined();
  });
});

describe('findTopicChannel', () => {
  const search = (items) => async () => ({ items });
  const deps = (over = {}) => ({ known: async () => buildKnown(['Bad Dog', 'Snakes', 'Vigilante', 'Smile and Wave', 'Running'], []), search: search([]), shared: new Set(), ...over });

  it('accepts the channel whose titles match and stores source, dates and hit count, not titles', async () => {
    const rec = { n: 1, name: 'Fat Dog' };
    const res = await findTopicChannel(
      rec,
      deps({
        search: search([
          hit(UC('b'), 'Fat Dog - Topic', 'Bad Dog'),
          hit(UC('b'), 'Fat Dog - Topic', 'Snakes'),
          hit(UC('d'), 'Fat Dog - Topic', 'Ring a Digidoo'),
        ]),
      }),
      '2027-01-10'
    );
    expect(res.decision.status).toBe('accepted');
    expect(rec.ytTopic).toEqual({ id: UC('b'), source: 'search', found: '2027-01-10', verified: '2027-01-10', hits: 2, evidence: 'musicbrainz' });
    expect(rec.ytTopicSearch).toEqual({ searched: '2027-01-10', result: 'accepted' });
    expect(JSON.stringify(rec)).not.toMatch(/Snakes/);
  });

  it('records ambiguous with the candidate count and accepts nothing', async () => {
    const rec = { n: 1, name: 'Fat Dog' };
    await findTopicChannel(
      rec,
      deps({ search: search(['b', 'd'].flatMap((c) => [hit(UC(c), 'Fat Dog - Topic', 'Bad Dog'), hit(UC(c), 'Fat Dog - Topic', 'Snakes')])) }),
      '2027-01-10'
    );
    expect(rec.ytTopic).toBeUndefined();
    expect(rec.ytTopicSearch).toEqual({ searched: '2027-01-10', result: 'ambiguous', candidates: 2 });
  });

  it('records no candidate and no evidence', async () => {
    const a = { n: 1, name: 'Fat Dog' };
    await findTopicChannel(a, deps(), '2027-01-10');
    expect(a.ytTopicSearch.result).toBe('no-candidate');
    const b = { n: 2, name: 'Fat Dog' };
    await findTopicChannel(b, deps({ search: search([hit(UC('b'), 'Fat Dog - Topic', 'Unrelated')]) }), '2027-01-10');
    expect(b.ytTopicSearch.result).toBe('no-evidence');
    expect(b.ytTopic).toBeUndefined();
  });

  it('does not search, or record anything, for an artist with no known titles', async () => {
    let searched = 0;
    const rec = { n: 1, name: 'Fat Dog' };
    const res = await findTopicChannel(rec, deps({ known: async () => buildKnown([], []), search: async () => void searched++ }), '2027-01-10');
    expect(res.searched).toBe(false);
    expect(searched).toBe(0);
    expect(rec).toEqual({ n: 1, name: 'Fat Dog' });
  });

  it('leaves the record untouched when the search fails', async () => {
    const rec = { n: 1, name: 'Fat Dog' };
    await expect(findTopicChannel(rec, deps({ search: async () => { throw new Error('boom'); } }), '2027-01-10')).rejects.toThrow('boom');
    expect(rec).toEqual({ n: 1, name: 'Fat Dog' });
  });
});

describe('channel urls and official titles', () => {
  it('reads channel ids, handles and users', () => {
    expect(parseChannelUrl(`https://www.youtube.com/channel/${UC('q')}`)).toEqual({ kind: 'id', value: UC('q') });
    expect(parseChannelUrl('https://www.youtube.com/@fatdogband')).toEqual({ kind: 'handle', value: '@fatdogband' });
    expect(parseChannelUrl('https://www.youtube.com/user/blacklipstv')).toEqual({ kind: 'user', value: 'blacklipstv' });
    expect(parseChannelUrl('https://www.youtube.com/c/Custom')).toBeNull();
    expect(parseChannelUrl('not a url')).toBeNull();
    expect(uploadsPlaylistId(UC('q'))).toBe(`UU${'q'.padEnd(22, 'x')}`);
  });

  it('reads up to 100 videos from the uploads playlist, two pages', async () => {
    const calls = [];
    const api = {
      playlistItems: async (id, token) => {
        calls.push([id, token]);
        const n = token ? 50 : 50;
        return { items: Array.from({ length: n }, (_, i) => ({ snippet: { title: `v${token ?? 'a'}${i}` } })), nextPageToken: 'more' };
      },
    };
    const titles = await officialVideoTitles(api, `https://www.youtube.com/channel/${UC('q')}`);
    expect(titles).toHaveLength(100);
    expect(calls).toEqual([[`UU${'q'.padEnd(22, 'x')}`, undefined], [`UU${'q'.padEnd(22, 'x')}`, 'more']]);
  });

  it('resolves a handle with channels.list first, and gives nothing for an unresolvable link', async () => {
    const api = {
      channelByHandle: async () => ({ items: [{ contentDetails: { relatedPlaylists: { uploads: 'UUabc' } } }] }),
      playlistItems: async (id) => ({ items: [{ snippet: { title: `from ${id}` } }] }),
    };
    expect(await officialVideoTitles(api, 'https://www.youtube.com/@x')).toEqual(['from UUabc']);
    expect(await officialVideoTitles({ channelByHandle: async () => ({ items: [] }) }, 'https://www.youtube.com/@x')).toEqual([]);
    expect(await officialVideoTitles({}, 'https://www.youtube.com/c/x')).toEqual([]);
  });

  it('pages MusicBrainz recordings, at most three pages', async () => {
    const paths = [];
    const get = async (path) => {
      paths.push(path);
      return { 'recording-count': 1000, recordings: [{ title: `t${paths.length}` }] };
    };
    expect(await musicbrainzTitles(get, 'mb-1')).toEqual(['t1', 't2', 't3']);
    expect(paths).toEqual(['recording?artist=mb-1&limit=100&offset=0&fmt=json', 'recording?artist=mb-1&limit=100&offset=100&fmt=json', 'recording?artist=mb-1&limit=100&offset=200&fmt=json']);
    const few = async () => ({ 'recording-count': 40, recordings: [{ title: 'a' }] });
    expect(await musicbrainzTitles(few, 'mb-1')).toEqual(['a']);
  });
});

describe('the API wrapper', () => {
  const make = (fetchImpl, budget) => createYouTubeApi({ apiKey: KEY, budget, fetchImpl, sleep: noSleep, date: '2027-01-10' });

  it('sends the key only in a header, never in the URL', async () => {
    const seen = [];
    const budget = createBudget({ searches: 5, otherUnits: 10 });
    const api = make(async (url, init) => (seen.push([url, init.headers]), answer(200, { items: [] })), budget);
    await api.searchVideos('Fat Dog - Topic');
    await api.channels(['a', 'b']);
    expect(seen).toHaveLength(2);
    for (const [url, headers] of seen) {
      expect(url).not.toContain(KEY);
      expect(url).not.toMatch(/[?&]key=/);
      expect(headers['X-goog-api-key']).toBe(KEY);
    }
    expect(seen[0][0]).toContain('search?part=snippet&type=video&maxResults=50&q=Fat+Dog+-+Topic');
    expect(seen[1][0]).toContain('channels?part=snippet&id=a%2Cb');
  });

  it('counts a search as 100 units and every other call as 1, and stops at the budget', async () => {
    const budget = createBudget({ searches: 2, otherUnits: 1 });
    const api = make(async () => answer(200, { items: [] }), budget);
    await api.searchVideos('a');
    await api.searchVideos('b');
    await expect(api.searchVideos('c')).rejects.toBeInstanceOf(StageStop);
    await api.channels(['x']);
    await expect(api.channels(['y'])).rejects.toBeInstanceOf(StageStop);
    expect(budget.used).toEqual({ searches: 2, other: 1 });
    expect(budget.units()).toBe(201);
  });

  it('does not charge a search again that is answered from the cache', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yt-'));
    const budget = createBudget({ searches: 5, otherUnits: 5 });
    let calls = 0;
    const api = createYouTubeApi({ apiKey: KEY, budget, cacheDir: dir, date: '2027-01-10', sleep: noSleep, fetchImpl: async () => (calls++, answer(200, { items: [] })) });
    await api.searchVideos('a');
    await api.searchVideos('a');
    expect(calls).toBe(1);
    expect(budget.used.searches).toBe(1);
    const other = createYouTubeApi({ apiKey: KEY, budget, cacheDir: dir, date: '2027-01-11', sleep: noSleep, fetchImpl: async () => (calls++, answer(200, { items: [] })) });
    await other.searchVideos('a'); // a new day does not reuse a cached search
    expect(calls).toBe(2);
  });

  it('stops cleanly on a spent quota and never caches the answer', async () => {
    const budget = createBudget({ searches: 5, otherUnits: 5 });
    const api = make(async () => answer(403, { error: { code: 403, errors: [{ reason: 'quotaExceeded', message: 'x' }] } }), budget);
    const err = await api.searchVideos('a').catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.clean).toBe(true);
    expect(err.abort).toBe(true);
    expect(budget.used.searches).toBe(0);
  });

  it('stops hard on a bad key, with the key redacted from the message', async () => {
    const budget = createBudget({ searches: 5, otherUnits: 5 });
    const api = make(async () => answer(400, { error: { code: 400, errors: [{ reason: 'keyInvalid', message: `bad ${KEY}` }] } }), budget);
    const err = await api.channels(['a']).catch((e) => e);
    expect(err.abort).toBe(true);
    expect(err.clean).toBeUndefined();
    expect(err.message).not.toContain(KEY);
  });

  it('redacts the key from network error text', async () => {
    const budget = createBudget({ searches: 5, otherUnits: 5 });
    const logs = [];
    const api = createYouTubeApi({ apiKey: KEY, budget, sleep: noSleep, log: (m) => logs.push(m), fetchImpl: async () => { throw new Error(`failed ${KEY}`); } });
    const err = await api.channels(['a']).catch((e) => e);
    expect(err.message).not.toContain(KEY);
    expect(redactKey(`a ${KEY} b`, KEY)).toBe('a REDACTED b');
    expect(redactKey('no key', '')).toBe('no key');
  });

  it('treats a missing playlist (404) as an empty answer', async () => {
    const api = make(async () => answer(404, { error: { code: 404, errors: [{ reason: 'playlistNotFound' }] } }), createBudget({ searches: 1, otherUnits: 5 }));
    expect(await officialVideoTitles(api, `https://www.youtube.com/channel/${UC('q')}`)).toEqual([]);
  });
});

describe('build', () => {
  const record = (extra = {}) => ({ n: 1, id: 'fat-dog', name: 'Fat Dog', ...extra });

  it('puts an id found by the stage in lineup ids', () => {
    expect(resolveRecord(record({ ytTopic: { id: UC('s') } }), {}).ids.youtubeMusic).toBe(UC('s'));
  });
  it('never replaces a MusicBrainz id or an override', () => {
    expect(resolveRecord(record({ ytTopic: { id: UC('s') }, ids: { youtubeMusic: UC('m') } }), {}).ids.youtubeMusic).toBe(UC('m'));
    expect(resolveRecord(record({ ytTopic: { id: UC('s') }, ids: { youtubeMusic: UC('m') } }), { ids: { youtubeMusic: UC('o') } }).ids.youtubeMusic).toBe(UC('o'));
    expect(resolveRecord(record({ ytTopic: { id: UC('s') } }), { ids: { youtubeMusic: null } }).ids.youtubeMusic).toBeUndefined();
  });

  const state = (artists) => ({ year: 2027, lastUpdated: '2027-01-10', lastScrape: null, artists });
  it('adds a review section only when the stage has run, with counts and the ambiguous artists', () => {
    const base = Array.from({ length: 4 }, (_, i) => ({ n: i + 1, id: `a${i}`, name: `Artist ${i}` }));
    const quiet = buildOutputs({ state: state(base), overrides: {} });
    expect(quiet.review).not.toContain('YouTube Music ids found by search');
    const arts = [
      { ...base[0], ytTopic: { id: UC('a'), source: 'search', found: 'd', verified: 'd', hits: 3, evidence: 'both' }, ytTopicSearch: { searched: 'd', result: 'accepted' } },
      { ...base[1], ytTopicSearch: { searched: 'd', result: 'ambiguous', candidates: 5 } },
      { ...base[2], ytTopicSearch: { searched: 'd', result: 'no-candidate' } },
      { ...base[3], ids: { youtubeMusic: UC('m') } },
    ];
    const out = buildOutputs({ state: state(arts), overrides: {} });
    expect(out.review).toContain('Searched 3; accepted 1 (evidence: MusicBrainz titles 0, official channel titles 0, both 1); ambiguous 1; no candidate 1; no evidence 0.');
    expect(out.review).toContain('- Artist 1 (5 channels)');
    expect(out.lineup.artists[0].ids.youtubeMusic).toBe(UC('a'));
    expect(out.stats.youtubeStage.withoutId).toBe(2);
  });
});
