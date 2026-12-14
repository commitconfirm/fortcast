import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spotifyLogo, listenLink } from '../src/ui/brand.js';

// No DOM library in this project: just enough of document.createElement for h() and externalLink().
function fakeElement(tag) {
  const el = {
    tagName: tag.toUpperCase(),
    attrs: {},
    children: [],
    className: '',
    textContent: '',
    hidden: false,
    setAttribute(k, v) { el.attrs[k] = String(v); },
    getAttribute(k) { return el.attrs[k] ?? null; },
    addEventListener() {},
    append(...nodes) { el.children.push(...nodes); },
    replaceChildren(...nodes) { el.children = nodes; el.textContent = ''; },
    classList: { add(c) { el.className = `${el.className} ${c}`.trim(); } },
  };
  return el;
}

const publicDir = fileURLToPath(new URL('../public', import.meta.url));
let saved;
beforeAll(() => {
  saved = globalThis.document;
  globalThis.document = { createElement: fakeElement };
});
afterAll(() => {
  globalThis.document = saved;
});

describe('spotifyLogo', () => {
  it('is the official full logo at 70px with alt text, black on light and white on dark', () => {
    const light = spotifyLogo();
    expect(light.tagName).toBe('IMG');
    expect(light.attrs).toMatchObject({ src: '/brand/spotify/Full_Logo_Black_RGB.svg', alt: 'Spotify', width: '70' });
    expect(light.className).toBe('spotify-logo');
    expect(spotifyLogo({ on: 'dark' }).attrs.src).toBe('/brand/spotify/Full_Logo_White_RGB.svg');
    for (const img of [light, spotifyLogo({ on: 'dark' })]) expect(existsSync(`${publicDir}${img.attrs.src}`)).toBe(true);
  });
});

describe('listenLink', () => {
  it('puts the Spotify logo before the text of a link to Spotify', () => {
    const a = listenLink({ platform: 'spotify', label: 'Spotify', url: 'https://open.spotify.com/artist/x', kind: 'verified', text: 'Listen on Spotify' }, 'Alpha');
    expect(a.tagName).toBe('A');
    expect(a.attrs).toMatchObject({ href: 'https://open.spotify.com/artist/x', 'aria-label': 'Listen to Alpha on Spotify' });
    expect(a.className).toContain('listen-link--spotify');
    expect(a.children.map((c) => c.tagName)).toEqual(['IMG', 'SPAN']);
    expect(a.children[0].attrs.alt).toBe('Spotify');
    expect(a.children[1].textContent).toBe('Listen on Spotify');
  });
  it('leaves other services as text', () => {
    const a = listenLink({ platform: 'tidal', label: 'Tidal', url: 'https://tidal.com/search?q=Alpha', kind: 'search', text: 'Search on Tidal' }, 'Alpha');
    expect(a.children).toEqual([]);
    expect(a.textContent).toBe('Search on Tidal');
    expect(a.attrs['aria-label']).toBe('Search for Alpha on Tidal');
    expect(a.className).not.toContain('spotify');
  });
});
