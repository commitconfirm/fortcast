import { describe, it, expect, vi } from 'vitest';
import { appleArtistId, createClipLookup, lookupUrl, pickClip, SONG_LIMIT } from '../src/sources/itunes-clips.js';

const ID = '1772778195';
const PREVIEW = 'https://audio-ssl.itunes.apple.com/itunes-assets/AudioPreview211/v4/dc/6f/68/x/mzaf_1.plus.aac.p.m4a';

// Trimmed from a real lookup answer (id=…&entity=song): the artist record first, then songs.
const artistRecord = { wrapperType: 'artist', artistType: 'Artist', artistId: Number(ID), artistName: 'Alex Amen', artistLinkUrl: `https://music.apple.com/us/artist/alex-amen/${ID}?uo=4` };
const song = (over = {}) => ({
  wrapperType: 'track',
  kind: 'song',
  artistId: Number(ID),
  artistName: 'Alex Amen',
  trackName: 'Diamonds',
  previewUrl: PREVIEW,
  trackViewUrl: 'https://music.apple.com/us/album/diamonds/6794471816?i=6794471818&uo=4',
  ...over,
});
const answer = (...results) => ({ resultCount: results.length, results });
const json = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

describe('appleArtistId', () => {
  it('reads ids.appleMusic as stored in lineup.json', () => {
    expect(appleArtistId({ ids: { appleMusic: ID } })).toBe(ID);
  });
  it('gives null without a usable id', () => {
    expect(appleArtistId({ ids: {} })).toBeNull();
    expect(appleArtistId({})).toBeNull();
    expect(appleArtistId({ ids: { appleMusic: 'abc' } })).toBeNull();
    expect(appleArtistId({ ids: { appleMusic: '123&x=1' } })).toBeNull();
    expect(appleArtistId({ ids: { appleMusic: 123 } })).toBeNull();
  });
});

describe('lookupUrl', () => {
  it('asks the lookup endpoint for a few songs of the artist id', () => {
    expect(lookupUrl(ID)).toBe(`https://itunes.apple.com/lookup?id=${ID}&entity=song&limit=${SONG_LIMIT}`);
  });
});

describe('pickClip', () => {
  it('skips the artist record and picks the first song of that artist id', () => {
    expect(pickClip(answer(artistRecord, song()), ID)).toEqual({
      previewUrl: PREVIEW,
      trackName: 'Diamonds',
      trackUrl: 'https://music.apple.com/us/album/diamonds/6794471816?i=6794471818&uo=4',
    });
  });
  it('skips songs credited to another artist id', () => {
    const collab = song({ artistId: 1577984863, artistName: 'Sylvie & Alex Amen', trackName: 'Rina' });
    expect(pickClip(answer(artistRecord, collab, song({ trackName: 'California Blues' })), ID).trackName).toBe('California Blues');
  });
  it('skips songs without a preview, or with one on another host or not https', () => {
    const r = answer(
      artistRecord,
      song({ previewUrl: undefined, trackName: 'A' }),
      song({ previewUrl: 'https://evil.example/a.m4a', trackName: 'B' }),
      song({ previewUrl: PREVIEW.replace('https:', 'http:'), trackName: 'C' }),
      song({ trackName: 'D' })
    );
    expect(pickClip(r, ID).trackName).toBe('D');
  });
  it('gives null when nothing is playable, and for empty or odd answers', () => {
    expect(pickClip(answer(artistRecord, song({ previewUrl: undefined })), ID)).toBeNull();
    expect(pickClip(answer(), ID)).toBeNull();
    expect(pickClip(null, ID)).toBeNull();
    expect(pickClip({ results: 'x' }, ID)).toBeNull();
  });
  it('drops a song link that is not on music.apple.com', () => {
    expect(pickClip(answer(song({ trackViewUrl: 'https://itunes.example/x' })), ID).trackUrl).toBeNull();
  });
});

describe('createClipLookup', () => {
  it('returns the clip, with one request per artist (in-memory cache)', async () => {
    const fetch = vi.fn(async () => json(answer(artistRecord, song())));
    const lookup = createClipLookup({ fetch });
    const [a, b] = await Promise.all([lookup(ID), lookup(ID)]);
    expect(a).toEqual(b);
    expect(a.status).toBe('ok');
    expect((await lookup(ID)).clip.trackName).toBe('Diamonds');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe(lookupUrl(ID));
    expect(fetch.mock.calls[0][1]).toMatchObject({ credentials: 'omit' });
  });
  it('keeps "no clip" too', async () => {
    const fetch = vi.fn(async () => json(answer()));
    const lookup = createClipLookup({ fetch });
    expect(await lookup(ID)).toEqual({ status: 'none' });
    expect(await lookup(ID)).toEqual({ status: 'none' });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('an HTTP error is not kept, so the next press asks again', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(json({}, 500)).mockResolvedValueOnce(json(answer(song())));
    const lookup = createClipLookup({ fetch });
    expect(await lookup(ID)).toEqual({ status: 'error', limited: false });
    expect((await lookup(ID)).status).toBe('ok');
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('a 403 or 429 is marked limited and is not retried by itself', async () => {
    for (const status of [403, 429]) {
      const fetch = vi.fn(async () => json({}, status));
      expect(await createClipLookup({ fetch })(ID)).toEqual({ status: 'error', limited: true });
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });
  it('a network error or unreadable answer is an error', async () => {
    expect(await createClipLookup({ fetch: async () => { throw new TypeError('offline'); } })(ID)).toEqual({ status: 'error', limited: false });
    const bad = { ok: true, status: 200, json: async () => { throw new SyntaxError('x'); } };
    expect(await createClipLookup({ fetch: async () => bad })(ID)).toEqual({ status: 'error', limited: false });
  });
  it('caches per artist id', async () => {
    const fetch = vi.fn(async () => json(answer()));
    const lookup = createClipLookup({ fetch });
    await lookup('1');
    await lookup('2');
    await lookup('1');
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
