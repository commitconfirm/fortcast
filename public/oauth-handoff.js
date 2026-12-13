// Runs first in <head>, before any other script (including analytics injected at the edge): a YouTube Music login
// returns its access token in the URL fragment of /callback. This copies a fragment that looks like an OAuth answer
// into memory for src/youtube-auth.js and removes it from the address bar at once. Nothing else. A share link (#s=)
// and a Spotify answer (?code= in the query) are left alone. A classic, same-origin file: the CSP forbids inline code.
(function () {
  try {
    var hash = window.location.hash;
    if (window.location.pathname.replace(/\/$/, '') !== '/callback' || hash.length < 2) return;
    if (new URLSearchParams(window.location.search).has('code')) return;
    var params = new URLSearchParams(hash.slice(1));
    if (!params.has('access_token') && !params.has('error') && !params.has('state')) return;
    window.__fortcastOAuthFragment = hash;
    window.history.replaceState(null, document.title, window.location.pathname + window.location.search);
  } catch (e) {
    // leave the page as it is; src/youtube-auth.js still reads and cleans the fragment
  }
})();
