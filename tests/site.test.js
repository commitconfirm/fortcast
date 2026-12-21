import { describe, it, expect } from 'vitest';
import { APPLE_TOKEN_MARGIN_MS, DEFAULT_SITE_ORIGIN, SITE_ORIGINS, appleMusicOfferedAt, isSiteOrigin, productionRedirectUri, youtubeOfferedAt, youtubePreviewRequested, spotifyPreviewRequested, spotifyAnswered, spotifyConnectionOpen } from '../src/core/site.js';

describe('appleMusicOfferedAt', () => {
  const now = Date.UTC(2026, 11, 13);
  const ok = { token: 'eyJ.x.y', expiresAt: now / 1000 + 30 * 86400, origins: SITE_ORIGINS, origin: 'https://fortcast.app', now };
  it('needs a token that has not expired, on an origin it was signed for', () => {
    expect(appleMusicOfferedAt(ok)).toBe(true);
    expect(appleMusicOfferedAt({ ...ok, origin: 'https://spotifort.com' })).toBe(false); // only redirects to fortcast.app
    expect(appleMusicOfferedAt({ ...ok, token: '' })).toBe(false);
    expect(appleMusicOfferedAt({ ...ok, expiresAt: 0 })).toBe(false);
    expect(appleMusicOfferedAt({ ...ok, expiresAt: now / 1000 - 1 })).toBe(false);
    expect(appleMusicOfferedAt({ ...ok, origin: 'https://x.pages.dev' })).toBe(false);
    expect(appleMusicOfferedAt({ ...ok, origin: 'http://127.0.0.1:9090' })).toBe(false);
    expect(appleMusicOfferedAt({ ...ok, origins: ['http://127.0.0.1:9090'], origin: 'http://127.0.0.1:9090' })).toBe(true);
    expect(appleMusicOfferedAt({ ...ok, origins: [] })).toBe(false);
  });
  it('treats a token within the margin of its expiry as expired', () => {
    const edge = now / 1000 + APPLE_TOKEN_MARGIN_MS / 1000;
    expect(appleMusicOfferedAt({ ...ok, expiresAt: edge })).toBe(false);
    expect(appleMusicOfferedAt({ ...ok, expiresAt: edge + 1 })).toBe(true);
  });
});

describe('productionRedirectUri', () => {
  it('uses the page origin on the site origin', () => {
    expect(productionRedirectUri('https://fortcast.app')).toBe('https://fortcast.app/callback');
  });
  it('falls back to fortcast.app on previews and lookalikes', () => {
    expect(productionRedirectUri('https://abc123.spotifort.pages.dev')).toBe('https://fortcast.app/callback');
    expect(productionRedirectUri('https://fortcast.app.evil.example')).toBe('https://fortcast.app/callback');
    expect(productionRedirectUri('http://fortcast.app')).toBe('https://fortcast.app/callback');
    expect(productionRedirectUri('https://spotifort.com')).toBe('https://fortcast.app/callback');
    expect(productionRedirectUri('')).toBe('https://fortcast.app/callback');
  });
});

describe('the site origins', () => {
  it('has fortcast.app as its only origin and default', () => {
    expect(SITE_ORIGINS).toEqual(['https://fortcast.app']);
    expect(DEFAULT_SITE_ORIGIN).toBe('https://fortcast.app');
  });
});

describe('isSiteOrigin', () => {
  it('is an exact match', () => {
    expect(isSiteOrigin('https://fortcast.app')).toBe(true);
    expect(isSiteOrigin('https://www.fortcast.app')).toBe(false);
    expect(isSiteOrigin('https://spotifort.com')).toBe(false);
  });
});

describe('youtubePreviewRequested', () => {
  it('is true only for ?youtube=1', () => {
    expect(youtubePreviewRequested('?youtube=1')).toBe(true);
    expect(youtubePreviewRequested('?a=b&youtube=1')).toBe(true);
    expect(youtubePreviewRequested('')).toBe(false);
    expect(youtubePreviewRequested('?youtube=0')).toBe(false);
    expect(youtubePreviewRequested(undefined)).toBe(false);
  });
});

describe('youtubeOfferedAt', () => {
  const registeredOrigins = ['https://fortcast.app', 'http://127.0.0.1:9090'];
  it('needs a client id and a registered origin', () => {
    expect(youtubeOfferedAt({ clientId: 'id', origin: 'https://fortcast.app', registeredOrigins })).toBe(true);
    expect(youtubeOfferedAt({ clientId: 'id', origin: 'http://127.0.0.1:9090', registeredOrigins })).toBe(true);
    expect(youtubeOfferedAt({ clientId: 'id', origin: 'https://spotifort.com', registeredOrigins })).toBe(false);
    expect(youtubeOfferedAt({ clientId: 'id', origin: 'https://x.pages.dev', registeredOrigins })).toBe(false);
    expect(youtubeOfferedAt({ clientId: '', origin: 'https://fortcast.app', registeredOrigins })).toBe(false);
  });
});

describe('Spotify connection while Spotify reviews the app', () => {
  it('spotifyPreviewRequested reads only ?spotify=1', () => {
    expect(spotifyPreviewRequested('?spotify=1')).toBe(true);
    expect(spotifyPreviewRequested('?a=b&spotify=1')).toBe(true);
    expect(spotifyPreviewRequested('')).toBe(false);
    expect(spotifyPreviewRequested('?spotify=0')).toBe(false);
    expect(spotifyPreviewRequested('?youtube=1')).toBe(false);
    expect(spotifyPreviewRequested(undefined)).toBe(false);
  });
  it('spotifyAnswered is true only for /callback with a code or an error in the query', () => {
    expect(spotifyAnswered('/callback', '?code=abc&state=x.library')).toBe(true);
    expect(spotifyAnswered('/callback/', '?code=abc&state=x.playlist')).toBe(true);
    expect(spotifyAnswered('/callback', '?error=access_denied&state=x.library')).toBe(true);
    expect(spotifyAnswered('/callback', '')).toBe(false);
    expect(spotifyAnswered('/callback', '#access_token=t')).toBe(false);
    expect(spotifyAnswered('/', '?code=abc')).toBe(false);
  });
  it('spotifyConnectionOpen: public, or the review flag, or Spotify\'s answer', () => {
    expect(spotifyConnectionOpen({ isPublic: true, requested: false, answered: false })).toBe(true);
    expect(spotifyConnectionOpen({ isPublic: false, requested: false, answered: false })).toBe(false);
    expect(spotifyConnectionOpen({ isPublic: false, requested: true, answered: false })).toBe(true);
    expect(spotifyConnectionOpen({ isPublic: false, requested: false, answered: true })).toBe(true);
  });
});
