import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildKnown,
  createBudget,
  createYouTubeApi,
  decidePlaylistPass,
  findTopicFromPlaylists,
  needsYoutubePlaylistPass,
  needsYoutubeSearch,
  orderPlaylists,
  redactKey,
  runPlaylistPass,
  topicVideosIn,
  usedYoutubeIds,
} from '../scripts/lib/youtube.js';
import { buildOutputs } from '../scripts/lib/build.js';

const KEY = 'AIzaSECRETKEY1234567890';
const UC = (c) => `UC${String(c).padEnd(22, 'x')}`;
const D = '2027-01-10';
const answer = (status, body) => ({ status, headers: { get: () => null }, text: async () => JSON.stringify(body) });
const noSleep = async () => {};
const pl = (id, title) => ({ id, snippet: { title } });
const item = (videoId, ownerId, ownerTitle, title = `Song ${videoId}`) => ({ snippet: { title, videoOwnerChannelId: ownerId, videoOwnerChannelTitle: ownerTitle, resourceId: { videoId } } });
const rec = (extra = {}) => ({ n: 1, id: 'fat-dog', name: 'Fat Dog', festival: { links: { youtube: `https://www.youtube.com/channel/${UC('own')}` } }, ...extra });

describe('orderPlaylists', () => {
  it('puts release-like playlists first, keeps API order otherwise and takes at most 8', () => {
    const body = { items: [pl('a', 'Favourites'), pl('b', 'Studio sessions'), pl('c', 'WOOF. (Album)'), pl('d', 'Singles'), pl('e', 'Fat Dog Radio'), pl('f', 'Tour 2024'), pl('g', 'EP'), pl('h', 'Mixes'), pl('i', 'Discography'), pl('j', 'More')] };
    const out = orderPlaylists(body, 'Fat Dog');
    expect(out.map((p) => p.id)).toEqual(['c', 'd', 'e', 'f', 'g', 'i', 'a', 'b']);
    expect(out).toHaveLength(8);
  });
  it('ignores malformed entries and answers', () => {
    expect(orderPlaylists(null, 'x')).toEqual([]);
    expect(orderPlaylists({ items: [{ snippet: {} }, null, pl('a', 'Album')] }, 'x').map((p) => p.id)).toEqual(['a']);
  });
});

describe('topicVideosIn', () => {
  it('collects distinct videos per exactly titled Topic channel only', () => {
    const owned = new Map();
    topicVideosIn(
      [item('v1', UC('t'), 'Fat Dog - Topic'), item('v1', UC('t'), 'Fat Dog - Topic'), item('v2', UC('t'), 'Fat Dog - Topic'), item('v3', UC('u'), 'Big Black - Topic'), item('v4', UC('w'), 'Fat Dog Mendoza - Topic'), { snippet: {} }, null],
      'Fat Dog',
      owned
    );
    expect([...owned.keys()]).toEqual([UC('t')]);
    expect([...owned.get(UC('t')).keys()]).toEqual(['v1', 'v2']);
  });
});

describe('decidePlaylistPass', () => {
  const owned = (o) => new Map(Object.entries(o).map(([id, vids]) => [id, new Map(vids.map((v) => [v, v]))]));
  const free = () => false;
  it('accepts one exactly titled channel owning two videos', () => {
    expect(decidePlaylistPass(owned({ [UC('t')]: ['a', 'b'] }), free)).toEqual({ status: 'accepted', channelId: UC('t'), videos: 2 });
  });
  it('rejects other artists Topic channels (real false positives: no matching owner at all)', () => {
    // Violet Grohl's playlists held "Big Black - Topic"; Oscar Lindsey's held "The Beach Boys - Topic": parsed away by (a)
    const o = new Map();
    topicVideosIn([item('a', UC('bb'), 'Big Black - Topic'), item('b', UC('bb'), 'Big Black - Topic')], 'Violet Grohl', o);
    topicVideosIn([item('a', UC('bs'), 'The Beach Boys - Topic'), item('b', UC('bs'), 'The Beach Boys - Topic')], 'Oscar Lindsey', o);
    expect(decidePlaylistPass(o, free).status).toBe('no-topic');
  });
  it('rejects a near-miss title', () => {
    const o = new Map();
    topicVideosIn([item('a', UC('n'), 'Fat Dogs - Topic'), item('b', UC('n'), 'Fat Dogs - Topic'), item('c', UC('n'), 'Fat Dog - Topic Tutorials'), item('d', UC('n'), 'Fat Dog - Topic Tutorials')], 'Fat Dog', o);
    expect(decidePlaylistPass(o, free).status).toBe('no-topic');
  });
  it('needs two distinct videos', () => {
    expect(decidePlaylistPass(owned({ [UC('t')]: ['a'] }), free).status).toBe('one-video');
  });
  it('is ambiguous with a second same-titled channel, even one with a single video', () => {
    expect(decidePlaylistPass(owned({ [UC('t')]: ['a', 'b', 'c'], [UC('u')]: ['d'] }), free)).toEqual({ status: 'ambiguous', candidates: 2 });
  });
  it('rejects an id that another lineup artist already holds', () => {
    expect(decidePlaylistPass(owned({ [UC('t')]: ['a', 'b'] }), (id) => id === UC('t')).status).toBe('taken');
  });
});

describe('usedYoutubeIds and eligibility', () => {
  it('collects ids from any source, per artist', () => {
    const records = [
      { n: 1, ytTopic: { id: UC('a') } },
      { n: 2, ids: { youtubeMusic: UC('b') } },
      { n: 3 },
    ];
    const ov = (r) => (r.n === 3 ? { ids: { youtubeMusic: UC('d') } } : {});
    const used = usedYoutubeIds(records, ov);
    expect([...used.get(UC('a'))]).toEqual([1]);
    expect([...used.get(UC('b'))]).toEqual([2]);
    expect([...used.get(UC('d'))]).toEqual([3]);
  });

  it('runs for an artist with a festival YouTube link and no id, once per 25 days', () => {
    expect(needsYoutubePlaylistPass(rec(), {}, D)).toBe(true);
    expect(needsYoutubePlaylistPass({ n: 1, name: 'x' }, {}, D)).toBe(false);
    expect(needsYoutubePlaylistPass(rec({ festival: { links: { youtube: 'https://www.youtube.com/c/FatDog' } } }), {}, D)).toBe(false);
    expect(needsYoutubePlaylistPass(rec({ ytPlaylistPass: { examined: '2027-01-01', result: 'no-topic' } }), {}, D)).toBe(false);
    expect(needsYoutubePlaylistPass(rec({ ytPlaylistPass: { examined: '2026-12-01', result: 'no-topic' } }), {}, D)).toBe(true);
    expect(needsYoutubePlaylistPass(rec({ removed: '2027-01-01' }), {}, D)).toBe(false);
  });

  it('never touches an artist with an override or MusicBrainz id', () => {
    expect(needsYoutubePlaylistPass(rec(), { ids: { youtubeMusic: UC('o') } }, D)).toBe(false);
    expect(needsYoutubePlaylistPass(rec(), { ids: { youtubeMusic: null } }, D)).toBe(false);
    expect(needsYoutubePlaylistPass(rec({ ids: { youtubeMusic: UC('m') } }), {}, D)).toBe(false);
    expect(needsYoutubePlaylistPass(rec({ ytTopic: { id: UC('s'), verified: D } }), {}, D)).toBe(false);
  });

  it('the pass marker does not stop the search pass', () => {
    expect(needsYoutubeSearch(rec({ ytPlaylistPass: { examined: D, result: 'no-topic' } }), {}, D)).toBe(true);
  });
});

describe('findTopicFromPlaylists', () => {
  const mkApi = (playlists, itemsBy, calls = []) => ({
    channelByHandle: async (h) => (calls.push(['handle', h]), { items: [{ id: UC('h') }] }),
    channelByUsername: async (u) => (calls.push(['user', u]), { items: [{ id: UC('u') }] }),
    playlistsOf: async (id) => (calls.push(['playlists', id]), { items: playlists }),
    playlistItems: async (id) => (calls.push(['items', id]), { items: itemsBy[id] ?? [] }),
  });
  const topic = (v, id = UC('t'), t = 'Fat Dog - Topic') => item(v, id, t);

  it('accepts, stores source, dates and the owned video count, and stops scanning at once', async () => {
    const calls = [];
    const api = mkApi([pl('p1', 'Album'), pl('p2', 'Singles'), pl('p3', 'EP')], { p1: [topic('a'), topic('b'), topic('c')], p2: [topic('d')] }, calls);
    const r = rec();
    const res = await findTopicFromPlaylists(r, { api, taken: () => false }, D);
    expect(res.examined).toBe(true);
    expect(r.ytTopic).toEqual({ id: UC('t'), source: 'playlist', found: D, verified: D, videos: 3 });
    expect(r.ytPlaylistPass).toEqual({ examined: D, result: 'accepted' });
    expect(r.ytTopicSearch).toBeUndefined();
    expect(calls.filter((c) => c[0] === 'items')).toEqual([['items', 'p1']]);
  });

  it('adds up videos across playlists and scans at most 8', async () => {
    const calls = [];
    const lists = Array.from({ length: 12 }, (_, i) => pl(`p${i}`, 'Mix'));
    const api = mkApi(lists, { p0: [topic('a')] }, calls);
    const r = rec();
    await findTopicFromPlaylists(r, { api, taken: () => false }, D);
    expect(calls.filter((c) => c[0] === 'items')).toHaveLength(8);
    expect(r.ytTopic).toBeUndefined();
    expect(r.ytPlaylistPass).toEqual({ examined: D, result: 'one-video' });

    const api2 = mkApi([pl('p0', 'Mix'), pl('p1', 'Mix')], { p0: [topic('a')], p1: [topic('b')] });
    const r2 = rec();
    await findTopicFromPlaylists(r2, { api: api2, taken: () => false }, D);
    expect(r2.ytTopic.videos).toBe(2);
  });

  it('records ambiguous and records nothing else', async () => {
    const api = mkApi([pl('p1', 'Album')], { p1: [topic('a'), topic('b'), topic('c', UC('r'))] });
    const r = rec();
    await findTopicFromPlaylists(r, { api, taken: () => false }, D);
    expect(r.ytTopic).toBeUndefined();
    expect(r.ytPlaylistPass).toEqual({ examined: D, result: 'ambiguous', candidates: 2 });
  });

  it('rejects an id another artist holds', async () => {
    const api = mkApi([pl('p1', 'Album')], { p1: [topic('a'), topic('b')] });
    const r = rec();
    await findTopicFromPlaylists(r, { api, taken: (id) => id === UC('t') }, D);
    expect(r.ytTopic).toBeUndefined();
    expect(r.ytPlaylistPass.result).toBe('taken');
  });

  it('resolves a handle or user with the channels call and reads that channel', async () => {
    const calls = [];
    const a1 = mkApi([], {}, calls);
    await findTopicFromPlaylists(rec({ festival: { links: { youtube: 'https://www.youtube.com/@fatdog' } } }), { api: a1, taken: () => false }, D);
    expect(calls).toEqual([['handle', '@fatdog'], ['playlists', UC('h')]]);
    calls.length = 0;
    await findTopicFromPlaylists(rec({ festival: { links: { youtube: 'https://www.youtube.com/user/fatdog' } } }), { api: a1, taken: () => false }, D);
    expect(calls).toEqual([['user', 'fatdog'], ['playlists', UC('u')]]);
  });

  it('does nothing for a /c/ link or an unresolvable handle, and records nothing', async () => {
    const calls = [];
    const api = { ...mkApi([], {}, calls), channelByHandle: async () => ({ items: [] }) };
    const r1 = rec({ festival: { links: { youtube: 'https://www.youtube.com/c/FatDog' } } });
    expect((await findTopicFromPlaylists(r1, { api, taken: () => false }, D)).examined).toBe(false);
    const r2 = rec({ festival: { links: { youtube: 'https://www.youtube.com/@gone' } } });
    expect((await findTopicFromPlaylists(r2, { api, taken: () => false }, D)).examined).toBe(false);
    expect(r1.ytPlaylistPass).toBeUndefined();
    expect(r2.ytPlaylistPass).toBeUndefined();
  });

  it('a failed call leaves the record untouched', async () => {
    const api = { ...mkApi([pl('p1', 'Album')], {}), playlistItems: async () => { throw new Error('boom'); } };
    const r = rec();
    await expect(findTopicFromPlaylists(r, { api, taken: () => false }, D)).rejects.toThrow('boom');
    expect(r).toEqual(rec());
  });

  it('records the title hit count when known titles are at hand, without requiring it', async () => {
    const api = mkApi([pl('p1', 'Album')], { p1: [item('a', UC('t'), 'Fat Dog - Topic', 'Running'), item('b', UC('t'), 'Fat Dog - Topic', 'Vigilante')] });
    const known = buildKnown(['Running', 'Vigilante'], []);
    const r = rec();
    await findTopicFromPlaylists(r, { api, taken: () => false, knownPeek: async () => known }, D);
    expect(r.ytTopic.titleHits).toBe(2);
    const r2 = rec();
    await findTopicFromPlaylists(r2, { api, taken: () => false, knownPeek: async () => buildKnown([], []) }, D);
    expect(r2.ytTopic.id).toBe(UC('t'));
    expect(r2.ytTopic.titleHits).toBeUndefined();
  });
});

describe('runPlaylistPass with the real API wrapper', () => {
  const makeApi = (fetchImpl, otherUnits) => createYouTubeApi({ apiKey: KEY, budget: createBudget({ searches: 0, otherUnits }), cacheDir: mkdtempSync(join(tmpdir(), 'ytpl-')), fetchImpl, sleep: noSleep, date: D });
  const topicItems = (n) => Array.from({ length: n }, (_, i) => item(`v${i}`, UC('t'), 'Fat Dog - Topic'));
  const fetcher = (urls) => async (url) => {
    urls.push(url);
    const owner = /channelId=(UC\w+)/.exec(url)?.[1];
    if (url.includes('/playlists?')) return answer(200, { items: [pl(`PL${owner}`, 'Album')] });
    if (url.includes('/playlistItems?')) return answer(200, { items: topicItems(3) });
    return answer(200, { items: [] });
  };

  it('accepts through the API, never putting the key in a URL', async () => {
    const urls = [];
    const api = makeApi(fetcher(urls), 50);
    const r = rec();
    const out = await runPlaylistPass({ records: [r], api, ov: () => ({}), used: new Map(), date: D, log: () => {} });
    expect(out.accepted).toBe(1);
    expect(urls.length).toBe(2);
    for (const u of urls) expect(u).not.toContain(KEY);
    expect(urls[0]).toContain('playlists?part=snippet&channelId=');
    expect(urls[0]).toContain('maxResults=50');
    expect(urls[1]).toContain('playlistItems?part=snippet&maxResults=50&playlistId=PL');
  });

  it('stops cleanly when the budget is reached, keeping the work already done', async () => {
    const urls = [];
    const api = makeApi(fetcher(urls), 3); // artist 1 costs 2 calls; artist 2 gets 1 then is cut off
    const a = rec({ n: 1 });
    const b = rec({ n: 2, name: 'Fat Dog Two', festival: { links: { youtube: `https://www.youtube.com/channel/${UC('own2')}` } } });
    const c = rec({ n: 3, festival: { links: { youtube: `https://www.youtube.com/channel/${UC('own3')}` } } });
    let saves = 0;
    const out = await runPlaylistPass({ records: [a, b, c], api, ov: () => ({}), used: new Map(), date: D, save: () => saves++, log: () => {} });
    expect(out.stopped?.clean).toBe(true);
    expect(urls.length).toBe(3); // never sends past the budget
    expect(a.ytTopic.id).toBe(UC('t'));
    expect(b.ytTopic).toBeUndefined();
    expect(b.ytPlaylistPass).toBeUndefined();
    expect(c.ytPlaylistPass).toBeUndefined();
    expect(saves).toBeGreaterThan(0);
    expect(out.notReached).toBe(1);
  });

  it('a failed API call records nothing and a leaked key is redacted', async () => {
    const api = makeApi(async () => { throw new Error(`network down ${KEY}`); }, 50);
    const r = rec();
    const lines = [];
    const out = await runPlaylistPass({ records: [r], api, ov: () => ({}), used: new Map(), date: D, log: (l) => lines.push(l), key: KEY });
    expect(out.failed).toBe(1);
    expect(r).toEqual(rec());
    expect(lines.join('\n')).not.toContain(KEY);
  });

  it('two artists cannot both take one channel id', async () => {
    const urls = [];
    const api = makeApi(fetcher(urls), 50);
    const a = rec({ n: 1 });
    const b = rec({ n: 2, name: 'Fat Dog', festival: { links: { youtube: `https://www.youtube.com/channel/${UC('own2')}` } } });
    const used = new Map();
    await runPlaylistPass({ records: [a, b], api, ov: () => ({}), used, date: D, log: () => {} });
    expect(a.ytTopic.id).toBe(UC('t'));
    expect(b.ytTopic).toBeUndefined();
    expect(b.ytPlaylistPass.result).toBe('taken');
  });
});

describe('review report', () => {
  it('counts ids by source and lists ambiguous artists of the playlist pass', () => {
    const base = Array.from({ length: 4 }, (_, i) => ({ n: i + 1, id: `a${i}`, name: `Artist ${i}` }));
    const arts = [
      { ...base[0], ytTopic: { id: UC('a'), source: 'search', found: 'd', verified: 'd', hits: 3, evidence: 'both' }, ytTopicSearch: { searched: 'd', result: 'accepted' } },
      { ...base[1], ytTopic: { id: UC('b'), source: 'playlist', found: 'd', verified: 'd', videos: 4 }, ytPlaylistPass: { examined: 'd', result: 'accepted' } },
      { ...base[2], ytPlaylistPass: { examined: 'd', result: 'ambiguous', candidates: 2 } },
      { ...base[3], ids: { youtubeMusic: UC('m') } },
    ];
    const out = buildOutputs({ state: { year: 2027, lastUpdated: '2027-01-10', lastScrape: null, artists: arts }, overrides: {} });
    expect(out.review).toContain('Ids by source: MusicBrainz 1, search 1, playlist 1.');
    expect(out.review).toContain('Artists the playlist pass looked at: 2');
    expect(out.review).toContain('- Artist 2 (2 channels)');
    expect(out.stats.youtubeStage.fromPlaylist).toBe(1);
    expect(out.lineup.artists[1].ids.youtubeMusic).toBe(UC('b'));
  });
  it('redactKey is still exported for the stage', () => {
    expect(redactKey(`x ${KEY}`, KEY)).toBe('x REDACTED');
  });
});
