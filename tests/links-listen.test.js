import { describe, it, expect } from 'vitest';
import { listenLinks, searchUrl, lastfmUrl, youtubeMusicUrl, PLATFORM_LABELS, LISTEN_PLATFORMS, isAllowedUrlForAnyPlatform, cleanPlatformUrl, PLATFORMS } from '../src/core/links.js';
import { realLineup } from './helpers/real-data.js';

const HOSTILE = ['"><script>alert(1)</script>', 'javascript:alert(1)', 'Sigur Rós', '東京事変', 'Mabe Fratti & Bill Orcutt', 'C#', 'AC/DC', "Guns N' Roses", '100% (live)', 'a b+c?d=e', '../../etc', 'x\u0000y', 'é'.repeat(300)];

describe('listenLinks', () => {
  it('returns the five platforms in the fixed order', () => {
    expect(listenLinks({ name: 'X' }).map((l) => l.platform)).toEqual(['spotify', 'appleMusic', 'youtubeMusic', 'tidal', 'bandcamp']);
    expect(LISTEN_PLATFORMS).toEqual(['spotify', 'appleMusic', 'youtubeMusic', 'tidal', 'bandcamp']);
    expect(listenLinks({ name: 'X' }).map((l) => l.label)).toEqual(['Spotify', 'Apple Music', 'YouTube Music', 'Tidal', 'Bandcamp']);
    expect(PLATFORM_LABELS.youtubeMusic).toBe('YouTube Music');
  });
  it('generates the specified search URLs, flagged as search', () => {
    const out = listenLinks({ name: 'Big Thief' });
    expect(out.map((l) => l.url)).toEqual([
      'https://open.spotify.com/search/Big%20Thief',
      'https://music.apple.com/us/search?term=Big%20Thief',
      'https://music.youtube.com/search?q=Big%20Thief',
      'https://tidal.com/search?q=Big%20Thief',
      'https://bandcamp.com/search?q=Big%20Thief&item_type=b',
    ]);
    expect(out.every((l) => l.kind === 'search')).toBe(true);
  });
  it('prefers a verified link that is on the allow-list', () => {
    const out = listenLinks({
      name: 'Bully',
      links: { spotify: 'https://open.spotify.com/artist/abc', appleMusic: 'https://evil.example/artist/1', tidal: 'javascript:alert(1)', bandcamp: 'https://bully.bandcamp.com/' },
    });
    expect(out[0]).toMatchObject({ kind: 'verified', url: 'https://open.spotify.com/artist/abc' });
    expect(out[1]).toMatchObject({ kind: 'search' });
    expect(out[2]).toMatchObject({ kind: 'search' });
    expect(out[3]).toMatchObject({ kind: 'search' });
    expect(out[4]).toMatchObject({ kind: 'verified', url: 'https://bully.bandcamp.com/' });
  });
  it('encodes hostile names; every URL is https and on the allow-list', () => {
    for (const name of HOSTILE) {
      for (const l of listenLinks({ name })) {
        expect(l.url.startsWith('https://'), name).toBe(true);
        expect(isAllowedUrlForAnyPlatform(l.url), `${name} ${l.url}`).toBe(true);
        expect(l.url).not.toMatch(/[<>"\s\\]/);
      }
      expect(searchUrl('spotify', name)).toBe(`https://open.spotify.com/search/${encodeURIComponent(name)}`);
    }
    expect(searchUrl('spotify', '"><script>')).not.toContain('<');
  });
  it('does not let a name change the host or path', () => {
    const l = listenLinks({ name: 'evil.example/#@x' });
    for (const { url } of l) expect(['open.spotify.com', 'music.apple.com', 'music.youtube.com', 'tidal.com', 'bandcamp.com']).toContain(new URL(url).hostname);
  });
  it('gives no search link without a usable name, and tolerates junk', () => {
    expect(listenLinks({ name: '' })).toEqual([]);
    expect(listenLinks({})).toEqual([]);
    expect(listenLinks(null)).toEqual([]);
    expect(searchUrl('myspace', 'X')).toBeNull();
    expect(listenLinks({ name: 'X', links: 'nope' })).toHaveLength(5);
  });
  it('works for every real lineup artist', () => {
    for (const a of realLineup.artists) {
      const l = listenLinks(a);
      expect(l).toHaveLength(5);
      for (const { url } of l) expect(isAllowedUrlForAnyPlatform(url)).toBe(true);
    }
  });
});

describe('lastfmUrl', () => {
  it('returns the artist page when it passes the allow-list', () => {
    expect(lastfmUrl({ links: { lastfm: 'https://www.last.fm/music/Big+Thief' } })).toBe('https://www.last.fm/music/Big+Thief');
    expect(lastfmUrl({ links: { lastfm: 'https://evil.example/music/x' } })).toBeNull();
    expect(lastfmUrl({ links: {} })).toBeNull();
    expect(lastfmUrl(undefined)).toBeNull();
  });
});

describe('bandcamp.com root host', () => {
  it('is accepted only for /search', () => {
    expect(cleanPlatformUrl('bandcamp', 'https://bandcamp.com/search?q=x')).not.toBeNull();
    expect(cleanPlatformUrl('bandcamp', 'https://bandcamp.com/')).toBeNull();
    expect(cleanPlatformUrl('bandcamp', 'https://bandcamp.com/login')).toBeNull();
  });
});

const CH = 'UCIZKIbC5Z0GljliPaSroeuQ';
const ytm = (links, name = 'Band & Co') => listenLinks({ name, links }).find((l) => l.platform === 'youtubeMusic');

describe('YouTube Music listen link', () => {
  it('derives the music.youtube.com channel link from a channel URL, verified', () => {
    expect(ytm({ youtube: `https://www.youtube.com/channel/${CH}` })).toMatchObject({ kind: 'verified', label: 'YouTube Music', url: `https://music.youtube.com/channel/${CH}` });
    expect(ytm({ youtube: `https://youtube.com/channel/${CH}` }).url).toBe(`https://music.youtube.com/channel/${CH}`);
  });
  it('drops a trailing segment, query and fragment', () => {
    for (const tail of ['/about', '/', '/videos?view=0', '?sub_confirmation=1', '#x', '/about?a=b#c']) {
      expect(youtubeMusicUrl(`https://www.youtube.com/channel/${CH}${tail}`), tail).toBe(`https://music.youtube.com/channel/${CH}`);
    }
  });
  it('falls back to a search link for handles, user, c, missing, garbage, other hosts and http', () => {
    const search = 'https://music.youtube.com/search?q=Band%20%26%20Co';
    for (const youtube of ['https://www.youtube.com/@band', 'https://www.youtube.com/user/band', 'https://www.youtube.com/c/band', undefined, '', 'garbage', 42, null,
      `https://evil.example/channel/${CH}`, `https://music.youtube.com/channel/${CH}`, `http://www.youtube.com/channel/${CH}`, `https://www.youtube.com/channelx/${CH}`]) {
      expect(ytm({ youtube }), String(youtube)).toMatchObject({ kind: 'search', url: search });
    }
    expect(ytm(undefined)).toMatchObject({ kind: 'search' });
  });
  it('falls back to search for a malformed channel id', () => {
    for (const id of ['UCshort', 'UCIZKIbC5Z0GljliPaSroeu', 'UCIZKIbC5Z0GljliPaSroeuQQ', 'XCIZKIbC5Z0GljliPaSroeuQ', 'ucIZKIbC5Z0GljliPaSroeuQ', 'UCIZKIbC5Z0GljliPaSroe!Q']) {
      expect(ytm({ youtube: `https://www.youtube.com/channel/${id}` }).kind, id).toBe('search');
    }
  });
  it('ignores a youtubeMusic field in the data; only links.youtube is used', () => {
    expect(ytm({ youtubeMusic: `https://music.youtube.com/channel/${CH}` }).kind).toBe('search');
  });
  it('uses the artist id when there is one, over the youtube link, and counts it verified', () => {
    const OTHER = 'UCuhscHezuMk-tz3UWuLbtSQ';
    const link = (a) => listenLinks({ name: 'Band', ...a }).find((l) => l.platform === 'youtubeMusic');
    expect(link({ ids: { youtubeMusic: CH } })).toMatchObject({ kind: 'verified', url: `https://music.youtube.com/channel/${CH}` });
    expect(link({ ids: { youtubeMusic: CH }, links: { youtube: `https://www.youtube.com/channel/${OTHER}` } }).url).toBe(`https://music.youtube.com/channel/${CH}`);
    expect(link({ ids: { youtubeMusic: 'UCshort' }, links: { youtube: `https://www.youtube.com/channel/${OTHER}` } }).url).toBe(`https://music.youtube.com/channel/${OTHER}`);
    expect(link({ ids: { youtubeMusic: 'UCshort' } }).kind).toBe('search');
  });
  it('allow-list accepts only https music.youtube.com channel and search paths', () => {
    expect(cleanPlatformUrl('youtubeMusic', `https://music.youtube.com/channel/${CH}`)).toBe(`https://music.youtube.com/channel/${CH}`);
    expect(cleanPlatformUrl('youtubeMusic', 'https://music.youtube.com/search?q=x')).toBe('https://music.youtube.com/search?q=x');
    for (const bad of ['https://music.youtube.com/', 'https://music.youtube.com/watch?v=abc', 'https://music.youtube.com/playlist?list=x', 'https://music.youtube.com/channel/UCshort',
      `https://music.youtube.com/channel/${CH}/about`, 'https://www.youtube.com/search?q=x', `https://www.youtube.com/channel/${CH}`, 'http://music.youtube.com/search?q=x',
      'https://music.youtube.com:444/search?q=x', 'https://u@music.youtube.com/search?q=x', 'https://evil.example/search?q=x']) {
      expect(cleanPlatformUrl('youtubeMusic', bad), bad).toBeNull();
    }
  });
  it('does not widen the other platforms: youtube.com rules and the stored platform list are unchanged', () => {
    expect(cleanPlatformUrl('youtube', 'https://music.youtube.com/channel/' + CH)).toBeNull();
    expect(cleanPlatformUrl('spotify', 'https://music.youtube.com/search?q=x')).toBeNull();
    expect(PLATFORMS).not.toContain('youtubeMusic');
  });
  it('encodes spaces, & and non-ASCII in the search link', () => {
    expect(searchUrl('youtubeMusic', 'Sigur Rós & Co')).toBe(`https://music.youtube.com/search?q=${encodeURIComponent('Sigur Rós & Co')}`);
    expect(searchUrl('youtubeMusic', 'Sigur Rós & Co')).toBe('https://music.youtube.com/search?q=Sigur%20R%C3%B3s%20%26%20Co');
    expect(searchUrl('youtubeMusic', '  ')).toBeNull();
  });
  it('real lineup: every channel-id youtube link yields a verified link, everything else a search link', () => {
    let verified = 0;
    for (const a of realLineup.artists) {
      const l = ytm(a.links, a.name) ?? listenLinks(a).find((x) => x.platform === 'youtubeMusic');
      const isChannel = /^https:\/\/(www\.)?youtube\.com\/channel\/UC[A-Za-z0-9_-]{22}(\/|$|\?|#)/.test(a.links?.youtube ?? '');
      expect(l.kind).toBe(isChannel ? 'verified' : 'search');
      if (isChannel) verified++;
    }
    expect(verified).toBeGreaterThan(0);
  });
});
