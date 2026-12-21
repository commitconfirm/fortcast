// The Apple Music developer token for the optional Apple Music import, put here by the build (vite.config.js and
// scripts/lib/apple-token.js) from variables in the build environment; nothing in this file is a secret, and the private
// key that signs the token is never part of the site. Apple's web clients send this token from the browser by design; it
// is valid only until APPLE_MUSIC_TOKEN_EXP and only for the origins in APPLE_MUSIC_ORIGINS (Apple's `origin` claim).
// When the build had no key, the token is empty and the Apple Music entry point is hidden.
/* global __APPLE_MUSIC_TOKEN__, __APPLE_MUSIC_TOKEN_EXP__, __APPLE_MUSIC_ORIGINS__ */

/** The signed developer token, or '' when the build had none. */
export const APPLE_MUSIC_TOKEN = typeof __APPLE_MUSIC_TOKEN__ === 'string' ? __APPLE_MUSIC_TOKEN__ : '';
/** When the token stops working, in seconds since the epoch (0 without a token). */
export const APPLE_MUSIC_TOKEN_EXP = typeof __APPLE_MUSIC_TOKEN_EXP__ === 'number' ? __APPLE_MUSIC_TOKEN_EXP__ : 0;
/** The origins the token was signed for: the site origins in a production build, the dev server's in development. */
export const APPLE_MUSIC_ORIGINS = typeof __APPLE_MUSIC_ORIGINS__ !== 'undefined' && Array.isArray(__APPLE_MUSIC_ORIGINS__) ? __APPLE_MUSIC_ORIGINS__ : [];

/**
 * Whether "Make an Apple Music playlist" is open to every visitor. While false it is offered only on a page opened with
 * ?appleplaylist=1 (the review link), for that page load only; nothing is stored. Set to true once it has been tried on
 * a real Apple Music account from fortcast.app. Written by hand: the build does not touch it.
 */
export const APPLE_PLAYLIST_PUBLIC = false;
