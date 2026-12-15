// Build-time page variants for the two Spotify modes (src/core/spotify-client.js): 'own' (each visitor brings a
// Client ID) and 'shared' (the site ships one). An HTML page marks the lines that differ with comment markers, each
// alone on its own line:
//
//   <!--spotify:own-->
//   ...lines kept only when each visitor brings their own Client ID...
//   <!--spotify:shared-->
//   ...lines kept only when the site ships one...
//   <!--spotify:end-->
//
// Spaces inside the comment (`<!-- spotify:own -->`) are accepted.
//
// Either branch may be left out. The marker lines are removed whole (indentation and line break included), so in
// 'own' mode the page is byte for byte what it was before the markers were added. Static pages need no script for
// this, which keeps them inside the CSP. Used by vite.config.js (dev server and build) and tested in
// tests/spotify-mode.test.js.

const MARKER_LINE = /^[ \t]*<!--\s*spotify:([a-z]+)\s*-->[ \t]*$/; // spaces inside the comment are allowed
const ANY_MARKER = /<!--\s*spotify:/;

/**
 * @param {string} html
 * @param {'own'|'shared'} mode
 * @returns {string} the page for that mode
 * @throws {Error} for an unknown mode, a marker not alone on its line, a branch opened twice, an end without a branch
 *   or a branch left open
 */
export function applySpotifyMode(html, mode) {
  if (mode !== 'own' && mode !== 'shared') throw new Error(`Unknown Spotify mode: ${String(mode)}`);
  const lines = String(html).split(/(?<=\n)/); // keeps each line's own line break
  const out = [];
  let branch = null; // null outside a block, else 'own' or 'shared'
  let seen = new Set();
  lines.forEach((line, i) => {
    const m = line.replace(/\r?\n$/, '').match(MARKER_LINE);
    if (!m) {
      if (ANY_MARKER.test(line)) throw new Error(`line ${i + 1}: a spotify mode marker must be alone on its line`);
      if (branch === null || branch === mode) out.push(line);
      return;
    }
    const kind = m[1];
    if (kind !== 'own' && kind !== 'shared' && kind !== 'end') throw new Error(`line ${i + 1}: unknown spotify mode marker "${kind}" (use own, shared or end)`);
    if (kind === 'end') {
      if (branch === null) throw new Error(`line ${i + 1}: <!--spotify:end--> without a branch`);
      branch = null;
      seen = new Set();
      return;
    }
    if (seen.has(kind)) throw new Error(`line ${i + 1}: <!--spotify:${kind}--> twice in one block`);
    seen.add(kind);
    branch = kind;
  });
  if (branch !== null) throw new Error('a <!--spotify:…--> block is not closed with <!--spotify:end-->');
  return out.join('');
}
