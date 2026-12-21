import { describe, it, expect } from 'vitest';
import { cleanPlatformUrl, isAllowedUrlForAnyPlatform, spotifyArtistUrl, appleLibraryPlaylistUrl } from '../src/core/links.js';

describe('cleanPlatformUrl', () => {
  it('accepts https on the platform host and strips the fragment', () => {
    expect(cleanPlatformUrl('spotify', 'https://open.spotify.com/artist/abc#x')).toBe('https://open.spotify.com/artist/abc');
    expect(cleanPlatformUrl('bandcamp', 'https://some-band1.bandcamp.com/')).toBe('https://some-band1.bandcamp.com/');
  });
  it('rejects other schemes, hosts, credentials, ports, look-alikes and bare roots', () => {
    for (const [p, u] of [
      ['spotify', 'http://open.spotify.com/artist/abc'],
      ['spotify', 'https://open.spotify.com.evil.example/artist/abc'],
      ['spotify', 'https://evil.example/open.spotify.com'],
      ['spotify', 'https://open.spotify.com/'],
      ['spotify', 'https://a:b@open.spotify.com/artist/x'],
      ['spotify', 'https://open.spotify.com:8443/artist/x'],
      ['bandcamp', 'https://bandcamp.com/'],
      ['bandcamp', 'https://x.bandcamp.com.evil.example/'],
      ['bandcamp', 'https://-x.bandcamp.com/'],
      ['tidal', 'https://tidal.com.evil.example/artist/1'],
      ['youtube', 'https://music.youtube.com/channel/x'],
      ['spotify', 'javascript:alert(1)'],
      ['spotify', 'not a url'],
      ['myspace', 'https://myspace.com/x'],
    ]) expect(cleanPlatformUrl(p, u), `${p} ${u}`).toBeNull();
    expect(cleanPlatformUrl('spotify', 42)).toBeNull();
    expect(cleanPlatformUrl('spotify', null)).toBeNull();
  });
  it('isAllowedUrlForAnyPlatform', () => {
    expect(isAllowedUrlForAnyPlatform('https://www.last.fm/music/X')).toBe(true);
    expect(isAllowedUrlForAnyPlatform('https://example.com/')).toBe(false);
  });
  it('spotifyArtistUrl builds an artist page only from a well-formed Spotify id', () => {
    expect(spotifyArtistUrl('4Z8W4fKeB5YxbusRsdQVPb')).toBe('https://open.spotify.com/artist/4Z8W4fKeB5YxbusRsdQVPb');
    expect(spotifyArtistUrl('short')).toBeNull();
    expect(spotifyArtistUrl('4Z8W4fKeB5YxbusRsdQV/b')).toBeNull();
    expect(spotifyArtistUrl(undefined)).toBeNull();
    expect(spotifyArtistUrl(42)).toBeNull();
  });
});

describe('appleLibraryPlaylistUrl', () => {
  it('builds the owner-only library address from a valid id', () => {
    expect(appleLibraryPlaylistUrl('p.7PkeL3zh8ADZ2')).toBe('https://music.apple.com/library/playlist/p.7PkeL3zh8ADZ2');
  });
  it('gives none for a malformed id', () => {
    for (const id of ['', 'p/../x', 'p.a b', 'p.a?x=1', 'p.a#b', null, undefined, 5, 'x'.repeat(65)]) expect(appleLibraryPlaylistUrl(id)).toBeNull();
  });
});
