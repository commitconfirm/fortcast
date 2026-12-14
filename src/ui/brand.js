// The Spotify logo, and the listen link used by every list (with the logo when it goes to Spotify).
//
// Spotify's Design & Branding Guidelines (https://developer.spotify.com/documentation/design): Spotify data and links
// to Spotify carry the full logo (icon + wordmark), at least 70px wide, with clear space of half the icon's height
// around it (the .spotify-logo padding in style.css), never altered and never used as a word in a sentence. The
// files in public/brand/spotify/ are Spotify's own, unmodified. Black on light backgrounds, white on dark ones.

import { h, externalLink } from './dom.js';

const LOGO_SRC = {
  light: '/brand/spotify/Full_Logo_Black_RGB.svg',
  dark: '/brand/spotify/Full_Logo_White_RGB.svg',
};

/**
 * The full Spotify logo as an image.
 * @param {{ on?: 'light'|'dark' }} [options] the background it sits on (white: 'light', black: 'dark')
 * @returns {HTMLImageElement}
 */
export function spotifyLogo({ on = 'light' } = {}) {
  // 823.46 x 225.25 is the artwork's viewBox: 70 x 19 keeps its proportions (CSS sets height: auto).
  return h('img', { className: 'spotify-logo', attrs: { src: LOGO_SRC[on] ?? LOGO_SRC.light, alt: 'Spotify', width: 70, height: 19 } });
}

/**
 * A listen or search link from listenFor (src/app/state.js); a link to Spotify gets the logo before its text.
 * @param {{ platform: string, label: string, url: string, kind: string, text: string }} link
 * @param {string} name the artist's name, for the accessible name
 * @returns {HTMLElement}
 */
export function listenLink(link, name) {
  const label = link.kind === 'verified' ? `Listen to ${name} on ${link.label}` : `Search for ${name} on ${link.label}`;
  const el = externalLink(link.url, link.text, { className: `listen-link listen-link--${link.kind}`, label });
  if (link.platform === 'spotify' && el.tagName === 'A') {
    el.classList.add('listen-link--spotify');
    el.replaceChildren(spotifyLogo(), h('span', { className: 'listen-link-text', text: link.text }));
  }
  return el;
}
