import { describe, it, expect, vi } from 'vitest';
import {
  createTally, createYouTubeApi, fetchLikedMusic, fetchMyPlaylists, importYouTube, topicArtist,
  EXPIRED_MESSAGE, PAGE_SIZE, QUOTA_MESSAGE, SOURCE_ID, youtubeSource,
} from '../src/sources/youtube.js';
import { likedSongsWeight } from '../src/core/pool.js';

const noSleep = async () => {};
const json = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const quota = (reason = 'quotaExceeded') => json({ error: { code: 403, errors: [{ reason, domain: 'youtube.quota' }] } }, 403);

/** A playlist item on a channel; `video` defaults to a fresh id. */
let vid = 0;
const item = (channel, video = `v${++vid}`) => ({ snippet: { videoOwnerChannelTitle: channel, resourceId: { kind: 'youtube#video', videoId: video } } });
const video = (channel, id = `v${++vid}`) => ({ id, snippet: { channelTitle: channel } });

/** Pages of items: the first n-1 carry a nextPageToken. */
const pages = (items, total = items.length) => {
  const out = [];
  for (let i = 0; i < Math.max(items.length, 1); i += PAGE_SIZE) {
    const last = i + PAGE_SIZE >= items.length;
    out.push({ items: items.slice(i, i + PAGE_SIZE), pageInfo: { totalResults: total }, ...(last ? {} : { nextPageToken: `t${i + PAGE_SIZE}` }) });
  }
  return out;
};

/**
 * A fake fetch routing by list: 'LM', 'likes' (videos myRating=like), 'mine' (playlists), or a playlist id. Each route
 * is an array of page bodies (served by pageToken) or a function returning a response.
 */
function fakeYouTube(routes) {
  const calls = [];
  const fetch = vi.fn(async (url, init) => {
    const u = new URL(url);
    calls.push(u);
    expect(init.headers.Authorization).toBe('Bearer tok');
    let key;
    if (u.pathname.endsWith('/videos')) key = 'likes';
    else if (u.pathname.endsWith('/playlists')) key = 'mine';
    else key = u.searchParams.get('playlistId');
    const route = routes[key];
    if (typeof route === 'function') return route(u);
    if (!route) return json({ error: { code: 404, errors: [{ reason: 'playlistNotFound' }] } }, 404);
    const token = u.searchParams.get('pageToken');
    const index = token ? Number(token.slice(1)) / PAGE_SIZE : 0;
    return json(route[index]);
  });
  return { fetch, calls, api: createYouTubeApi({ token: 'tok', fetch, sleep: noSleep }) };
}

describe('topicArtist', () => {
  it('strips " - Topic" and refuses anything else', () => {
    expect(topicArtist('Modest Mouse - Topic')).toBe('Modest Mouse');
    expect(topicArtist('  Built to Spill - Topic')).toBe('Built to Spill');
    for (const t of ['Modest Mouse', 'Music Library Uploads', 'Topic', ' - Topic', 'Band - topic', 'Band -Topic', null, undefined, 5]) expect(topicArtist(t)).toBeNull();
  });
});

describe('createTally', () => {
  it('counts songs per artist by normalised name, once per video, and weights like Liked Songs', () => {
    const t = createTally();
    t.add('Alpha - Topic', 'a1');
    t.add('ALPHA - Topic', 'a2');
    t.add('Alpha - Topic', 'a1'); // the same song again (liked and in a playlist)
    t.add('Beta - Topic', 'b1');
    t.add('Some Vlogger', 'x');
    t.add(undefined, 'y');
    expect(t.skipped).toBe(2);
    t.add('Some Vlogger', 'x'); // the same skipped video again (liked and in a playlist) counts once
    expect(t.skipped).toBe(2);
    expect(t.items()).toEqual([
      { name: 'Alpha', weight: likedSongsWeight(2) },
      { name: 'Beta', weight: likedSongsWeight(1) },
    ]);
  });
});

describe('createTally: channel ids', () => {
  it('gives each item the Topic channel id, and a name on two channels gives one item per channel', () => {
    const t = createTally();
    t.add('Alpha - Topic', 'a1', 'UCaaaaaaaaaaaaaaaaaaaaaa');
    t.add('Alpha - Topic', 'a2', 'UCaaaaaaaaaaaaaaaaaaaaaa');
    t.add('ALPHA - Topic', 'a3', 'UCbbbbbbbbbbbbbbbbbbbbbb'); // another artist with the same name
    t.add('Beta - Topic', 'b1'); // no channel id
    expect(t.items()).toEqual([
      { name: 'Alpha', ids: { youtubeMusic: 'UCaaaaaaaaaaaaaaaaaaaaaa' }, weight: likedSongsWeight(2) },
      { name: 'Alpha', ids: { youtubeMusic: 'UCbbbbbbbbbbbbbbbbbbbbbb' }, weight: likedSongsWeight(1) },
      { name: 'Beta', weight: likedSongsWeight(1) },
    ]);
  });
  it('merge keeps channels apart and deduplicates songs per channel', () => {
    const a = createTally();
    a.add('Alpha - Topic', 's1', 'UCaaaaaaaaaaaaaaaaaaaaaa');
    const b = createTally();
    b.add('Alpha - Topic', 's1', 'UCaaaaaaaaaaaaaaaaaaaaaa');
    b.add('Alpha - Topic', 's2', 'UCbbbbbbbbbbbbbbbbbbbbbb');
    a.merge(b);
    expect(a.items().map((i) => [i.ids.youtubeMusic, i.weight])).toEqual([['UCaaaaaaaaaaaaaaaaaaaaaa', likedSongsWeight(1)], ['UCbbbbbbbbbbbbbbbbbbbbbb', likedSongsWeight(1)]]);
  });
  it('the import reads videoOwnerChannelId from playlist items and channelId from liked videos', async () => {
    const owned = (title, ch) => ({ snippet: { videoOwnerChannelTitle: title, videoOwnerChannelId: ch, resourceId: { videoId: `v${++vid}` } } });
    const { api } = fakeYouTube({ LM: pages([owned('Alpha - Topic', 'UCaaaaaaaaaaaaaaaaaaaaaa')]) });
    expect((await importYouTube(api, { sleep: noSleep })).items).toEqual([{ name: 'Alpha', ids: { youtubeMusic: 'UCaaaaaaaaaaaaaaaaaaaaaa' }, weight: likedSongsWeight(1) }]);
    const likes = fakeYouTube({ LM: () => json({ error: { code: 404, errors: [{ reason: 'playlistNotFound' }] } }, 404), likes: pages([{ id: 'x1', snippet: { channelTitle: 'Beta - Topic', channelId: 'UCbbbbbbbbbbbbbbbbbbbbbb' } }]) });
    expect((await importYouTube(likes.api, { sleep: noSleep })).items).toEqual([{ name: 'Beta', ids: { youtubeMusic: 'UCbbbbbbbbbbbbbbbbbbbbbb' }, weight: likedSongsWeight(1) }]);
  });
});

describe('createTally: generic Topic channels and merging', () => {
  it('skips generic Topic channels after normalising, counting them as skipped', () => {
    const t = createTally();
    for (const title of ['Various Artists - Topic', 'VARIOUS ARTISTS - Topic', 'Various - Topic', 'Release - Topic', 'VA - Topic']) t.add(title, null);
    t.add('Various Artists Tribute - Topic', 'v');
    expect(t.skipped).toBe(5);
    expect(t.items().map((a) => a.name)).toEqual(['Various Artists Tribute']);
  });
  it('merge adds another tally, deduplicating songs and skipped videos by id', () => {
    const a = createTally();
    a.add('Alpha - Topic', 's1');
    a.add('Cat Video', 'c1');
    const b = createTally();
    b.add('Alpha - Topic', 's1');
    b.add('Alpha - Topic', 's2');
    b.add('Beta - Topic', null);
    b.add('Cat Video', 'c1');
    a.merge(b);
    expect(a.skipped).toBe(1);
    expect(a.items()).toEqual([{ name: 'Alpha', weight: likedSongsWeight(2) }, { name: 'Beta', weight: likedSongsWeight(1) }]);
  });
});

describe('createYouTubeApi', () => {
  it('sends the token only to the YouTube Data API', async () => {
    const fetch = vi.fn(async () => json({}));
    const api = createYouTubeApi({ token: 'tok', fetch, sleep: noSleep });
    await api.get('playlists?mine=true');
    expect(fetch.mock.calls[0][0]).toBe('https://www.googleapis.com/youtube/v3/playlists?mine=true');
    await expect(api.get('https://evil.example/steal')).rejects.toThrow(/unexpected host/);
    await expect(api.get('//evil.example/x')).rejects.toThrow(/unexpected host/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('401 is an expired login', async () => {
    const api = createYouTubeApi({ token: 'tok', fetch: async () => json({}, 401), sleep: noSleep });
    await expect(api.get('x')).rejects.toMatchObject({ kind: 'auth', status: 401, message: EXPIRED_MESSAGE });
  });
  it('a quota 403 is the daily limit, for each quota reason, and is not retried', async () => {
    for (const reason of ['quotaExceeded', 'dailyLimitExceeded', 'rateLimitExceeded']) {
      const fetch = vi.fn(async () => quota(reason));
      await expect(createYouTubeApi({ token: 'tok', fetch, sleep: noSleep }).get('x')).rejects.toMatchObject({ kind: 'quota', message: QUOTA_MESSAGE });
      expect(fetch).toHaveBeenCalledTimes(1);
    }
    expect(QUOTA_MESSAGE).toBe('YouTube’s daily limit for Fortcast has been reached. Try again tomorrow.');
  });
  it('another 403 is forbidden and a 404 is notFound, neither retried', async () => {
    const f403 = vi.fn(async () => json({ error: { errors: [{ reason: 'playlistItemsNotAccessible' }] } }, 403));
    await expect(createYouTubeApi({ token: 'tok', fetch: f403, sleep: noSleep }).get('x')).rejects.toMatchObject({ kind: 'forbidden', status: 403 });
    expect(f403).toHaveBeenCalledTimes(1);
    const f404 = vi.fn(async () => json({}, 404));
    await expect(createYouTubeApi({ token: 'tok', fetch: f404, sleep: noSleep }).get('x')).rejects.toMatchObject({ kind: 'notFound' });
    expect(f404).toHaveBeenCalledTimes(1);
  });
  it('retries a 5xx or a network error once, then gives up', async () => {
    const sleep = vi.fn(noSleep);
    const flaky = vi.fn().mockResolvedValueOnce(json({}, 503)).mockResolvedValueOnce(json({ ok: 1 }));
    await expect(createYouTubeApi({ token: 'tok', fetch: flaky, sleep }).get('x')).resolves.toEqual({ ok: 1 });
    expect(flaky).toHaveBeenCalledTimes(2);
    const down = vi.fn(async () => json({}, 500));
    await expect(createYouTubeApi({ token: 'tok', fetch: down, sleep }).get('x')).rejects.toMatchObject({ kind: 'http', status: 500 });
    expect(down).toHaveBeenCalledTimes(2);
    const offline = vi.fn(async () => { throw new TypeError('Failed to fetch'); });
    await expect(createYouTubeApi({ token: 'tok', fetch: offline, sleep }).get('x')).rejects.toMatchObject({ kind: 'network' });
    expect(offline).toHaveBeenCalledTimes(2);
  });
});

describe('fetchLikedMusic', () => {
  it('pages through LM by nextPageToken, reporting progress, using only Topic items', async () => {
    const items = [...Array.from({ length: 70 }, () => item('Alpha - Topic')), ...Array.from({ length: 50 }, () => item('A Vlogger')), item('Beta - Topic')];
    const yt = fakeYouTube({ LM: pages(items) });
    const tally = createTally();
    const progress = [];
    const r = await fetchLikedMusic(yt.api, tally, { sleep: noSleep, onProgress: (p) => progress.push(p) });
    expect(r).toEqual({ read: 121, total: 121, via: 'LM', capped: false });
    expect(yt.calls).toHaveLength(3);
    expect(yt.calls[0].searchParams.get('part')).toBe('snippet');
    expect(yt.calls[0].searchParams.get('maxResults')).toBe('50');
    expect(yt.calls[1].searchParams.get('pageToken')).toBe('t50');
    expect(progress).toEqual([
      { phase: 'liked', done: 50, total: 121 },
      { phase: 'liked', done: 100, total: 121 },
      { phase: 'liked', done: 121, total: 121 },
    ]);
    expect(tally.skipped).toBe(50);
    expect(tally.items().map((a) => a.name)).toEqual(['Alpha', 'Beta']);
  });
  it('falls back to liked videos when the first LM request gets a 4xx', async () => {
    for (const status of [400, 403, 404]) {
      const yt = fakeYouTube({ LM: () => json({ error: { errors: [{ reason: 'playlistNotFound' }] } }, status), likes: pages([video('Gamma - Topic'), video('Not Music')]) });
      const tally = createTally();
      const r = await fetchLikedMusic(yt.api, tally, { sleep: noSleep });
      expect(r).toEqual({ read: 2, total: 2, via: 'likes', capped: false });
      expect(yt.calls[1].pathname).toBe('/youtube/v3/videos');
      expect(yt.calls[1].searchParams.get('myRating')).toBe('like');
      expect(tally.items().map((a) => a.name)).toEqual(['Gamma']);
    }
  });
  it('falls back to liked videos when LM answers with an empty first page', () => fetchEmptyLm());
  it('does not fall back on an expired login, the daily limit, a 5xx or a failure after the first page', async () => {
    const cases = [
      [() => json({}, 401), 'auth'],
      [() => quota(), 'quota'],
      [() => json({}, 500), 'http'],
    ];
    for (const [route, kind] of cases) {
      const yt = fakeYouTube({ LM: route, likes: pages([video('Gamma - Topic')]) });
      await expect(fetchLikedMusic(yt.api, createTally(), { sleep: noSleep })).rejects.toMatchObject({ kind });
      expect(yt.calls.some((u) => u.pathname.endsWith('/videos'))).toBe(false);
    }
    const lm = pages(Array.from({ length: 60 }, () => item('A - Topic')));
    const yt = fakeYouTube({ LM: (u) => (u.searchParams.get('pageToken') ? json({}, 403) : json(lm[0])), likes: pages([video('Gamma - Topic')]) });
    await expect(fetchLikedMusic(yt.api, createTally(), { sleep: noSleep })).rejects.toMatchObject({ kind: 'forbidden' });
  });
});

async function fetchEmptyLm() {
  const yt = fakeYouTube({ LM: [{ items: [], pageInfo: { totalResults: 0 } }], likes: pages([video('Gamma - Topic')]) });
  const tally = createTally();
  const r = await fetchLikedMusic(yt.api, tally, { sleep: noSleep });
  expect(r).toEqual({ read: 1, total: 1, via: 'likes', capped: false });
  expect(yt.calls.map((u) => u.pathname.split('/').pop())).toEqual(['playlistItems', 'videos']);
  expect(tally.items().map((a) => a.name)).toEqual(['Gamma']);
}

describe('fetchMyPlaylists', () => {
  it('lists the visitor’s own playlists with title and count, largest first, across pages', async () => {
    const list = Array.from({ length: 52 }, (_, i) => ({ id: `PL${i}`, snippet: { title: `List ${i}` }, contentDetails: { itemCount: i } }));
    list.push({ id: 'LM', snippet: { title: 'Liked Music' }, contentDetails: { itemCount: 5000 } }, { snippet: { title: 'no id' } }, { id: 'PLx', snippet: {}, contentDetails: {} });
    const yt = fakeYouTube({ mine: pages(list) });
    const out = await fetchMyPlaylists(yt.api, { sleep: noSleep });
    expect(yt.calls[0].searchParams.get('mine')).toBe('true');
    expect(yt.calls[0].searchParams.get('part')).toBe('snippet,contentDetails');
    expect(out).toHaveLength(53);
    expect(out[0]).toEqual({ id: 'PL51', title: 'List 51', itemCount: 51 });
    expect(out.find((p) => p.id === 'PLx')).toEqual({ id: 'PLx', title: 'Untitled playlist', itemCount: 0 });
    expect(out.some((p) => p.id === 'LM')).toBe(false);
  });
});

describe('importYouTube', () => {
  it('reads Liked Music and the chosen playlists into one weighted list', async () => {
    const shared = item('Alpha - Topic', 'same');
    const yt = fakeYouTube({
      LM: pages([shared, item('Alpha - Topic'), item('Cat Video')]),
      PLa: pages([item('Alpha - Topic', 'same'), item('Beta - Topic'), item('Beta - Topic')]),
    });
    const r = await importYouTube(yt.api, { playlists: [{ id: 'PLa', title: 'Road trip', itemCount: 3 }], sleep: noSleep });
    expect(r.items).toEqual([
      { name: 'Alpha', weight: likedSongsWeight(2) },
      { name: 'Beta', weight: likedSongsWeight(2) },
    ]);
    expect(r).toMatchObject({ liked: 3, songs: 6, skipped: 1, playlistsRead: ['Road trip'], failed: [], cutShort: [], likedCapped: false, via: 'LM', likedTotal: 3 });
  });
  it('reports progress per playlist', async () => {
    const yt = fakeYouTube({ LM: pages([item('A - Topic')]), PLa: pages([item('B - Topic')]), PLb: pages([]) });
    const progress = [];
    await importYouTube(yt.api, { playlists: [{ id: 'PLa', title: 'One', itemCount: 1 }, { id: 'PLb', title: 'Two', itemCount: 0 }], sleep: noSleep, onProgress: (p) => progress.push(p) });
    expect(progress).toEqual([
      { phase: 'liked', done: 1, total: 1 },
      { phase: 'playlist', title: 'One', index: 0, count: 2, done: 0, total: 1 },
      { phase: 'playlist', title: 'One', index: 0, count: 2, done: 1, total: 1 },
      { phase: 'playlist', title: 'Two', index: 1, count: 2, done: 0, total: 0 },
      { phase: 'playlist', title: 'Two', index: 1, count: 2, done: 0, total: 0 },
    ]);
  });
  it('stops at the playlist cap (Liked Music not counted) and says which playlists were cut short', async () => {
    const big = Array.from({ length: 130 }, () => item('A - Topic'));
    const yt = fakeYouTube({ LM: pages(Array.from({ length: 80 }, () => item('L - Topic'))), PLa: pages(big), PLb: pages(big), PLc: pages(big) });
    const r = await importYouTube(yt.api, {
      playlists: [{ id: 'PLa', title: 'A' }, { id: 'PLb', title: 'B' }, { id: 'PLc', title: 'C' }],
      sleep: noSleep,
      cap: 200,
    });
    expect(r.songs).toBe(80 + 200);
    expect(r.playlistsRead).toEqual(['A', 'B']);
    expect(r.cutShort).toEqual(['B', 'C']);
    expect(yt.calls.filter((u) => u.searchParams.get('playlistId') === 'PLb')).toHaveLength(2); // 70 items: 2 pages
    expect(yt.calls.some((u) => u.searchParams.get('playlistId') === 'PLc')).toBe(false);
  });
  it('a playlist that ends exactly at the cap is not reported as cut short', async () => {
    const yt = fakeYouTube({ LM: pages([item('L - Topic')]), PLa: pages(Array.from({ length: 50 }, () => item('A - Topic'))) });
    const r = await importYouTube(yt.api, { playlists: [{ id: 'PLa', title: 'A' }], sleep: noSleep, cap: 50 });
    expect(r.cutShort).toEqual([]);
  });
  it('skips a playlist YouTube refuses (403) or cannot find (404), reports it and carries on', async () => {
    const yt = fakeYouTube({
      LM: pages([item('A - Topic')]),
      PLlocked: () => json({ error: { errors: [{ reason: 'playlistItemsNotAccessible' }] } }, 403),
      PLok: pages([item('B - Topic')]),
    });
    const r = await importYouTube(yt.api, { playlists: [{ id: 'PLlocked', title: 'Locked' }, { id: 'PLgone', title: 'Gone' }, { id: 'PLok', title: 'Fine' }], sleep: noSleep });
    expect(r.failed).toEqual(['Locked', 'Gone']);
    expect(r.playlistsRead).toEqual(['Fine']);
    expect(r.items.map((a) => a.name)).toEqual(['A', 'B']);
  });
  it('a playlist refused after its first page adds none of its songs', async () => {
    const first = pages(Array.from({ length: 60 }, () => item('Partial - Topic')));
    const yt = fakeYouTube({
      LM: pages([item('A - Topic')]),
      PLhalf: (u) => (u.searchParams.get('pageToken') ? json({}, 404) : json(first[0])),
    });
    const r = await importYouTube(yt.api, { playlists: [{ id: 'PLhalf', title: 'Half' }], sleep: noSleep });
    expect(r.failed).toEqual(['Half']);
    expect(r.songs).toBe(1);
    expect(r.items.map((a) => a.name)).toEqual(['A']);
  });
  it('stops the whole import on an expired login or the daily limit, even inside a playlist', async () => {
    const yt401 = fakeYouTube({ LM: pages([item('A - Topic')]), PLa: () => json({}, 401) });
    await expect(importYouTube(yt401.api, { playlists: [{ id: 'PLa', title: 'A' }], sleep: noSleep })).rejects.toMatchObject({ kind: 'auth' });
    const ytQuota = fakeYouTube({ LM: pages([item('A - Topic')]), PLa: () => quota('dailyLimitExceeded') });
    await expect(importYouTube(ytQuota.api, { playlists: [{ id: 'PLa', title: 'A' }], sleep: noSleep })).rejects.toMatchObject({ kind: 'quota' });
    const ytLiked = fakeYouTube({ LM: () => json({}, 401) });
    await expect(importYouTube(ytLiked.api, { sleep: noSleep })).rejects.toMatchObject({ kind: 'auth' });
  });
  it('pauses between pages', async () => {
    const sleep = vi.fn(noSleep);
    const yt = fakeYouTube({ LM: pages(Array.from({ length: 120 }, () => item('A - Topic'))) });
    await importYouTube(createYouTubeApi({ token: 'tok', fetch: yt.fetch, sleep }), { sleep });
    expect(sleep).toHaveBeenCalledTimes(2);
  });
});

describe('youtubeSource', () => {
  it('has the source shape and refuses to read without a token', async () => {
    expect(youtubeSource.id).toBe(SOURCE_ID);
    expect(SOURCE_ID).toBe('youtube');
    expect(youtubeSource.label).toBe('YouTube Music');
    vi.stubGlobal('window', { location: { origin: 'https://spotifort.com' } });
    expect(youtubeSource.isAvailable()).toBe(false);
    // Public: offered to every visitor on a registered origin, with no flag needed.
    vi.stubGlobal('window', { location: { origin: 'https://fortcast.app', search: '' } });
    expect(youtubeSource.isAvailable()).toBe(true);
    vi.stubGlobal('window', { location: { origin: 'https://example.pages.dev' } });
    expect(youtubeSource.isAvailable()).toBe(false);
    vi.unstubAllGlobals();
    expect(youtubeSource.isConnected()).toBe(false);
    await expect(youtubeSource.listPlaylists()).rejects.toMatchObject({ kind: 'auth' });
    await expect(youtubeSource.fetchArtists([])).rejects.toMatchObject({ kind: 'auth' });
  });
});
