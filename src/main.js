// Fortcast main page: bootstrap and orchestration. Three states share this one page:
//   normal    the finder, "My artists" and the two result lists
//   shared    a read-only list of someone's picks, when the URL carries a valid #s=... fragment
//   callback  /callback after a login (the same page). Spotify answers in the query (?code=); the login's purpose
//             rides in the OAuth state: a library login runs the import, a playlist login makes the playlist (once; a
//             reload lands on / and makes nothing). Google answers a YouTube Music login in the fragment
//             (#access_token=), which is taken and removed from the address bar before anything else runs; then the
//             YouTube chooser opens. A share link (#s=) carries no OAuth key and is never read as a login. The normal
//             view shows either way. (Apple Music has no callback: its sign-in is a pop-up on this page.)
// All decisions live in src/app/state.js (pure, tested); src/ui/* only renders. lineup.json loads up front;
// similarity.json loads on the first interaction with the search box, or at once when a saved pool exists.
// "Make a Spotify playlist" (in My artists) opens a panel: intro, then the login, then progress and the outcome.
// Nothing about a playlist is stored; whether one was made in this visit is kept in memory only.

import { log } from './log.js';
import { createStore, isValidClientId, DEFAULT_SERVICE } from './store.js';
import { sharedSpotifyClientId } from './core/spotify-client.js';
import { loadLineup, loadSimilarity } from './data/load.js';
import { prepareLineup } from './core/lineup-index.js';
import { prepareSimilarity } from './core/similarity-index.js';
import { addBatch, clearSource, emptyPool, removeSources, MAX_POOL_ENTRIES } from './core/pool.js';
import { keepLineupIds } from './core/match.js';
import { takeYouTubeCallback } from './youtube-auth.js';
import { appleUserToken, authorizeAppleMusic, clearMusicKitStorage, hasAppleSignIn, musicKitReady, prepareMusicKit, signOutAppleMusic } from './apple-auth.js';
import { applePlaylistPlan, playlistPlan } from './core/playlist.js';
import { listTags } from './core/recommend.js';
import { PLATFORM_LABELS } from './core/links.js';
import {
  MANUAL_SOURCES, addByName, addSuggestion, computeResults, diagnostics, formatCount, importSummaryText, libraryCount, poolChips, resolveName,
  sharePicks, shareUrl, sharedFromHash, suggestions, useRelativeBands, validExamples,
  NO_DATA_ACTION_LABEL, noDataText, loginIsDead, playlistFailure, playlistIntro, playlistOutcome, playlistProgressText, spotifyImportFailureText,
  serviceForImport, expireYouTube, expireSpotify, SPOTIFY_EXPIRED_NOTICE, SPOTIFY_PAUSED_NOTE, SPOTIFY_REMOVED_NOTE, playlistOffered, applePlaylistOffered, applePlaylistPanelShouldClose, APPLE_PLAYLIST_NOT_OFFERED, applePlaylistFailure, applePlaylistIntro, applePlaylistOutcome, applePlaylistProgressText, youtubeChooserItems, youtubeFailure, youtubeImportSummary, youtubeProgressText, YOUTUBE_EXPIRED_NOTICE, YOUTUBE_PAUSED_NOTE, YOUTUBE_RELOGIN_NOTE, YOUTUBE_REMOVED_NOTE, youtubeRevokeNote,
  APPLE_LOADING_NOTE, APPLE_READY_NOTE, APPLE_REFRESH_NOTE, APPLE_UNAVAILABLE_NOTE, appleFailure, appleImportSummary, appleProgressText, appleStartBlock,
} from './app/state.js';
import { clearAuth, completeAuth, cryptoAvailable, getAccessToken, hasScopes, startAuth, CryptoNotSupportedError, PLAYLIST_SCOPE } from './auth.js';
import { createApi, spotifySource, spotifyConnectionOffered, openSpotifyPreview, SOURCE_ID as SPOTIFY } from './sources/spotify.js';
import { createPlaylist } from './sources/spotify-playlist.js';
import { createApplePlaylist } from './sources/apple-playlist.js';
import { APPLE_PLAYLIST_PUBLIC } from './apple.config.js';
import { youtubeSource, openYouTubePreview, SOURCE_ID as YOUTUBE } from './sources/youtube.js';
import { applePlaylistOpen, applePlaylistPreviewRequested, spotifyAnswered } from './core/site.js';
import { appleMusicSource, createAppleApi, ARTIST_CAP as APPLE_ARTIST_CAP, SOURCE_ID as APPLE } from './sources/apple-music.js';
import { showAppleStep } from './ui/apple.js';
import { formatDate } from './utils.js';
import { h, clear, announce } from './ui/dom.js';
import { createCombobox } from './ui/combobox.js';
import { renderResults } from './ui/results.js';
import { renderPoolChips, focusAfterRemoval } from './ui/pool.js';
import { renderGenrePanel, renderGenreResults } from './ui/genre.js';
import { copyShareLink } from './ui/share.js';
import { artistRow } from './ui/rows.js';
import { renderServicePicker } from './ui/service-picker.js';
import { renderPlaylistFailure, renderPlaylistIntro, renderPlaylistOutcome, renderPlaylistProgress } from './ui/playlist.js';
import { chosenPlaylists, renderYouTubeChooser } from './ui/youtube.js';

// A YouTube login's answer may hold the access token in the fragment: read it and clean the address bar first, before
// anything else on the page runs. Spotify's answer (?code=) is left for handleCallback.
const IS_CALLBACK = window.location.pathname.replace(/\/$/, '') === '/callback';
let youtubeCallback = IS_CALLBACK ? takeYouTubeCallback() : null;
const YOUTUBE_ANSWERED = youtubeCallback !== null;
// Spotify's answer (library or playlist login) to a login started from the review flag: keep the connection in reach
// for this page load, before handleCallback cleans the query from the address bar.
if (IS_CALLBACK && spotifyAnswered(window.location.pathname, window.location.search)) openSpotifyPreview();
if (YOUTUBE_ANSWERED) openYouTubePreview(); // Google's answer to a login started from the review flag: keep the import in reach

const YEAR = __FESTIVAL_YEAR__;
const EXAMPLES = __EXAMPLE_ARTISTS__;
// The Client ID shipped with the site (src/spotify.config.js), or null when each visitor brings their own. When it is
// set the page has no Client ID fields (the build leaves them out), nothing about a Client ID is stored, and every
// Spotify login uses it.
const SHARED_CLIENT_ID = sharedSpotifyClientId();
const SHARED = SHARED_CLIENT_ID !== null;
// A Client ID from .env.local is a development convenience only; it is never part of a production build, and it is not
// used when the site ships its own.
const ENV_CLIENT_ID = import.meta.env.DEV && !SHARED ? import.meta.env.VITE_SPOTIFY_CLIENT_ID || null : null;
/** The label of the Spotify panel's submit button (the panel has only this button in shared mode). */
const CONNECT_LABEL = SHARED ? 'Continue to Spotify' : 'Connect Spotify';

const $ = (id) => document.getElementById(id);
const el = {
  finderView: $('finder-view'),
  input: $('finder-input'),
  listbox: $('finder-listbox'),
  count: $('finder-count'),
  loading: $('finder-loading'),
  message: $('finder-message'),
  examples: $('examples'),
  spotifyToggle: $('spotify-toggle'),
  spotifyPanel: $('spotify-panel'),
  spotifyHeading: $('spotify-heading'),
  spotifyForm: $('spotify-form'),
  clientId: $('client-id'),
  clientIdError: $('client-id-error'),
  remember: $('remember-client-id'),
  connectBtn: $('connect-btn'),
  spotifyStatus: $('spotify-status'),
  youtubeToggle: $('youtube-toggle'),
  youtubePanel: $('youtube-panel'),
  youtubeHeading: $('youtube-heading'),
  youtubeIntro: $('youtube-intro'),
  youtubeNote: $('youtube-note'),
  youtubeContinue: $('youtube-continue'),
  youtubeCancel: $('youtube-cancel'),
  youtubeChooser: $('youtube-chooser'),
  youtubeOptions: $('youtube-options'),
  youtubeNoPlaylists: $('youtube-no-playlists'),
  youtubeChooserCancel: $('youtube-chooser-cancel'),
  youtubeStatus: $('youtube-status'),
  appleToggle: $('apple-toggle'),
  applePanel: $('apple-panel'),
  appleHeading: $('apple-heading'),
  appleNote: $('apple-note'),
  appleContinue: $('apple-continue'),
  appleSignIn: $('apple-sign-in'),
  appleCancel: $('apple-cancel'),
  appleStatus: $('apple-status'),
  genreToggle: $('genre-toggle'),
  genrePanel: $('genre-panel'),
  genreTags: $('genre-tags'),
  genreResults: $('genre-results'),
  pool: $('pool'),
  poolHeading: $('pool-heading'),
  poolChips: $('pool-chips'),
  poolAdd: $('pool-add'),
  importStatus: $('import-status'),
  shareBtn: $('share-btn'),
  shareOutput: $('share-output'),
  shareUrl: $('share-url'),
  shareConfirm: $('share-confirm'),
  applePlaylistBtn: $('apple-playlist-btn'),
  applePlaylistPanel: $('apple-playlist-panel'),
  applePlaylistHeading: $('apple-playlist-heading'),
  applePlaylistIntro: $('apple-playlist-intro'),
  applePlaylistSummary: $('apple-playlist-summary'),
  applePlaylistNotes: $('apple-playlist-notes'),
  applePlaylistDetails: $('apple-playlist-details'),
  applePlaylistNote: $('apple-playlist-note'),
  applePlaylistContinue: $('apple-playlist-continue'),
  applePlaylistSignIn: $('apple-playlist-sign-in'),
  applePlaylistCancel: $('apple-playlist-cancel'),
  applePlaylistError: $('apple-playlist-error'),
  applePlaylistProgress: $('apple-playlist-progress'),
  applePlaylistResult: $('apple-playlist-result'),
  applePlaylistDone: $('apple-playlist-done'),
  applePlaylistClose: $('apple-playlist-close'),
  playlistBtn: $('playlist-btn'),
  playlistPanel: $('playlist-panel'),
  playlistHeading: $('playlist-heading'),
  playlistIntro: $('playlist-intro'),
  playlistSummary: $('playlist-summary'),
  playlistNotes: $('playlist-notes'),
  playlistDetails: $('playlist-details'),
  playlistForm: $('playlist-form'),
  playlistClientSaved: $('playlist-client-saved'),
  playlistClientChange: $('playlist-client-change'),
  playlistClientFields: $('playlist-client-fields'),
  playlistClientId: $('playlist-client-id'),
  playlistClientIdError: $('playlist-client-id-error'),
  playlistRemember: $('playlist-remember'),
  playlistContinue: $('playlist-continue'),
  playlistCancel: $('playlist-cancel'),
  playlistError: $('playlist-error'),
  playlistProgress: $('playlist-progress'),
  playlistResult: $('playlist-result'),
  playlistDone: $('playlist-done'),
  playlistClose: $('playlist-close'),
  forgetBtn: $('forget-btn'),
  forgetFooter: $('forget-footer'),
  results: $('results'),
  resultsBody: $('results-body'),
  servicePicker: $('service-picker'),
  sharedView: $('shared-view'),
  sharedList: $('shared-list'),
  findOwn: $('find-own'),
  announcer: $('announcer'),
  lineupDate: $('lineup-date'),
};

// MusicKit JS keeps Apple's Music User Token in localStorage; this site never keeps a token in storage. A tab closed
// during an Apple Music import could have left it behind, so remove it now (without loading MusicKit).
clearMusicKitStorage();

const store = createStore();
// YouTube's rules: artists from its API are removed from the saved pool after 30 days unless imported again.
const startedAt = Date.now();
const savedYouTube = expireYouTube(store.loadPool(), store.loadYouTubeImportedAt(), startedAt);
// Spotify's terms: library artists are kept at most 30 days. A pool saved before the time was kept starts its 30 days now.
const savedSpotify = expireSpotify(savedYouTube.pool, store.loadSpotifyImportedAt(), startedAt);
const saved = {
  pool: savedSpotify.pool,
  expired: savedYouTube.expired,
  spotifyExpired: savedSpotify.expired,
};
if (savedYouTube.expired || savedSpotify.expired) store.savePool(saved.pool);
if (savedYouTube.clearTime) store.clearYouTubeImportedAt();
if (savedSpotify.clearTime) store.clearSpotifyImportedAt();
if (savedSpotify.stampNow) store.saveSpotifyImportedAt(startedAt);
const app = {
  lineup: null,
  similarity: null,
  similarityPromise: null,
  pool: saved.pool,
  service: store.loadService(),
  results: null,
  expanded: new Set(),
  genreSelected: new Set(),
  importing: false,
  playlistBusy: false, // a playlist is being made: two createPlaylist calls at once would make two playlists
  playlistMade: false, // a playlist was made (or may have been) in this visit; memory only, never stored
  playlistVm: null, // the outcome on show, so a service change can redraw its listen links
  applePlaylistVm: null, // the same for the Apple Music playlist's outcome
  applePlaylistMade: false, // an Apple Music playlist was made (or may have been) in this visit; memory only, never stored
  applePlaylistGen: 0, // bumped when the Apple playlist panel closes: a sign-in started before then is discarded
  appleSignInOpen: false, // Apple's sign-in window is open (for the import or the playlist): only one at a time
  youtubePlaylists: [], // the chooser's options; memory only, never stored
  youtubeListing: false, // the playlist list is being read
  importGen: 0, // bumped by "Forget my data" and by removing a library: an import that started earlier is then discarded
};

// --- similarity (lazy) ---------------------------------------------------------------------------

/** Load similarity.json once; resolves to the prepared index, or null if it failed (a later call retries). */
function ensureSimilarity() {
  if (app.similarity) return Promise.resolve(app.similarity);
  if (!app.similarityPromise) {
    el.loading.hidden = false;
    app.similarityPromise = loadSimilarity()
      .then((json) => {
        app.similarity = prepareSimilarity(json);
        log.info(`Similarity index: ${app.similarity.size} outside artists`);
        renderExamples();
        combobox.refresh();
        recompute({ announceChange: false });
        return app.similarity;
      })
      .catch((err) => {
        log.error('Similarity load failed:', err.message);
        app.similarityPromise = null;
        showMessage("We couldn't load the full artist list, so only artists on the lineup can be found for now.", {
          action: { label: 'Try again', onClick: () => ensureSimilarity() },
        });
        recompute({ announceChange: false });
        return null;
      })
      .finally(() => {
        el.loading.hidden = true;
      });
  }
  return app.similarityPromise;
}

// --- finder messages -----------------------------------------------------------------------------

/** One inline message under the search box, optionally with a button. */
function showMessage(text, { action } = {}) {
  clear(el.message);
  if (!text) return;
  const p = h('p', { className: 'message' }, text);
  if (action) p.append(' ', h('button', { className: 'link-button', text: action.label, attrs: { type: 'button' }, on: { click: action.onClick } }));
  el.message.append(p);
}

function showNoData(name) {
  showMessage(noDataText(name), {
    action: { label: NO_DATA_ACTION_LABEL, onClick: () => openGenrePanel({ focus: true }) },
  });
}

// --- pool ----------------------------------------------------------------------------------------

/** Replace the pool, save it, and redraw. */
function setPool(next, { save = true, announceChange = true } = {}) {
  app.pool = next;
  if (save) store.savePool(next);
  // The outcome (with the link to the playlist just made) stays until the visitor closes it, even if the picks go.
  if (!next.entries.length && !app.playlistBusy && el.playlistDone.hidden) closePlaylistPanel();
  if (!next.entries.length && !app.playlistBusy && el.applePlaylistDone.hidden) setApplePlaylistPanel(false);
  renderPool();
  // Recommendations need the similarity index. It is lazy, so any path that fills the pool (typing, a chip,
  // a Spotify import arriving on a fresh /callback page load) must make sure it is on its way.
  if (next.entries.length) ensureSimilarity();
  recompute({ announceChange });
}

function renderPool() {
  const chips = poolChips(app.pool);
  el.pool.hidden = !app.pool.entries.length && !app.importing && el.importStatus.hidden && el.playlistPanel.hidden && el.applePlaylistPanel.hidden;
  el.playlistBtn.hidden = !playlistOffered({ spotifyCount: libraryCount(app.pool, SPOTIFY), connectionOpen: spotifyConnectionOffered() });
  const appleOffered = applePlaylistIsOffered();
  el.applePlaylistBtn.hidden = !appleOffered;
  // e.g. a Spotify library was just added; a result or failure on show stays until the visitor closes it
  if (applePlaylistPanelShouldClose({ offered: appleOffered, panelOpen: !el.applePlaylistPanel.hidden, busy: app.playlistBusy, outcomeShowing: !el.applePlaylistDone.hidden })) setApplePlaylistPanel(false);
  renderPoolChips(el.poolChips, chips, {
    busy: app.importing || app.playlistBusy, // a library is not removed while it is being read or a playlist is made
    onRemove: (key) => {
      const index = chips.manual.findIndex((c) => c.key === key) + chips.libraries.length;
      const name = chips.manual.find((c) => c.key === key)?.name ?? '';
      setPool(removeSources(app.pool, key, MANUAL_SOURCES));
      announce(el.announcer, `Removed ${name}.`);
      focusAfterRemoval(el.poolChips, index, el.input);
    },
    onRemoveLibrary: (sourceId) => {
      app.importGen++;
      // Best effort: the data below is removed whatever happens at Google.
      const revoked = sourceId === YOUTUBE ? revokeYouTube() : null;
      if (sourceId === APPLE) signOutAppleMusic(); // and any MusicKit token left in storage; never loads MusicKit
      setPool(clearSource(app.pool, sourceId));
      if (sourceId === YOUTUBE) store.clearYouTubeImportedAt();
      else if (sourceId === SPOTIFY) store.clearSpotifyImportedAt();
      el.importStatus.hidden = true;
      renderPool();
      const removed =
        sourceId === YOUTUBE ? YOUTUBE_REMOVED_NOTE : sourceId === APPLE ? 'Removed your Apple Music artists.' : SPOTIFY_REMOVED_NOTE;
      announce(el.announcer, removed);
      focusAfterRemoval(el.poolChips, 0, el.input);
      revoked?.then((note) => note && announce(el.announcer, `${removed} ${note}`));
    },
    onRefreshLibrary: (sourceId) => (sourceId === YOUTUBE ? refreshYouTube() : sourceId === APPLE ? refreshApple() : refreshSpotify()),
  });
}

function addAndReport(result) {
  if (result.outcome === 'already') {
    showMessage(`${result.name} is already in your artists.`);
    return;
  }
  showMessage('');
  combobox.clearInput();
  setPool(result.pool, { announceChange: false });
  const r = app.results;
  announce(el.announcer, `Added ${result.name}. ${r ? `${r.matches.length} playing Treefort, ${r.recommendations.length} recommended.` : ''}`);
}

async function addName(name) {
  let result = addByName(app.pool, name, app.lineup, app.similarity);
  if (result.outcome === 'pending') {
    await ensureSimilarity();
    result = addByName(app.pool, name, app.lineup, app.similarity);
    if (result.outcome === 'pending') return; // index failed to load; showMessage already explained
  }
  if (result.outcome === 'unknown') showNoData(result.name);
  else addAndReport(result);
}

// --- results -------------------------------------------------------------------------------------

function recompute({ announceChange = true } = {}) {
  if (!app.lineup) return;
  el.servicePicker.hidden = !app.pool.entries.length;
  if (!app.pool.entries.length) {
    app.results = null;
    renderResults(el.resultsBody, { status: 'empty' });
    refreshPlaylistIntro();
    return;
  }
  const t = import.meta.env.DEV ? performance.now() : 0;
  app.results = computeResults(app.pool, app.lineup, app.similarity);
  const relative = useRelativeBands(app.pool.entries.length, app.results.recommendations);
  renderResults(el.resultsBody, {
    status: 'ready',
    lineup: app.lineup,
    service: app.service,
    expanded: app.expanded,
    results: app.results,
    relative,
    similarityLoading: !app.similarity && Boolean(app.similarityPromise),
    onBrowseGenres: () => openGenrePanel({ focus: true }),
  });
  if (import.meta.env.DEV) {
    log.info(`recompute ${(performance.now() - t).toFixed(1)} ms`, diagnostics(app.pool, app.results));
  }
  if (announceChange) {
    announce(el.announcer, `Results updated: ${app.results.matches.length} playing Treefort, ${app.results.recommendations.length} recommended.`);
  }
  refreshPlaylistIntro();
}

// --- examples, service picker, genre panel --------------------------------------------------------

function renderExamples() {
  const list = el.examples.querySelector('ul');
  clear(list);
  const names = validExamples(EXAMPLES, app.lineup, app.similarity);
  for (const name of names) {
    list.append(h('li', {}, h('button', { className: 'chip chip--example', text: name, attrs: { type: 'button' }, on: { click: () => addName(name) } })));
  }
  el.examples.hidden = names.length === 0;
}

function renderServices() {
  renderServicePicker(el.servicePicker.querySelector('.service-options'), app.service, (service) => {
    app.service = service;
    store.saveService(service);
    rerenderLists();
    announce(el.announcer, `Listen links now open ${PLATFORM_LABELS[service]}.`);
  });
}

/**
 * After a library import that added artists: the first library a visitor connects sets "I listen on", unless they
 * already have a saved service and no other library is connected. Saving it is what makes this happen once.
 * @returns {string} the sentence to add to the import's message ('' when nothing changed or the service was already it)
 */
function followImport(sourceId) {
  const other = [SPOTIFY, YOUTUBE, APPLE].some((id) => id !== sourceId && libraryCount(app.pool, id) > 0);
  const service = serviceForImport(sourceId, store.hasSavedService(), other);
  if (!service) return '';
  const changed = service !== app.service;
  store.saveService(service);
  if (!changed) return '';
  app.service = service;
  renderServices();
  rerenderLists();
  return ` Listen links now open ${PLATFORM_LABELS[service]}.`;
}

/** Redraw everything that shows listen links (after a service change). */
function rerenderLists() {
  recompute({ announceChange: false });
  if (!el.genrePanel.hidden) renderGenreResults(genreArgs());
  if (!el.sharedView.hidden) renderShared();
  if (app.playlistVm && !el.playlistResult.hidden) renderPlaylistOutcome(el.playlistResult, app.playlistVm, { lineup: app.lineup, service: app.service });
  if (app.applePlaylistVm && !el.applePlaylistResult.hidden) renderPlaylistOutcome(el.applePlaylistResult, app.applePlaylistVm, { lineup: app.lineup, service: 'appleMusic' });
}

const genreArgs = () => ({
  tagsEl: el.genreTags,
  resultsEl: el.genreResults,
  lineup: app.lineup,
  tags: listTags(app.lineup),
  selected: app.genreSelected,
  service: app.service,
  expanded: app.expanded,
  onChange: () => renderGenreResults(genreArgs()),
});

function togglePanel(button, panel, open) {
  button.setAttribute('aria-expanded', String(open));
  panel.hidden = !open;
}

function openGenrePanel({ focus = false } = {}) {
  if (!app.lineup) return;
  if (el.genrePanel.hidden) {
    togglePanel(el.genreToggle, el.genrePanel, true);
    renderGenrePanel(genreArgs());
  }
  if (focus) {
    el.genrePanel.scrollIntoView({ block: 'start', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    el.genreTags.querySelector('button')?.focus({ preventScroll: true });
  }
}

const prefersReducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

// --- Spotify -------------------------------------------------------------------------------------

function openSpotifyPanel({ focus = false } = {}) {
  togglePanel(el.spotifyToggle, el.spotifyPanel, true);
  if (SHARED) {
    if (focus) el.spotifyHeading.focus();
    return;
  }
  if (!el.clientId.value) el.clientId.value = store.loadClientId() ?? ENV_CLIENT_ID ?? '';
  if (focus) el.clientId.focus();
}

function showSpotifyError(message) {
  openSpotifyPanel();
  el.spotifyStatus.textContent = message;
  el.spotifyStatus.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
}

async function connectSpotify(clientId) {
  if (app.playlistBusy) {
    // A redirect now would abandon the playlist part-way, with no outcome shown.
    showSpotifyError('A playlist is being made. Wait for it to finish, then connect.');
    return;
  }
  if (!spotifySource.isAvailable()) {
    showSpotifyError(new CryptoNotSupportedError().message);
    return;
  }
  el.connectBtn.disabled = true;
  el.connectBtn.textContent = 'Connecting…';
  try {
    await spotifySource.connect(clientId); // navigates away
  } catch (err) {
    log.error('Could not start the Spotify login:', err.message);
    el.connectBtn.disabled = false;
    el.connectBtn.textContent = CONNECT_LABEL;
    showSpotifyError(err.message);
  }
}

function onSpotifySubmit(e) {
  e.preventDefault();
  el.spotifyStatus.textContent = '';
  if (SHARED) {
    store.savePool(app.pool); // make sure the pool survives the round trip
    connectSpotify(SHARED_CLIENT_ID);
    return;
  }
  el.clientIdError.textContent = '';
  const id = el.clientId.value.trim() || ENV_CLIENT_ID || '';
  if (!isValidClientId(id)) {
    el.clientIdError.textContent = id ? 'That does not look like a Client ID. It is 32 letters and numbers (not the Client Secret).' : 'Paste your Client ID first.';
    el.clientId.setAttribute('aria-invalid', 'true');
    el.clientId.focus();
    return;
  }
  el.clientId.removeAttribute('aria-invalid');
  store.saveClientId(id, { remember: el.remember.checked });
  store.savePool(app.pool); // make sure the pool survives the round trip
  connectSpotify(id);
}

/** "Refresh from Spotify": re-read with the token in memory, or log in again (no token is ever stored). */
function refreshSpotify() {
  if (!spotifyConnectionOffered()) return setImportStatus(SPOTIFY_PAUSED_NOTE);
  if (spotifySource.isConnected()) {
    runImport();
    return;
  }
  const id = SHARED_CLIENT_ID ?? store.loadClientId() ?? ENV_CLIENT_ID;
  if (id) connectSpotify(id);
  else {
    openSpotifyPanel({ focus: true });
    el.spotifyStatus.textContent = 'Enter your Client ID to refresh your library.';
  }
}

function setImportStatus(text, progress, { action } = {}) {
  el.importStatus.hidden = false;
  clear(el.importStatus);
  const p = h('p', { text });
  if (action) p.append(' ', h('button', { className: 'link-button', text: action.label, attrs: { type: 'button' }, on: { click: action.onClick } }));
  el.importStatus.append(p);
  if (progress) el.importStatus.append(h('progress', { attrs: { max: progress.total || 1, value: progress.done, 'aria-hidden': 'true' } }));
  el.pool.hidden = false;
}

/** A library import and a playlist never run together: the playlist controls are off while one is reading. */
function setImporting(importing) {
  app.importing = importing;
  for (const b of [el.playlistBtn, el.playlistContinue, el.applePlaylistBtn, el.applePlaylistContinue, el.applePlaylistSignIn]) b.disabled = importing || app.playlistBusy;
}

async function runImport() {
  const gen = app.importGen;
  setImporting(true);
  // Start loading the similarity index alongside the library, so results are complete when the import ends.
  ensureSimilarity();
  renderPool();
  setImportStatus('Connecting to Spotify…');
  try {
    const { items, songs, missing } = await spotifySource.fetchArtists((p) => {
      if (gen !== app.importGen) return;
      if (p.phase === 'liked') setImportStatus(`Reading your library… ${formatCount(p.done)} of ${formatCount(p.total)} songs`, p);
      else setImportStatus('Reading your top and followed artists…');
    });
    setImporting(false);
    if (gen !== app.importGen) return renderPool(); // forgotten while it ran: keep nothing
    setPool(addBatch(clearSource(app.pool, SPOTIFY), SPOTIFY, items));
    let followed = '';
    if (libraryCount(app.pool, SPOTIFY)) {
      store.saveSpotifyImportedAt(Date.now());
      followed = followImport(SPOTIFY);
    } else store.clearSpotifyImportedAt();
    setImportStatus(importSummaryText({ count: libraryCount(app.pool, SPOTIFY), songs, missing }) + followed);
  } catch (err) {
    setImporting(false);
    if (gen !== app.importGen) return renderPool();
    log.error('Spotify import failed:', err.message);
    // The dead token must not be reused by Refresh; in shared mode a refused read means this account is not let in.
    if (err.kind === 'auth' || (SHARED && err.kind === 'forbidden')) clearAuth();
    renderPool();
    setImportStatus(spotifyImportFailureText(err, { shared: SHARED }));
  }
}

async function handleCallback() {
  if (!spotifyConnectionOffered()) return; // not Spotify's answer: nothing to complete, and no Spotify panel to show
  let done;
  try {
    done = await completeAuth(SHARED_CLIENT_ID ?? store.loadClientId() ?? ENV_CLIENT_ID);
  } catch (err) {
    log.error('Callback error:', err.message);
    // err.purpose only decides which panel shows the message; it never starts anything.
    if (err.purpose === 'playlist') showPlaylistError(err.message);
    else showSpotifyError(err.message);
    return;
  }
  if (!done) {
    showSpotifyError('The Spotify login was interrupted. Please connect again.');
    return;
  }
  // completeAuth removed the state and cleaned the URL, so this runs once per login: a reload creates nothing.
  if (done.purpose === 'playlist') await runPlaylist();
  else await runImport();
}

// --- YouTube Music -------------------------------------------------------------------------------
// Read-only. The panel starts on its intro (what is read, Google's wording, the terms, how to revoke); after the login
// it shows the chooser (Liked Music plus the visitor's own playlists). Playlist ids, titles and the choice are kept in
// memory only. The import shares the "My artists" progress line with the Spotify import, and never runs beside it.

function setYouTubePanel(open) {
  togglePanel(el.youtubeToggle, el.youtubePanel, open);
}

/** Open the panel on its intro, with an optional note above the Continue button. */
function openYouTubeIntro({ note = '', focus = false } = {}) {
  setYouTubePanel(true);
  el.youtubeIntro.hidden = false;
  el.youtubeChooser.hidden = true;
  el.youtubeStatus.textContent = '';
  el.youtubeNote.textContent = note;
  if (focus) el.youtubeHeading.focus();
}

function showYouTubeError(message) {
  openYouTubeIntro();
  el.youtubeStatus.textContent = message;
  el.youtubeStatus.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
}

function resetYouTubeContinue() {
  el.youtubeContinue.disabled = false;
  el.youtubeContinue.textContent = 'Continue to Google';
}

/** Continue: send the visitor to Google's login (nothing is started while a playlist or an import is running). */
function connectYouTube() {
  el.youtubeStatus.textContent = '';
  if (app.playlistBusy) {
    showYouTubeError('A playlist is being made. Wait for it to finish, then connect.');
    return;
  }
  if (app.importing) {
    showYouTubeError('Your library is being read. Wait for it to finish, then connect.');
    return;
  }
  store.savePool(app.pool); // make sure the pool survives the round trip
  el.youtubeContinue.disabled = true;
  el.youtubeContinue.textContent = 'Connecting…';
  try {
    youtubeSource.connect(); // navigates away
  } catch (err) {
    log.error('Could not start the YouTube login:', err.message);
    resetYouTubeContinue();
    showYouTubeError(err.message);
  }
}

/** With a good token in memory: read the visitor's playlists and show the chooser; otherwise explain and offer a login. */
async function openYouTubeChooser() {
  if (app.youtubeListing) return;
  if (!youtubeSource.isConnected()) {
    openYouTubeIntro({ note: YOUTUBE_RELOGIN_NOTE, focus: true });
    return;
  }
  app.youtubeListing = true;
  setYouTubePanel(true);
  el.youtubeIntro.hidden = true;
  el.youtubeChooser.hidden = true;
  el.youtubeStatus.textContent = '';
  el.youtubeNote.textContent = 'Reading your YouTube playlists…';
  let playlists;
  try {
    playlists = await youtubeSource.listPlaylists();
  } catch (err) {
    log.error('Could not list YouTube playlists:', err?.message);
    if (err?.kind === 'auth') youtubeSource.disconnect();
    showYouTubeError(youtubeFailure(err).text);
    return;
  } finally {
    app.youtubeListing = false;
  }
  el.youtubeNote.textContent = '';
  app.youtubePlaylists = youtubeChooserItems(playlists);
  renderYouTubeChooser(el.youtubeOptions, app.youtubePlaylists);
  el.youtubeNoPlaylists.hidden = app.youtubePlaylists.length > 0;
  el.youtubeChooser.hidden = false;
  el.youtubePanel.scrollIntoView({ block: 'start', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  el.youtubeHeading.focus({ preventScroll: true });
}

function onYouTubeImport(e) {
  e.preventDefault();
  if (app.importing || app.playlistBusy) {
    el.youtubeStatus.textContent = app.playlistBusy ? 'A playlist is being made. Wait for it to finish, then import.' : 'Your library is being read. Wait for it to finish, then import.';
    return;
  }
  const chosen = chosenPlaylists(el.youtubeOptions).map((i) => app.youtubePlaylists[i]).filter(Boolean);
  setYouTubePanel(false);
  runYouTubeImport(chosen.map((p) => ({ id: p.id, title: p.title, itemCount: p.count })));
}

async function runYouTubeImport(playlists) {
  const gen = app.importGen;
  setImporting(true);
  ensureSimilarity();
  renderPool();
  setImportStatus('Connecting to YouTube…');
  el.poolHeading.focus(); // the chooser that started this is now hidden
  try {
    const r = await youtubeSource.fetchArtists(playlists, (p) => {
      if (gen === app.importGen) setImportStatus(youtubeProgressText(p), p.total ? p : undefined);
    });
    setImporting(false);
    if (gen !== app.importGen) return renderPool(); // forgotten or removed while it ran: keep nothing, store nothing
    const kept = app.lineup ? keepLineupIds(r.items, app.lineup, 'youtubeMusic', { dropNameTwins: true }).items : r.items.map((i) => ({ name: i.name, weight: i.weight }));
    setPool(addBatch(clearSource(app.pool, YOUTUBE), YOUTUBE, kept));
    const count = libraryCount(app.pool, YOUTUBE);
    let followed = '';
    if (count) {
      store.saveYouTubeImportedAt(Date.now());
      followed = followImport(YOUTUBE);
    } else store.clearYouTubeImportedAt();
    setImportStatus(youtubeImportSummary({ ...r, count }) + followed);
  } catch (err) {
    setImporting(false);
    if (gen !== app.importGen) return renderPool();
    log.error('YouTube import failed:', err?.message);
    if (err?.kind === 'auth') youtubeSource.disconnect();
    renderPool();
    const f = youtubeFailure(err);
    setImportStatus(f.text, undefined, f.reconnect ? { action: { label: 'Connect again', onClick: () => openYouTubeIntro({ focus: true }) } } : {});
  }
}

/** "Refresh from YouTube Music": the chooser again while the hour lasts, else explain and offer the login. */
function refreshYouTube() {
  if (app.importing) return;
  if (!youtubeSource.isAvailable()) return setImportStatus(YOUTUBE_PAUSED_NOTE);
  if (youtubeSource.isConnected()) openYouTubeChooser();
  else openYouTubeIntro({ note: YOUTUBE_RELOGIN_NOTE, focus: true });
}

/** Back from Google on /callback (the fragment was already taken and cleaned at startup). */
async function handleYouTubeCallback(answer) {
  if (!youtubeSource.isAvailable()) return;
  if (!answer.ok) {
    showYouTubeError(answer.message);
    return;
  }
  await openYouTubeChooser();
}

// --- Apple Music ---------------------------------------------------------------------------------
// Read-only. Continue loads MusicKit JS from Apple (never before); "Sign in to Apple Music" opens Apple's pop-up from its
// own click. The Music User Token is then kept in memory for this page visit (src/apple-auth.js; MusicKit's storage keys
// are removed at once), so the import, Refresh and the playlist need no second sign-in. Remove, "Forget my data" and a 401
// or 403 from Apple end it. The import shares the "My artists" progress line.

/** The panel step to show when nothing is running: no sign-in button for a visitor who is already signed in. */
const appleStep = () => (!hasAppleSignIn() && musicKitReady() ? 'ready' : 'intro');
const appleStepNote = () => (appleStep() === 'ready' ? APPLE_READY_NOTE : '');
/** A refusal from Apple means the token is no longer good: drop it, so the next action asks to sign in again. */
const appleTokenRefused = (err) => err?.kind === 'auth' || err?.kind === 'forbidden';

const appleEls = { continueBtn: el.appleContinue, signInBtn: el.appleSignIn, note: el.appleNote };

function setApplePanel(open) {
  togglePanel(el.appleToggle, el.applePanel, open);
}

/** Open the panel: on Continue, or on the sign-in button when MusicKit is already loaded in this page. */
function openAppleIntro({ note = '', focus = false } = {}) {
  setApplePanel(true);
  el.appleStatus.textContent = '';
  const ready = appleStep() === 'ready';
  showAppleStep(appleEls, appleStep(), note || appleStepNote());
  if (focus) {
    el.applePanel.scrollIntoView({ block: 'start', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    (ready ? el.appleSignIn : el.appleHeading).focus({ preventScroll: true });
  }
}

function showAppleError(message) {
  setApplePanel(true);
  showAppleStep(appleEls, appleStep(), appleStepNote());
  el.appleStatus.textContent = message;
  el.appleStatus.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
}

/** Why nothing may start now, or ''. The token's expiry is checked again here: it can run out while the page is open. */
const appleBusyText = () =>
  appleStartBlock({ available: appleMusicSource.isAvailable(), playlistBusy: app.playlistBusy, importing: app.importing });

/** Continue: load and configure MusicKit, then offer the sign-in button (the pop-up needs a click of its own). */
async function onAppleContinue() {
  el.appleStatus.textContent = '';
  const busy = appleBusyText();
  if (busy) return showAppleError(busy);
  if (hasAppleSignIn()) { // already signed in on this page: straight to the work
    setApplePanel(false);
    runAppleImport(appleUserToken());
    return;
  }
  showAppleStep(appleEls, 'loading', APPLE_LOADING_NOTE);
  try {
    await prepareMusicKit(appleMusicSource.developerToken());
  } catch (err) {
    log.error('Could not load Apple’s sign-in:', err?.message);
    showAppleError(appleFailure(err).text);
    el.appleContinue.focus();
    return;
  }
  showAppleStep(appleEls, 'ready', APPLE_READY_NOTE);
  el.appleSignIn.focus();
}

/** "Sign in to Apple Music": authorize() runs first, straight from this click, so the browser lets its pop-up open. */
function onAppleSignIn() {
  const busy = appleBusyText();
  if (busy) return showAppleError(busy);
  if (app.appleSignInOpen) return showAppleError(APPLE_SIGN_IN_OPEN);
  const pending = authorizeAppleMusic();
  app.appleSignInOpen = true;
  const gen = app.importGen;
  el.appleStatus.textContent = '';
  showAppleStep(appleEls, 'waiting', 'Waiting for Apple’s sign-in window…');
  pending.then(
    (userToken) => {
      app.appleSignInOpen = false;
      if (gen !== app.importGen || app.importing || app.playlistBusy) {
        // forgotten or busy meanwhile: the visitor did sign in, so the token stays in memory, but no work starts
        showAppleStep(appleEls, appleStep(), appleStepNote());
        return;
      }
      setApplePanel(false);
      runAppleImport(userToken);
    },
    (err) => {
      app.appleSignInOpen = false;
      clearMusicKitStorage(); // MusicKit may have stored something before failing
      showAppleError(appleFailure(err).text);
      el.appleSignIn.focus();
    }
  );
}

async function runAppleImport(userToken) {
  const gen = app.importGen;
  setImporting(true);
  ensureSimilarity();
  renderPool();
  setImportStatus('Connecting to Apple Music…');
  el.poolHeading.focus(); // the panel that started this is now hidden
  let result = null;
  let failure = null;
  let settled = false; // a progress report arriving after the import ended must not replace its outcome
  try {
    result = await appleMusicSource.fetchArtists(userToken, (p) => {
      if (!settled && gen === app.importGen) setImportStatus(appleProgressText(p), p.total ? p : undefined);
    });
  } catch (err) {
    failure = err;
  } finally {
    settled = true;
  }
  // Finished or failed: MusicKit's keys are gone from storage again; a token Apple refused is dropped.
  clearMusicKitStorage();
  if (appleTokenRefused(failure)) await signOutAppleMusic();
  setImporting(false);
  if (gen !== app.importGen) return renderPool(); // forgotten or removed while it ran: keep nothing
  if (failure || !app.lineup) {
    log.error('Apple Music import failed:', failure?.message);
    renderPool();
    const f = appleFailure(failure);
    setImportStatus(f.text, undefined, f.reconnect ? { action: { label: 'Sign in again', onClick: () => openAppleIntro({ focus: true }) } } : {});
    return;
  }
  const { items, byId } = keepLineupIds(result.items, app.lineup, 'appleMusic');
  setPool(addBatch(clearSource(app.pool, APPLE), APPLE, items));
  const count = libraryCount(app.pool, APPLE);
  const poolFull = app.pool.entries.length >= MAX_POOL_ENTRIES && count < items.length;
  const followed = count ? followImport(APPLE) : '';
  setImportStatus(appleImportSummary({ count, read: result.read, byId, capped: result.capped, poolFull, cap: APPLE_ARTIST_CAP }) + followed);
}

/** "Refresh from Apple Music": reuse this visit's sign-in, else ask to sign in; or say why that cannot happen now. */
function refreshApple() {
  if (app.importing) return;
  if (!appleMusicSource.isAvailable()) {
    setImportStatus(APPLE_UNAVAILABLE_NOTE);
    return;
  }
  if (hasAppleSignIn()) {
    const busy = appleBusyText();
    if (busy) return setImportStatus(busy);
    setApplePanel(false);
    runAppleImport(appleUserToken());
    return;
  }
  openAppleIntro({ note: APPLE_REFRESH_NOTE, focus: true });
}

// --- playlist ------------------------------------------------------------------------------------

/** The Treefort picks in page order (matches, then recommendations), as the playlist engine wants them; capped at 100. */
const currentPlan = () => playlistPlan(app.results ?? {}, app.lineup);

/** The shipped Client ID, else a valid Client ID this device already has, or null. */
const savedClientId = () => {
  const id = SHARED_CLIENT_ID ?? store.loadClientId() ?? ENV_CLIENT_ID;
  return isValidClientId(id) ? id : null;
};

const playlistIntroOpen = () => !el.playlistPanel.hidden && !el.playlistIntro.hidden && !app.playlistBusy;

/** Show or hide the panel, keeping the button's aria-expanded in sync. The pool section must be visible to show it. */
function setPlaylistPanel(open) {
  el.playlistBtn.setAttribute('aria-expanded', String(open));
  el.playlistPanel.hidden = !open;
  if (open) el.pool.hidden = false;
}

function closePlaylistPanel() {
  setPlaylistPanel(false);
  renderPool();
}

/** Re-render the intro's numbers and button from the current results; returns whether a playlist login is in memory. */
function renderIntroNumbers() {
  const tokenReady = hasScopes(PLAYLIST_SCOPE);
  const intro = playlistIntro(currentPlan(), { tokenReady, madeBefore: app.playlistMade });
  renderPlaylistIntro({ summary: el.playlistSummary, notes: el.playlistNotes, details: el.playlistDetails, button: el.playlistContinue }, intro);
  return tokenReady;
}

/** Results changed while the intro is showing: update its numbers without moving focus. */
function refreshPlaylistIntro() {
  if (playlistIntroOpen()) renderIntroNumbers();
}

/** The Client ID area: nothing when a playlist login is in memory, a "saved" line when one is stored, else the fields. */
function showPlaylistClient({ tokenReady, fields = false }) {
  if (SHARED) return; // the page has no Client ID area
  const saved = savedClientId();
  const showFields = !tokenReady && (fields || !saved);
  el.playlistClientSaved.hidden = tokenReady || showFields;
  el.playlistClientFields.hidden = !showFields;
  if (showFields && !el.playlistClientId.value) el.playlistClientId.value = saved ?? '';
}

/** Open the panel on its intro (what will happen and what Spotify will ask). */
function openPlaylistIntro({ focus = true } = {}) {
  setPlaylistPanel(true);
  el.playlistIntro.hidden = false;
  el.playlistProgress.hidden = true;
  clear(el.playlistProgress);
  el.playlistResult.hidden = true;
  el.playlistDone.hidden = true;
  clear(el.playlistResult);
  app.playlistVm = null;
  el.playlistError.textContent = '';
  const tokenReady = renderIntroNumbers();
  showPlaylistClient({ tokenReady });
  if (focus) el.playlistHeading.focus();
}

function onPlaylistButton() {
  if (app.playlistBusy || app.importing || !app.lineup) return;
  if (playlistIntroOpen()) closePlaylistPanel();
  else openPlaylistIntro({ focus: true });
}

/** A login for a playlist failed on /callback: show the message in the playlist panel. */
function showPlaylistError(message) {
  openPlaylistIntro({ focus: false });
  el.playlistError.textContent = message;
  el.playlistError.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
}

async function onPlaylistSubmit(e) {
  e.preventDefault();
  if (app.playlistBusy) return;
  if (app.importing) {
    el.playlistError.textContent = 'Your Spotify library is being read. Wait for it to finish, then make the playlist.';
    return;
  }
  el.playlistError.textContent = '';
  if (!SHARED) el.playlistClientIdError.textContent = '';
  const plan = currentPlan();
  if (!plan.artists.length) {
    renderIntroNumbers();
    return;
  }
  if (hasScopes(PLAYLIST_SCOPE)) {
    runPlaylist();
    return;
  }
  let id;
  if (!SHARED && !el.playlistClientFields.hidden) {
    id = el.playlistClientId.value.trim() || ENV_CLIENT_ID || '';
    if (!isValidClientId(id)) {
      el.playlistClientIdError.textContent = id ? 'That does not look like a Client ID. It is 32 letters and numbers (not the Client Secret).' : 'Paste your Client ID first.';
      el.playlistClientId.setAttribute('aria-invalid', 'true');
      el.playlistClientId.focus();
      return;
    }
    el.playlistClientId.removeAttribute('aria-invalid');
    // An unchanged Client ID stays where it was kept: the ticked-by-default checkbox must not quietly move a
    // tab-only ID into localStorage.
    if (id !== savedClientId()) store.saveClientId(id, { remember: el.playlistRemember.checked });
  } else {
    id = savedClientId();
    if (!id) {
      showPlaylistClient({ tokenReady: false, fields: true });
      el.playlistClientId.focus();
      return;
    }
  }
  store.savePool(app.pool); // make sure the picks survive the round trip
  if (!cryptoAvailable()) {
    el.playlistError.textContent = new CryptoNotSupportedError().message;
    return;
  }
  const label = el.playlistContinue.textContent;
  el.playlistContinue.disabled = true;
  el.playlistContinue.textContent = 'Connecting…';
  try {
    await startAuth(id, 'playlist'); // navigates away
  } catch (err) {
    log.error('Could not start the Spotify login:', err.message);
    el.playlistContinue.disabled = false;
    el.playlistContinue.textContent = label;
    el.playlistError.textContent = err.message;
  }
}

/** Show the panel in progress mode (intro and outcome hidden). */
function showPlaylistProgress(text) {
  setPlaylistPanel(true);
  el.playlistIntro.hidden = true;
  el.playlistResult.hidden = true;
  el.playlistDone.hidden = true;
  clear(el.playlistResult);
  app.playlistVm = null;
  renderPlaylistProgress(el.playlistProgress, text);
  el.playlistPanel.scrollIntoView({ block: 'start', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
}

function showPlaylistFailure(err) {
  const vm = playlistFailure(err, { shared: SHARED });
  const heading = renderPlaylistFailure(el.playlistResult, vm);
  el.playlistDone.hidden = false;
  announce(el.announcer, vm.announce);
  heading.focus();
}

/** Leaving the page while a playlist is being made would lose the outcome, and the playlist may already exist. */
const warnBeforeLeaving = (e) => {
  e.preventDefault();
  e.returnValue = '';
};

/**
 * While a playlist is being made nothing may start a second one, send the visitor to Spotify or clear the login:
 * the two playlist buttons and both "Forget my data" buttons are disabled, and leaving the page asks first.
 */
function setPlaylistBusy(busy) {
  app.playlistBusy = busy;
  renderPool(); // the library chips cannot be removed or refreshed meanwhile
  for (const b of [el.playlistBtn, el.playlistContinue, el.applePlaylistBtn, el.applePlaylistContinue, el.applePlaylistSignIn]) b.disabled = busy || app.importing;
  for (const b of [el.forgetBtn, el.forgetFooter]) b.disabled = busy;
  if (busy) window.addEventListener('beforeunload', warnBeforeLeaving);
  else window.removeEventListener('beforeunload', warnBeforeLeaving);
}

/**
 * The work of one run: what the picks need, the plan, then the lookups and the two writes.
 * @returns {Promise<{ result: object, beyondCap: number }|{ failure: { kind: string } }|{ nothing: true }>} rejects as createPlaylist does
 */
async function makePlaylist(onProgress) {
  if (!hasScopes(PLAYLIST_SCOPE)) return { failure: { kind: 'scope' } };
  // Recommendations need the similarity index: without it the playlist would hold the matches only.
  const sim = await ensureSimilarity();
  if (!sim) return { failure: { kind: 'data' } };
  recompute({ announceChange: false });
  const plan = currentPlan();
  if (!plan.artists.length) return { nothing: true };
  const result = await createPlaylist({ api: createApi({ token: getAccessToken() }), plan, year: YEAR, now: new Date(), onProgress });
  return { result, beyondCap: plan.beyondCap };
}

/**
 * Make the playlist with the playlist login in memory: straight after the login on /callback, or from the panel
 * when the token is still there. Never two at once: the busy flag is set before the first await.
 */
async function runPlaylist() {
  if (app.playlistBusy || app.importing) return;
  setPlaylistBusy(true); // first, before any await
  const starting = playlistProgressText({});
  showPlaylistProgress(starting);
  announce(el.announcer, starting);
  el.playlistHeading.focus({ preventScroll: true }); // the control that started this is now hidden
  let phase = null;
  const onProgress = (p) => {
    const text = playlistProgressText(p);
    renderPlaylistProgress(el.playlistProgress, text, p);
    if (p?.phase !== phase) { // speak phase changes only, not every artist
      phase = p?.phase;
      announce(el.announcer, text);
    }
  };
  let outcome;
  try {
    outcome = await makePlaylist(onProgress);
  } catch (err) {
    log.error('Playlist failed:', err?.message);
    if (loginIsDead(err?.kind)) clearAuth(); // the next attempt goes through a login and shows the Client ID area
    outcome = { failure: err };
  }
  setPlaylistBusy(false);
  el.playlistProgress.hidden = true;
  clear(el.playlistProgress);
  // Rendering is outside the try: a display error must never be reported as "nothing was created".
  if (outcome.nothing) {
    openPlaylistIntro({ focus: true }); // it explains why there is nothing to make
    return;
  }
  if (outcome.failure) {
    showPlaylistFailure(outcome.failure);
    return;
  }
  const vm = playlistOutcome(outcome.result, { beyondCap: outcome.beyondCap, shared: SHARED });
  if (loginIsDead(outcome.result?.error?.cause)) clearAuth(); // adding stopped on a 401/403: this token cannot go on
  if (vm.status !== 'empty') app.playlistMade = true; // made, or may have been
  app.playlistVm = vm;
  const heading = renderPlaylistOutcome(el.playlistResult, vm, { lineup: app.lineup, service: app.service });
  el.playlistDone.hidden = false;
  announce(el.announcer, vm.announce);
  heading.focus();
}

// --- Apple Music playlist ------------------------------------------------------------------------
// "Make an Apple Music playlist" (in My artists), offered only with an Apple Music library connected and no Spotify
// library in the pool, and, unless APPLE_PLAYLIST_PUBLIC is turned off (then only on a page opened with ?appleplaylist=1). Like the
// import it needs its own two clicks (Continue loads MusicKit, "Sign in to Apple Music" opens the pop-up), keeps the Music
// User Token in memory for the page visit (shared with the import, so a visitor who is signed in skips the sign-in) and
// ends it only when Apple refuses it. Nothing about the playlist is stored; whether one was made in this visit is kept in
// memory only.

const applePlaylistEls = { continueBtn: el.applePlaylistContinue, signInBtn: el.applePlaylistSignIn, note: el.applePlaylistNote };
const APPLE_SIGN_IN_OPEN = 'Apple’s sign-in window is already open. Finish there first.';

/** Whether the button is shown now (the one tested rule, applePlaylistOffered, with this page's facts). */
function applePlaylistIsOffered() {
  return applePlaylistOffered({
    appleCount: libraryCount(app.pool, APPLE),
    spotifyCount: libraryCount(app.pool, SPOTIFY),
    importAvailable: appleMusicSource.isAvailable(),
    open: applePlaylistOpen({ isPublic: APPLE_PLAYLIST_PUBLIC, requested: applePlaylistPreviewRequested(window.location.search) }),
    sharedView: !el.sharedView.hidden,
  });
}

const currentApplePlan = () => applePlaylistPlan(app.results ?? {}, app.lineup);

function setApplePlaylistPanel(open) {
  if (!open) app.applePlaylistGen++; // a pending sign-in must not start a run the visitor cancelled
  el.applePlaylistBtn.setAttribute('aria-expanded', String(open));
  el.applePlaylistPanel.hidden = !open;
  if (open) el.pool.hidden = false;
}

function closeApplePlaylistPanel() {
  setApplePlaylistPanel(false);
  renderPool();
}

/** Why nothing may start now, or ''. Checked on every click: the developer token can run out while the page is open. */
const applePlaylistBlock = () =>
  !applePlaylistIsOffered()
    ? APPLE_PLAYLIST_NOT_OFFERED
    : app.appleSignInOpen
    ? APPLE_SIGN_IN_OPEN
    : appleStartBlock({ available: appleMusicSource.isAvailable(), playlistBusy: app.playlistBusy, importing: app.importing });

function renderAppleIntroNumbers(note = '') {
  const intro = applePlaylistIntro(currentApplePlan(), { madeBefore: app.applePlaylistMade });
  renderPlaylistIntro({ summary: el.applePlaylistSummary, notes: el.applePlaylistNotes, details: el.applePlaylistDetails, button: el.applePlaylistContinue }, intro);
  showAppleStep(applePlaylistEls, appleStep(), note || appleStepNote());
}

/** Open the panel on its intro (what will happen). */
function openApplePlaylistIntro({ focus = true } = {}) {
  setApplePlaylistPanel(true);
  el.applePlaylistIntro.hidden = false;
  el.applePlaylistProgress.hidden = true;
  clear(el.applePlaylistProgress);
  el.applePlaylistResult.hidden = true;
  el.applePlaylistDone.hidden = true;
  clear(el.applePlaylistResult);
  app.applePlaylistVm = null;
  el.applePlaylistError.textContent = '';
  renderAppleIntroNumbers();
  if (focus) el.applePlaylistHeading.focus();
}

function onApplePlaylistButton() {
  if (app.playlistBusy || app.importing || !app.lineup) return;
  const introShowing = !el.applePlaylistPanel.hidden && !el.applePlaylistIntro.hidden;
  if (introShowing) closeApplePlaylistPanel();
  else openApplePlaylistIntro({ focus: true });
}

function showApplePlaylistError(message) {
  setApplePlaylistPanel(true);
  renderAppleIntroNumbers();
  el.applePlaylistError.textContent = message;
  el.applePlaylistError.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
}

/** Continue: load and configure MusicKit, then offer the sign-in button (the pop-up needs a click of its own). */
async function onApplePlaylistContinue() {
  el.applePlaylistError.textContent = '';
  const busy = applePlaylistBlock();
  if (busy) return showApplePlaylistError(busy);
  if (!currentApplePlan().artists.length) return renderAppleIntroNumbers();
  if (hasAppleSignIn()) { // already signed in on this page: straight to the work
    runApplePlaylist(appleUserToken());
    return;
  }
  showAppleStep(applePlaylistEls, 'loading', APPLE_LOADING_NOTE);
  try {
    await prepareMusicKit(appleMusicSource.developerToken());
  } catch (err) {
    log.error('Could not load Apple’s sign-in:', err?.message);
    showApplePlaylistError(applePlaylistFailure(err).text);
    el.applePlaylistContinue.focus();
    return;
  }
  showAppleStep(applePlaylistEls, 'ready', APPLE_READY_NOTE);
  el.applePlaylistSignIn.focus();
}

/** "Sign in to Apple Music": authorize() runs first, straight from this click, so the browser lets its pop-up open. */
function onApplePlaylistSignIn() {
  const busy = applePlaylistBlock();
  if (busy) return showApplePlaylistError(busy);
  if (!currentApplePlan().artists.length) return renderAppleIntroNumbers();
  const pending = authorizeAppleMusic();
  app.appleSignInOpen = true;
  const gen = app.importGen;
  const panelGen = app.applePlaylistGen;
  el.applePlaylistError.textContent = '';
  showAppleStep(applePlaylistEls, 'waiting', 'Waiting for Apple’s sign-in window…');
  pending.then(
    (userToken) => {
      app.appleSignInOpen = false;
      if (panelGen !== app.applePlaylistGen || gen !== app.importGen || app.importing || app.playlistBusy || !applePlaylistIsOffered()) {
        // cancelled, forgotten, busy or no longer offered meanwhile: the token stays in memory (the visitor did sign in), no work starts
        if (!el.applePlaylistPanel.hidden) renderAppleIntroNumbers();
        return;
      }
      runApplePlaylist(userToken);
    },
    (err) => {
      app.appleSignInOpen = false;
      clearMusicKitStorage(); // MusicKit may have stored something before failing
      showApplePlaylistError(applePlaylistFailure(err).text);
      el.applePlaylistSignIn.focus();
    }
  );
}

/** The work of one run. @returns {Promise<{ result: object, beyondCap: number }|{ failure: { kind: string } }|{ nothing: true }>} rejects as createApplePlaylist does */
async function makeApplePlaylist(userToken, onProgress) {
  const sim = await ensureSimilarity();
  if (!sim) return { failure: { kind: 'data' } };
  recompute({ announceChange: false });
  const plan = currentApplePlan();
  if (!plan.artists.length) return { nothing: true };
  const api = createAppleApi({ developerToken: appleMusicSource.developerToken(), userToken });
  const result = await createApplePlaylist({ api, plan, year: YEAR, now: new Date(), onProgress });
  return { result, beyondCap: plan.beyondCap };
}

/** Make the playlist with the Music User Token from the sign-in. Never two at once: the busy flag is set before the first await. */
async function runApplePlaylist(userToken) {
  if (app.playlistBusy || app.importing) return;
  if (!applePlaylistIsOffered()) return; // a Spotify library may have arrived since the button was pressed
  setPlaylistBusy(true); // first, before any await
  let outcome;
  try {
    // Inside the try: if the display code throws, the busy flag is still cleared and MusicKit's keys still removed.
    const starting = applePlaylistProgressText({});
    setApplePlaylistPanel(true);
    el.applePlaylistIntro.hidden = true;
    el.applePlaylistResult.hidden = true;
    el.applePlaylistDone.hidden = true;
    clear(el.applePlaylistResult);
    app.applePlaylistVm = null;
    renderPlaylistProgress(el.applePlaylistProgress, starting);
    el.applePlaylistPanel.scrollIntoView({ block: 'start', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    announce(el.announcer, starting);
    el.applePlaylistHeading.focus({ preventScroll: true });
    let phase = null;
    const onProgress = (p) => {
      const text = applePlaylistProgressText(p);
      renderPlaylistProgress(el.applePlaylistProgress, text, p);
      if (p?.phase !== phase) { // speak phase changes only, not every artist
        phase = p?.phase;
        announce(el.announcer, text);
      }
    };
    outcome = await makeApplePlaylist(userToken, onProgress);
  } catch (err) {
    log.error('Apple Music playlist failed:', err?.message);
    outcome = { failure: err };
  } finally {
    clearMusicKitStorage(); // whatever happened, nothing MusicKit wrote stays in storage
    if (appleTokenRefused(outcome?.failure)) await signOutAppleMusic(); // Apple refused the token: the next try signs in again
  }
  setPlaylistBusy(false);
  el.applePlaylistProgress.hidden = true;
  clear(el.applePlaylistProgress);
  // Rendering is outside the try: a display error must never be reported as "nothing was created".
  if (outcome.nothing) {
    openApplePlaylistIntro({ focus: true }); // it explains why there is nothing to make
    return;
  }
  if (outcome.failure) {
    const vm = applePlaylistFailure(outcome.failure);
    const heading = renderPlaylistFailure(el.applePlaylistResult, vm);
    el.applePlaylistDone.hidden = false;
    announce(el.announcer, vm.announce);
    heading.focus();
    return;
  }
  const vm = applePlaylistOutcome(outcome.result, { beyondCap: outcome.beyondCap });
  if (vm.status !== 'empty') app.applePlaylistMade = true; // made, or may have been
  app.applePlaylistVm = vm;
  const heading = renderPlaylistOutcome(el.applePlaylistResult, vm, { lineup: app.lineup, service: 'appleMusic' }); // Apple Music links, whatever "I listen on" says
  el.applePlaylistDone.hidden = false;
  announce(el.announcer, vm.announce);
  heading.focus();
}

// --- share ---------------------------------------------------------------------------------------

function onShare() {
  const picks = app.results ? sharePicks(app.results.matches, app.results.recommendations) : [];
  el.shareOutput.hidden = false;
  if (!picks.length) {
    el.shareUrl.value = '';
    el.shareConfirm.textContent = 'Nothing to share yet. Add artists until something appears in your lists.';
    return;
  }
  copyShareLink(shareUrl(window.location.origin, YEAR, picks), { output: el.shareOutput, field: el.shareUrl, confirm: el.shareConfirm });
}

function renderShared() {
  const shared = sharedFromHash(window.location.hash, app.lineup);
  if (!shared) return false;
  clear(el.sharedList);
  for (const artist of shared.artists) {
    el.sharedList.append(artistRow({ artist, lineup: app.lineup, service: app.service, idBase: `shared-${artist.n}`, expanded: app.expanded }));
  }
  return true;
}

/** Show the shared view if the hash holds a valid share; returns whether it did. Invalid fragments are ignored. */
function showSharedIfAny() {
  if (!app.lineup || !renderShared()) return false;
  el.sharedView.hidden = false;
  el.finderView.hidden = true;
  return true;
}

function showNormal({ focus = false } = {}) {
  const wasShared = !el.sharedView.hidden;
  el.sharedView.hidden = true;
  el.finderView.hidden = false;
  if (wasShared && app.lineup) {
    if (app.pool.entries.length) ensureSimilarity();
    recompute({ announceChange: false });
  }
  if (focus) el.input.focus();
}

// --- forget --------------------------------------------------------------------------------------

/**
 * Start taking back the app's access at Google. The token is captured and cleared at once; the answer is awaited
 * by nobody's data removal. Resolves to the sentence to show, or '' (never rejects).
 * @returns {Promise<string>}
 */
function revokeYouTube() {
  return youtubeSource.revoke().then(youtubeRevokeNote, () => '');
}

/** Close both playlist panels and drop everything on show or remembered about playlists made in this visit. */
function resetPlaylistPanels() {
  setPlaylistPanel(false);
  el.playlistIntro.hidden = false;
  clear(el.playlistProgress);
  el.playlistProgress.hidden = true;
  clear(el.playlistResult);
  el.playlistResult.hidden = true;
  el.playlistDone.hidden = true;
  app.playlistVm = null;
  if (!SHARED) {
    el.playlistClientId.value = '';
    el.playlistClientId.removeAttribute('aria-invalid');
    el.playlistClientIdError.textContent = '';
    el.playlistRemember.checked = true;
  }
  el.playlistError.textContent = '';
  app.playlistMade = false;
  setApplePlaylistPanel(false); // also drops any pending Apple playlist sign-in
  el.applePlaylistIntro.hidden = false;
  clear(el.applePlaylistProgress);
  el.applePlaylistProgress.hidden = true;
  clear(el.applePlaylistResult);
  el.applePlaylistResult.hidden = true;
  el.applePlaylistDone.hidden = true;
  el.applePlaylistError.textContent = '';
  app.applePlaylistVm = null;
  app.applePlaylistMade = false;
}

function forgetEverything() {
  if (app.playlistBusy) return; // the buttons are disabled meanwhile: clearing the login would not stop the playlist
  resetPlaylistPanels();
  app.importGen++; // an import still running is discarded when it ends
  const revoked = revokeYouTube(); // before the token is dropped below; best effort
  signOutAppleMusic(); // MusicKit's own storage keys too; never loads MusicKit
  store.forgetAll();
  clearAuth();
  app.service = DEFAULT_SERVICE;
  app.expanded.clear();
  app.genreSelected.clear();
  if (!SHARED) {
    el.clientId.value = '';
    el.clientId.removeAttribute('aria-invalid');
    el.clientIdError.textContent = '';
    el.remember.checked = true;
  }
  el.importStatus.hidden = true;
  el.shareOutput.hidden = true;
  el.spotifyStatus.textContent = '';
  youtubeSource.disconnect();
  app.youtubePlaylists = [];
  setYouTubePanel(false);
  el.youtubeIntro.hidden = false;
  el.youtubeChooser.hidden = true;
  clear(el.youtubeOptions);
  el.youtubeNote.textContent = '';
  el.youtubeStatus.textContent = '';
  resetYouTubeContinue();
  setApplePanel(false);
  el.appleStatus.textContent = '';
  showAppleStep(appleEls, musicKitReady() ? 'ready' : 'intro');
  combobox.clearInput();
  renderServices();
  if (!el.genrePanel.hidden) renderGenrePanel(genreArgs());
  if (window.location.hash) window.history.replaceState(null, document.title, window.location.pathname);
  showNormal();
  setPool(emptyPool(), { save: false, announceChange: false });
  const doneText = 'Done. Everything this site remembered on this device has been cleared. Nothing in your music accounts was deleted or changed.';
  showMessage(doneText);
  revoked.then((note) => {
    if (note && el.message.textContent === doneText) showMessage(`${doneText} ${note}`);
  });
  el.input.focus();
}

// --- combobox ------------------------------------------------------------------------------------

const combobox = createCombobox({
  input: el.input,
  listbox: el.listbox,
  countEl: el.count,
  getSuggestions: (q) => (app.lineup ? suggestions(q, app.lineup, app.similarity) : []),
  renderOption: (s) => [h('span', { className: 'option-name', text: s.name }), s.kind === 'lineup' ? h('span', { className: 'option-tag', text: 'Playing Treefort' }) : null].filter(Boolean),
  onSelect: (s) => addAndReport(addSuggestion(app.pool, s)),
  onSubmit: async (text, hasSuggestions) => {
    if (!app.lineup) return;
    let r = resolveName(text, app.lineup, app.similarity);
    if (r.kind === 'pending') {
      await ensureSimilarity();
      r = resolveName(text, app.lineup, app.similarity);
    }
    if (r.kind === 'lineup' || r.kind === 'outside') addAndReport(addByName(app.pool, text, app.lineup, app.similarity));
    else if (r.kind === 'unknown' && hasSuggestions) showMessage('Choose one of the suggestions with the arrow keys or by tapping it.');
    else if (r.kind === 'unknown') showNoData(text);
  },
  onFirstInteraction: () => ensureSimilarity(),
  onInput: () => showMessage(''),
});

// --- bootstrap -----------------------------------------------------------------------------------

function wireStaticControls() {
  el.spotifyToggle.addEventListener('click', () => {
    const open = el.spotifyToggle.getAttribute('aria-expanded') !== 'true';
    if (open) openSpotifyPanel({ focus: true });
    else togglePanel(el.spotifyToggle, el.spotifyPanel, false);
  });
  el.genreToggle.addEventListener('click', () => {
    if (el.genreToggle.getAttribute('aria-expanded') === 'true') togglePanel(el.genreToggle, el.genrePanel, false);
    else openGenrePanel({ focus: true });
  });
  el.spotifyForm.addEventListener('submit', onSpotifySubmit);
  if (spotifyConnectionOffered()) el.spotifyToggle.hidden = false;
  if (youtubeSource.isAvailable()) {
    el.youtubeToggle.hidden = false;
    el.youtubeToggle.addEventListener('click', () => {
      if (el.youtubeToggle.getAttribute('aria-expanded') === 'true') setYouTubePanel(false);
      else if (youtubeSource.isConnected()) openYouTubeChooser();
      else openYouTubeIntro({ focus: true });
    });
    el.youtubeContinue.addEventListener('click', connectYouTube);
    for (const b of [el.youtubeCancel, el.youtubeChooserCancel]) {
      b.addEventListener('click', () => {
        setYouTubePanel(false);
        el.youtubeToggle.focus();
      });
    }
    el.youtubeChooser.addEventListener('submit', onYouTubeImport);
  }
  if (appleMusicSource.isAvailable()) {
    el.appleToggle.hidden = false;
    el.appleToggle.addEventListener('click', () => {
      if (el.appleToggle.getAttribute('aria-expanded') === 'true') setApplePanel(false);
      else openAppleIntro({ focus: true });
    });
    el.appleContinue.addEventListener('click', onAppleContinue);
    el.appleSignIn.addEventListener('click', onAppleSignIn);
    el.appleCancel.addEventListener('click', () => {
      setApplePanel(false);
      el.appleToggle.focus();
    });
    el.applePlaylistBtn.addEventListener('click', onApplePlaylistButton);
    el.applePlaylistContinue.addEventListener('click', onApplePlaylistContinue);
    el.applePlaylistSignIn.addEventListener('click', onApplePlaylistSignIn);
    for (const b of [el.applePlaylistCancel, el.applePlaylistClose]) {
      b.addEventListener('click', () => {
        closeApplePlaylistPanel();
        el.applePlaylistBtn.focus();
      });
    }
  }
  el.poolAdd.addEventListener('click', () => {
    el.input.focus();
    el.input.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  });
  el.shareBtn.addEventListener('click', onShare);
  el.playlistBtn.addEventListener('click', onPlaylistButton);
  el.playlistForm.addEventListener('submit', onPlaylistSubmit);
  for (const b of [el.playlistCancel, el.playlistClose]) {
    b.addEventListener('click', () => {
      closePlaylistPanel();
      el.playlistBtn.focus();
    });
  }
  el.playlistClientChange?.addEventListener('click', () => {
    showPlaylistClient({ tokenReady: false, fields: true });
    el.playlistClientId.focus();
  });
  el.forgetBtn.addEventListener('click', forgetEverything);
  el.forgetFooter.addEventListener('click', forgetEverything);
  // Back from Spotify's login screen without logging in: the browser may restore this page as it was left, with the
  // button that started the login still disabled.
  window.addEventListener('pageshow', (e) => {
    if (!e.persisted) return;
    el.connectBtn.disabled = false;
    el.connectBtn.textContent = CONNECT_LABEL;
    resetYouTubeContinue();
    if (!app.playlistBusy) {
      el.playlistContinue.disabled = false;
      el.playlistContinue.textContent = playlistIntro(currentPlan(), { tokenReady: hasScopes(PLAYLIST_SCOPE) }).buttonText;
    }
  });
  el.findOwn.addEventListener('click', () => {
    window.history.replaceState(null, document.title, window.location.pathname);
    showNormal({ focus: true });
  });
  window.addEventListener('hashchange', () => {
    if (showSharedIfAny()) {
      window.scrollTo(0, 0);
      $('shared-heading').focus();
    } else showNormal();
  });
}

async function loadData() {
  renderResults(el.resultsBody, { status: 'loading' });
  try {
    app.lineup = prepareLineup(await loadLineup());
    log.info(`Lineup: ${app.lineup.artists.length} artists, updated ${app.lineup.lastUpdated}`);
  } catch (err) {
    log.error('Lineup load failed:', err.message);
    renderResults(el.resultsBody, {
      status: 'error',
      error: "We couldn't load the Treefort lineup. Check your connection and try again.",
      onRetry: () => start(),
    });
    return false;
  }
  if (app.lineup.lastUpdated) el.lineupDate.textContent = `Lineup data last updated: ${formatDate(app.lineup.lastUpdated)}.`;
  return true;
}

async function start() {
  if (!(await loadData())) return;
  renderExamples();
  renderPool();
  // IS_CALLBACK is read at startup: a YouTube answer has already been cleaned from the address bar by now.
  const isCallback = IS_CALLBACK;
  if (!isCallback && showSharedIfAny()) return;
  if (app.pool.entries.length) ensureSimilarity();
  recompute({ announceChange: false });
  if (saved.expired || saved.spotifyExpired) {
    showMessage([saved.expired && YOUTUBE_EXPIRED_NOTICE, saved.spotifyExpired && SPOTIFY_EXPIRED_NOTICE].filter(Boolean).join(' '));
  }
  if (!isCallback) return;
  if (!YOUTUBE_ANSWERED) {
    await handleCallback();
    return;
  }
  const answer = youtubeCallback;
  youtubeCallback = null; // handled once
  if (answer) await handleYouTubeCallback(answer);
}

wireStaticControls();
renderServices();
renderPool();
start();
