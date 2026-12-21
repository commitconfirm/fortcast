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
  findTopicChannel,
  applyRefresh,
  makeClaimer,
  youtubeClassifier,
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
    expect(out.map((p) => p.id)).toEqual(['c', 'd', 'f', 'g', 'i', 'a', 'b', 'e']);
    const sub = orderPlaylists({ items: [pl('x', 'Fat Doggerel'), pl('y', 'Fat Dog')] }, 'Fat Dog');
    expect(sub.map((p) => p.id)).toEqual(['y', 'x']); // whole-word name match only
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

  it('accepts, stores source, dates and the owned video count, scanning every selected playlist', async () => {
    const calls = [];
    const api = mkApi([pl('p1', 'Album'), pl('p2', 'Singles'), pl('p3', 'EP')], { p1: [topic('a'), topic('b'), topic('c')], p2: [topic('d')] }, calls);
    const r = rec();
    const res = await findTopicFromPlaylists(r, { api, taken: () => false }, D);
    expect(res.examined).toBe(true);
    expect(r.ytTopic).toEqual({ id: UC('t'), source: 'playlist', found: D, verified: D, videos: 4 });
    expect(r.ytPlaylistPass).toEqual({ examined: D, result: 'accepted' });
    expect(r.ytTopicSearch).toBeUndefined();
    expect(calls.filter((c) => c[0] === 'items')).toEqual([['items', 'p1'], ['items', 'p2'], ['items', 'p3']]);
  });

  it('adds up videos across playlists and scans at most 8', async () => {
    const calls = [];
    const lists = Array.from({ length: 12 }, (_, i) => pl(`p${i}`, 'Mix'));
    const api = mkApi(lists, { p0: [topic('a')] }, calls);
    const r = rec();
    await findTopicFromPlaylists(r, { api, taken: () => false }, D);
    expect(calls.filter((c) => c[0] === 'items')).toHaveLength(8);
    expect(r.ytTopic).toBeUndefined();
    expect(r.ytPlaylistPass).toEqual({ examined: D, result: 'one-video', partial: true }); // 12 playlists, 8 scanned

    const api2 = mkApi([pl('p0', 'Album'), pl('p1', 'Album')], { p0: [topic('a')], p1: [topic('b')] });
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

  it('resolves a handle or user with the channels call and reads that channel', async () => {
    const calls = [];
    const a1 = mkApi([], {}, calls);
    await findTopicFromPlaylists(rec({ festival: { links: { youtube: 'https://www.youtube.com/@fatdog' } } }), { api: a1, taken: () => false }, D);
    expect(calls).toEqual([['handle', '@fatdog'], ['playlists', UC('h')]]);
    calls.length = 0;
    await findTopicFromPlaylists(rec({ festival: { links: { youtube: 'https://www.youtube.com/user/fatdog' } } }), { api: a1, taken: () => false }, D);
    expect(calls).toEqual([['user', 'fatdog'], ['playlists', UC('u')]]);
  });

  it('does nothing for a /c/ link; an unresolvable handle is recorded as no-channel', async () => {
    const calls = [];
    const api = { ...mkApi([], {}, calls), channelByHandle: async () => ({ items: [] }) };
    const r1 = rec({ festival: { links: { youtube: 'https://www.youtube.com/c/FatDog' } } });
    expect((await findTopicFromPlaylists(r1, { api, taken: () => false }, D)).examined).toBe(false);
    expect(r1.ytPlaylistPass).toBeUndefined();
    const r2 = rec({ festival: { links: { youtube: 'https://www.youtube.com/@gone' } } });
    expect((await findTopicFromPlaylists(r2, { api, taken: () => false }, D)).examined).toBe(true);
    expect(r2.ytPlaylistPass).toEqual({ examined: D, result: 'no-channel' }); // an answer, not a failure
  });

  it('a failed call leaves the record untouched', async () => {
    const api = { ...mkApi([pl('p1', 'Album')], {}), playlistItems: async () => { throw new Error('boom'); } };
    const r = rec();
    await expect(findTopicFromPlaylists(r, { api, taken: () => false }, D)).rejects.toThrow('boom');
    expect(r).toEqual(rec());
  });

  it('records the title hit count over the full scan when known titles are at hand', async () => {
    const api = mkApi([pl('p1', 'Album')], { p1: [item('a', UC('t'), 'Fat Dog - Topic', 'Running'), item('b', UC('t'), 'Fat Dog - Topic', 'Vigilante')] });
    const known = buildKnown(['Running', 'Vigilante'], []);
    const r = rec();
    await findTopicFromPlaylists(r, { api, known: async () => known }, D);
    expect(r.ytTopic.titleHits).toBe(2);
    const r2 = rec();
    await findTopicFromPlaylists(r2, { api, known: async () => buildKnown([], []) }, D);
    expect(r2.ytTopic.id).toBe(UC('t')); // no known titles: two videos in an Album playlist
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

  it('two artists cannot keep one channel id: neither does, both marked conflict', async () => {
    const urls = [];
    const api = makeApi(fetcher(urls), 50);
    const a = rec({ n: 1 });
    const b = rec({ n: 2, name: 'Fat Dog', festival: { links: { youtube: `https://www.youtube.com/channel/${UC('own2')}` } } });
    const used = new Map();
    await runPlaylistPass({ records: [a, b], api, ov: () => ({}), used, date: D, log: () => {} });
    expect(a.ytTopic).toBeUndefined();
    expect(b.ytTopic).toBeUndefined();
    expect(a.ytPlaylistPass.result).toBe('conflict');
    expect(b.ytPlaylistPass.result).toBe('conflict');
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

const mkApi2 = (playlists, itemsBy, calls = []) => ({
  channelByHandle: async () => ({ items: [{ id: UC('h') }] }),
  channelByUsername: async () => ({ items: [{ id: UC('u') }] }),
  playlistsOf: async () => (typeof playlists === 'function' ? playlists() : { items: playlists }),
  playlistItems: async (id) => (calls.push(id), typeof itemsBy === 'function' ? itemsBy(id) : { items: itemsBy[id] ?? [] }),
});
const tp = (v, t = 'Fat Dog - Topic', id = UC('t')) => item(v, id, t);
const nodeps = { taken: () => false };

describe('review fix 1: dead channels are answers', () => {
  it('classifies 404 on playlists.list and channelNotFound as answers, other endpoints unchanged', () => {
    expect(youtubeClassifier('playlists', { requireItems: true })(404, { error: {} })).toBe('ok');
    expect(youtubeClassifier('channels')(404, { error: {} })).toBe('fail');
  });
  it('records no-channel for a playlists answer without items or a non-fatal 4xx, and rethrows a 5xx', async () => {
    const r1 = rec();
    await findTopicFromPlaylists(r1, { api: mkApi2(() => ({ error: { code: 404 } }), {}), ...nodeps }, D);
    expect(r1.ytPlaylistPass).toEqual({ examined: D, result: 'no-channel' });
    const r2 = rec();
    const e4 = Object.assign(new Error('gone'), { status: 400 });
    await findTopicFromPlaylists(r2, { api: mkApi2(() => { throw e4; }, {}), ...nodeps }, D);
    expect(r2.ytPlaylistPass.result).toBe('no-channel');
    const r3 = rec();
    const e5 = Object.assign(new Error('down'), { status: 503 });
    await expect(findTopicFromPlaylists(r3, { api: mkApi2(() => { throw e5; }, {}), ...nodeps }, D)).rejects.toThrow('down');
    expect(r3.ytPlaylistPass).toBeUndefined();
  });
  it('dead channels never count toward the consecutive-error stop', async () => {
    const records = Array.from({ length: 5 }, (_, i) => rec({ n: i + 1, festival: { links: { youtube: `https://www.youtube.com/channel/${UC(`dead${i}`)}` } } }));
    const api = mkApi2(() => ({ error: { code: 404 } }), {});
    const out = await runPlaylistPass({ records, api, ov: () => ({}), used: new Map(), date: D, log: () => {} });
    expect(out.stopped).toBeNull();
    expect(out.failed).toBe(0);
    expect(records.every((r) => r.ytPlaylistPass.result === 'no-channel')).toBe(true);
    expect(records.every((r) => needsYoutubePlaylistPass(r, {}, D))).toBe(false);
  });
  it('network errors do stop the pass after three in a row, counted exactly, and it is not a clean stop', async () => {
    const records = Array.from({ length: 5 }, (_, i) => rec({ n: i + 1 }));
    const api = mkApi2(() => { throw Object.assign(new Error('net'), { status: undefined }); }, {});
    const out = await runPlaylistPass({ records, api, ov: () => ({}), used: new Map(), date: D, log: () => {} });
    expect(out.failed).toBe(3);
    expect(out.notReached).toBe(2);
    expect(out.stopped).toBeTruthy();
    expect(out.stopped.clean).toBeFalsy();
  });
});

describe('review fix 2: acceptance needs scanning everything and corroboration', () => {
  it('sees a rival channel in a later playlist', async () => {
    const calls = [];
    const api = mkApi2([pl('p1', 'Album'), pl('p2', 'Singles')], { p1: [tp('a'), tp('b')], p2: [tp('c', 'Fat Dog - Topic', UC('r'))] }, calls);
    const r = rec();
    await findTopicFromPlaylists(r, nodeps && { api, ...nodeps }, D);
    expect(calls).toEqual(['p1', 'p2']);
    expect(r.ytTopic).toBeUndefined();
    expect(r.ytPlaylistPass.result).toBe('ambiguous');
  });
  it('with known titles needs a title hit among the channel tracks', async () => {
    const api = mkApi2([pl('p1', 'Mix')], { p1: [item('a', UC('t'), 'Fat Dog - Topic', 'Zzzzzzz one'), item('b', UC('t'), 'Fat Dog - Topic', 'Zzzzzzz two')] });
    const r = rec();
    await findTopicFromPlaylists(r, { api, known: async () => buildKnown(['Running', 'Vigilante'], []) }, D);
    expect(r.ytTopic).toBeUndefined();
    expect(r.ytPlaylistPass.result).toBe('no-evidence');
    const api2 = mkApi2([pl('p1', 'Mix')], { p1: [item('a', UC('t'), 'Fat Dog - Topic', 'Running'), item('b', UC('t'), 'Fat Dog - Topic', 'Other thing')] });
    const r2 = rec();
    await findTopicFromPlaylists(r2, { api: api2, known: async () => buildKnown(['Running', 'Vigilante'], []) }, D);
    expect(r2.ytTopic.titleHits).toBe(1); // a hit, even in a plain mix
  });
  it('with no known titles needs two videos in release-like playlists, not favourites, covers, mix or radio', async () => {
    for (const title of ['Favourites', 'Covers', 'Likes', 'Summer mix', 'Fat Dog Radio', 'Inspiration', 'My playlist', 'Random']) {
      const r = rec();
      await findTopicFromPlaylists(r, { api: mkApi2([pl('p1', title)], { p1: [tp('a'), tp('b')] }), known: async () => buildKnown([], []) }, D);
      expect(r.ytTopic, title).toBeUndefined();
      expect(r.ytPlaylistPass.result, title).toBe('no-evidence');
    }
    for (const title of ['Albums', 'Fat Dog', 'Discography', '2024 releases', 'Singles']) {
      const r = rec();
      await findTopicFromPlaylists(r, { api: mkApi2([pl('p1', title)], { p1: [tp('a'), tp('b')] }) }, D);
      expect(r.ytTopic?.id, title).toBe(UC('t'));
    }
  });
  it('counts only videos in release-like playlists, across playlists', async () => {
    const r = rec();
    await findTopicFromPlaylists(r, { api: mkApi2([pl('p1', 'Album'), pl('p2', 'Favourites')], { p1: [tp('a')], p2: [tp('b')] }) }, D);
    expect(r.ytTopic).toBeUndefined();
    expect(r.ytPlaylistPass.result).toBe('no-evidence');
  });
});

describe('review fix 3: one id for one artist', () => {
  const setup = () => {
    const a = { n: 1, name: 'A', ytTopic: { id: UC('t'), source: 'playlist', verified: D } };
    const b = { n: 2, name: 'B' };
    const c = { n: 3, name: 'C' };
    const records = [a, b, c];
    return { a, b, c, claim: makeClaimer({ records, ov: () => ({}), used: usedYoutubeIds(records, () => ({})), date: D }) };
  };
  it('a pass-sourced holder loses the id too, both are marked conflict and a third artist cannot take it', () => {
    const { a, b, c, claim } = setup();
    expect(claim(b, UC('t'))).toBe('conflict');
    expect(a.ytTopic).toBeUndefined();
    expect(a.ytPlaylistPass).toEqual({ examined: D, result: 'conflict' });
    expect(claim(c, UC('t'))).toBe('conflict');
  });
  it('a search-sourced holder gets a conflict search marker', () => {
    const a = { n: 1, name: 'A', ytTopic: { id: UC('t'), source: 'search', verified: D }, ytTopicSearch: { searched: '2027-01-01', result: 'accepted' } };
    const b = { n: 2, name: 'B' };
    const claim = makeClaimer({ records: [a, b], ov: () => ({}), used: usedYoutubeIds([a, b], () => ({})), date: D });
    expect(claim(b, UC('t'))).toBe('conflict');
    expect(a.ytTopic).toBeUndefined();
    expect(a.ytTopicSearch).toEqual({ searched: D, result: 'conflict' });
  });
  it('against a MusicBrainz or override id the newcomer simply loses', () => {
    const a = { n: 1, name: 'A', ids: { youtubeMusic: UC('t') } };
    const b = { n: 2, name: 'B' };
    const claim = makeClaimer({ records: [a, b], ov: () => ({}), used: usedYoutubeIds([a, b], () => ({})), date: D });
    expect(claim(b, UC('t'))).toBe('taken');
    expect(a.ids.youtubeMusic).toBe(UC('t'));
    const o = { n: 3, name: 'O' };
    const claim2 = makeClaimer({ records: [o, b], ov: (r) => (r.n === 3 ? { ids: { youtubeMusic: UC('q') } } : {}), used: usedYoutubeIds([o, b], (r) => (r.n === 3 ? { ids: { youtubeMusic: UC('q') } } : {})), date: D });
    expect(claim2(b, UC('q'))).toBe('taken');
  });
  it('an unheld id is claimed and a repeat claim by the same artist is fine', () => {
    const { b, claim } = setup();
    expect(claim(b, UC('new'))).toBe('ok');
    expect(claim(b, UC('new'))).toBe('ok');
  });
  it('the search pass cannot accept an id another artist holds', async () => {
    const r = { n: 2, name: 'Fat Dog' };
    const deps = {
      known: async () => buildKnown(['Bad Dog', 'Snakes', 'Vigilante'], []),
      search: async () => ({ items: [{ snippet: { channelId: UC('t'), channelTitle: 'Fat Dog - Topic', title: 'Bad Dog' } }, { snippet: { channelId: UC('t'), channelTitle: 'Fat Dog - Topic', title: 'Snakes' } }] }),
      shared: new Set(),
      claim: () => 'taken',
    };
    await findTopicChannel(r, deps, D);
    expect(r.ytTopic).toBeUndefined();
    expect(r.ytTopicSearch.result).toBe('taken');
  });
});

describe('review fix 4: removing a playlist id clears its marker', () => {
  it('applyRefresh removal deletes ytPlaylistPass of a playlist-sourced id only', () => {
    const a = { name: 'Fat Dog', ytTopic: { id: UC('a'), source: 'playlist', verified: '2026-12-01' }, ytPlaylistPass: { examined: '2026-12-01', result: 'accepted' } };
    const b = { name: 'Gone', ytTopic: { id: UC('b'), source: 'search', verified: '2026-12-01' }, ytPlaylistPass: { examined: '2026-12-01', result: 'no-topic' } };
    applyRefresh([a, b], { items: [{ id: UC('zz'), snippet: { title: 'Other' } }] }, D);
    expect(a.ytTopic).toBeUndefined();
    expect(a.ytPlaylistPass).toBeUndefined();
    expect(b.ytPlaylistPass).toBeDefined();
  });
});

describe('review fix 5: negatives from a partial view', () => {
  it('marks partial and retries after 7 days when playlists were left unscanned or the first page was full', async () => {
    const r = rec();
    await findTopicFromPlaylists(r, { api: mkApi2(Array.from({ length: 9 }, (_, i) => pl(`p${i}`, 'Album')), {}), ...nodeps }, D);
    expect(r.ytPlaylistPass).toEqual({ examined: D, result: 'no-topic', partial: true });
    const r2 = rec();
    await findTopicFromPlaylists(r2, { api: mkApi2(Array.from({ length: 50 }, (_, i) => pl(`p${i}`, 'Album')).slice(0, 50), {}), ...nodeps }, D);
    expect(r2.ytPlaylistPass.partial).toBe(true);
    const r3 = rec();
    await findTopicFromPlaylists(r3, { api: mkApi2([pl('p1', 'Album')], {}), ...nodeps }, D);
    expect(r3.ytPlaylistPass).toEqual({ examined: D, result: 'no-topic' });
    expect(needsYoutubePlaylistPass(r, {}, '2027-01-16')).toBe(false);
    expect(needsYoutubePlaylistPass(r, {}, '2027-01-17')).toBe(true);
    expect(needsYoutubePlaylistPass(r3, {}, '2027-01-17')).toBe(false);
  });
  it('a missing playlist is skipped, not evidence of absence', async () => {
    const r = rec();
    await findTopicFromPlaylists(r, { api: mkApi2([pl('p1', 'Album'), pl('p2', 'Album')], (id) => (id === 'p1' ? { error: { code: 404 } } : { items: [tp('a')] })), ...nodeps }, D);
    expect(r.ytPlaylistPass).toEqual({ examined: D, result: 'one-video', partial: true });
  });
  it('an accepted or ambiguous result is never partial', async () => {
    const r = rec();
    await findTopicFromPlaylists(r, { api: mkApi2(Array.from({ length: 9 }, (_, i) => pl(`p${i}`, 'Album')), { p0: [tp('a'), tp('b')] }), ...nodeps }, D);
    expect(r.ytPlaylistPass).toEqual({ examined: D, result: 'accepted' });
  });
});
