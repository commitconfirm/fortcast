import { describe, it, expect } from 'vitest';
import { DEFAULT_SITE_ORIGIN, SITE_ORIGINS, isSiteOrigin, productionRedirectUri, youtubeOfferedAt } from '../src/core/site.js';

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
