# Fortcast

[![CI](https://github.com/commitconfirm/fortcast/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/commitconfirm/fortcast/actions/workflows/ci.yml)

<p align="center">
  <img src="public/fortcast-lockup.svg" alt="Fortcast" width="200">
</p>

<p align="center">
  <strong>Who should you see at Treefort 2027?</strong>
</p>

<p align="center">
  <a href="https://fortcast.app">fortcast.app</a> · <a href="https://fortcast.app/lineup">Full Lineup</a> · <a href="https://fortcast.app/faq">FAQ</a> · <a href="https://fortcast.app/privacy">Privacy Policy</a>
</p>

---

## What Is This?

Fortcast (https://fortcast.app) helps you find your acts at [Treefort Music Fest](https://treefortmusicfest.com/) 2027 (March 31 – April 4, Boise, Idaho). Type a few artists you like, no account needed, and it lists who you already like that is playing and recommends other acts on the lineup that sound like them, with a reason for each and a link to listen on Spotify, Apple Music, YouTube Music, Tidal or Bandcamp. If you want, connect your Spotify, YouTube Music or Apple Music library to add all your artists at once.

## Privacy First

All processing happens **client-side in your browser**. Fortcast has no backend, no database, no cookies, and no advertising or cross-site tracking. Anonymous, cookieless page-visit counts are collected with Cloudflare Web Analytics. What Fortcast reads from Spotify, YouTube and Apple Music never leaves your device; it changes nothing in any of these accounts, except to make one new playlist (in Spotify or in Apple Music) when you ask for one. The Spotify and Google access tokens are held in memory only, and Fortcast signs out of Apple Music as soon as each Apple Music import ends.

What is remembered, on your device only (`localStorage`): the artists you added and which listening service you chose. Artists from YouTube Music are kept with the time of the import and removed after 30 days, as YouTube's rules require; artists from your Spotify library are removed after 30 days too; your YouTube playlists themselves are never stored. Artists from Apple Music are kept like the others (names, and Apple Music ids only for lineup artists). "Forget my data" clears all of it.

## How It Works

1. Type an artist you like (or tap one of the examples)
2. Add a few more; results update as you go
3. Pick where you listen; every row has a listen link and `[+]` for similar acts on the lineup
4. Share your picks with a link, if you like
5. Make a Spotify playlist of your picks, if you like (optional; it asks Spotify for permission to create playlists, and only then)

Recommendations come from [Last.fm](https://www.last.fm/) similar-artist data collected ahead of time for every lineup artist, so the site needs no server.

### Optional: connect Spotify

While Spotify reviews the app (`SPOTIFY_PUBLIC` in `src/spotify.config.js` is `false`), "Connect Spotify" is hidden from ordinary visitors and shows only on a page opened with `?spotify=1`; "Make a Spotify playlist" shows only while a Spotify library is connected. Choose "Connect Spotify" and authorize with Spotify. There is nothing to set up: Fortcast has one Spotify app of its own, whose Client ID ships with the site (`SPOTIFY_CLIENT_ID` in `src/spotify.config.js`; a Client ID is public in this login flow, and there is no client secret). Access is read-only (your Liked Songs, top artists and followed artists); making a playlist asks separately, and only then, for permission to create playlists.

Spotify is still reviewing Fortcast. Until it approves, only a few Spotify accounts can connect; typing your artists always works.

The artists from your Spotify library are kept on your device for at most 30 days. To disconnect, use Remove or "Forget my data", then choose Remove access for Fortcast on the [Apps page of your Spotify account](https://www.spotify.com/account/apps/).

### Optional: connect YouTube Music

Choose "or connect your YouTube Music library" and continue to Google. There is no setup: Fortcast has one Google login of its own. Google asks you to let Fortcast "View your YouTube account"; Fortcast only reads your Liked Music and any of your own playlists you choose, keeps the artists' names, and changes nothing in your YouTube account. The permission lasts an hour and stays in the tab's memory. Only songs on an artist's "Topic" channel name an artist, and a lineup match is made by the artist's YouTube Music id where the lineup data has one, otherwise by name and marked "unconfirmed". One daily allowance of YouTube requests is shared by everyone using Fortcast.

The YouTube Music import uses the YouTube API Services: by using it you agree to the [YouTube Terms of Service](https://www.youtube.com/t/terms); see also the [Google Privacy Policy](https://policies.google.com/privacy). Removing your YouTube Music artists or using "Forget my data" also asks Google to revoke Fortcast's access when the token is still in memory; you can take Fortcast's access back at any time in your [Google Account permissions](https://myaccount.google.com/permissions).

### Optional: connect Apple Music

Choose "Connect Apple Music", press Continue, then "Sign in to Apple Music": Apple shows its own sign-in window in a pop-up (allow pop-ups for the site if your browser asks). You need an Apple Music subscription, and there is no setup. Fortcast reads only the list of artists in your Apple Music library and changes nothing in your Apple Music account unless you ask it to make a playlist, which adds one new playlist and nothing else. Artists that Apple Music links to its catalogue match the lineup by their Apple Music id; the others match by name and are marked "unconfirmed". MusicKit JS, Apple's sign-in script, is loaded from Apple only when you press Continue. It writes the sign-in into the site's storage, so Fortcast removes it at once and keeps the token only in the page's memory until you close or reload the page; Refresh and the playlist reuse it, and Remove or Forget my data ends it.

## Lineup Data

The Treefort lineup is built ahead of time into static JSON from the [official Treefort website](https://treefortmusicfest.com/lineup/), Spotify, [MusicBrainz](https://musicbrainz.org/) and [Last.fm](https://www.last.fm/) (see Updating Lineup Data below). It may not reflect last-minute changes.

You can view the full lineup data, with listen links, tags and which matches are unverified, at [fortcast.app/lineup](https://fortcast.app/lineup).

## Tech Stack

- Vanilla JavaScript
- [Vite](https://vitejs.dev/) build tool
- [Spotify Web API](https://developer.spotify.com/documentation/web-api) with PKCE authentication
- [YouTube Data API](https://developers.google.com/youtube/v3) (read-only) with the OAuth 2.0 implicit flow, for the YouTube Music import; the public Google client id is in `src/youtube.config.js` (empty hides the feature)
- [Apple Music API](https://developer.apple.com/documentation/applemusicapi) and MusicKit JS (read-only, loaded from Apple on request) for the Apple Music import; the developer token is signed at build time (see Development)
- Hosted on [Cloudflare Pages](https://pages.cloudflare.com/)

## Development

```bash
# Clone the repo
git clone https://github.com/commitconfirm/fortcast.git
cd fortcast

# Install dependencies
npm install

# Optional, for testing the Spotify import locally: a Client ID whose app has the
# redirect URI http://127.0.0.1:9090/callback (dev builds only; never used in production)
echo "VITE_SPOTIFY_CLIENT_ID=your_client_id_here" >> .env.local

# Start dev server (runs on port 9090)
npm run dev

# Try the recommendation engine from the command line
npm run try -- "Phoebe Bridgers" "Turnstile"

# Build for production
npm run build

# Run the tests
npm test

# After a build, check dist/ against the CSP and build rules
npm run check:dist
```

#### Apple Music import (optional)

The Apple Music import is off unless the build can sign an Apple Music developer token. Set these in the build environment (Cloudflare Pages build variables for production, `.env.local` locally; see `.env.local.example`):

| Variable | What |
|---|---|
| `APPLE_MUSIC_TEAM_ID` | the Apple Developer Team ID (10 characters) |
| `APPLE_MUSIC_KEY_ID` | the Media Services key's id (10 characters) |
| `APPLE_MUSIC_PRIVATE_KEY` | the key's PEM text (newlines may be written `\n`), or instead: |
| `APPLE_MUSIC_PRIVATE_KEY_PATH` | the path to the `.p8` file (local use; keep it outside the repository and any synced folder) |
| `APPLE_MUSIC_TOKEN_DAYS` | optional: days the token is valid for, default 45, at most 180 |

With all of them, `npm run build` signs a token for https://fortcast.app, and `npm run dev` one for http://127.0.0.1:9090 only; the bundle holds the token, never the key. With none of the first four set, the build prints one notice and the import stays hidden (`APPLE_MUSIC_TOKEN_DAYS` alone changes nothing). With some but not all of them, the build fails and names the missing ones; with values that cannot make a good token it fails too. A weekly workflow (`.github/workflows/redeploy.yml`) calls the Cloudflare Pages deploy hook in the repository secret `CLOUDFLARE_DEPLOY_HOOK`, so the site is rebuilt with a fresh token before the old one expires; without the secret it does nothing.

Every change lands through a pull request. CI runs the tests, build, `npm audit` (high and critical fail) and `check:dist` on each PR; `main` deploys to fortcast.app.

### Updating Lineup Data

The festival year and dates live in one place, `festival.config.js`. The lineup is built in stages; each is incremental and safe to rerun.

```bash
# Everything, in order: lineup source, Spotify, MusicBrainz, Last.fm, build.
# A rerun with nothing new makes four requests to the festival app vendor's API and changes no file.
npm run lineup

# Or one stage at a time
npm run lineup:source       # the lineup: the vendor's documented API (festival id in festival.config.js); falls back to the Treefort page + performer feed
npm run lineup:festival     # fallback only: the festival's own performer feed for links (--refresh re-fetches everyone)
npm run lineup:spotify      # Spotify ids: festival link first, search as the fallback (SPOTIFY_CLIENT_ID + SPOTIFY_CLIENT_SECRET in .env.local, see .env.local.example)
npm run lineup:musicbrainz  # links to other platforms (1 request per second; a first run takes about 7 minutes)
npm run lineup:lastfm       # similar artists and tags (LASTFM_API_KEY in .env.local)
npm run lineup:youtube      # YouTube Music artist ids MusicBrainz lacks (YOUTUBE_API_KEY in .env.local); run by hand for now, not part of `npm run lineup`. A first pass without searches reads each artist's own YouTube playlists (for artists with a festival YouTube link) and accepts a channel titled exactly "<Artist> - Topic" that owns at least two of the tracks; `-- --playlists-only` runs only that pass. At most FORTCAST_YT_SEARCH_BUDGET searches per run (default 85 of the 100 a day); ids are re-checked after 25 days
npm run lineup:build        # outputs and the review and sanity reports; no network
```

What it writes:

| File | What | Edited by |
|---|---|---|
| `data/<year>/state.json` | everything resolved so far | the pipeline |
| `data/<year>/overrides.json` | hand corrections the pipeline always respects | you |
| `data/<year>/review.md` | matches to check, new and removed artists | the build |
| `public/data/<year>/lineup.json`, `similarity.json` | static data the site loads | the build |

To fix a wrong match, add the artist to `overrides.json` (see `docs/ARCHITECTURE.md`) and run `npm run lineup:build`. Raw API answers are cached in `~/.cache/fortcast/`, outside the repository; set `FORTCAST_CACHE_DIR` to put them elsewhere.

### Lineup updates

A scheduled GitHub Actions workflow (`.github/workflows/lineup.yml`) reruns `npm run lineup` twice a day, at 14:17 and 02:43 UTC (about 7:17 am and 7:43 pm Mountain Standard Time, one hour later in daylight time). If the data changed it runs the tests and the build, pushes the branch `lineup-update` (rebuilt from `main` each run) and opens or updates one pull request whose description carries the review report. GitHub holds the checks on a pull request opened by a workflow: on the pull request click "Approve and run", then merge when `check` and `Cloudflare Pages` are green. If nothing changed, nothing is pushed.

It needs three repository secrets (Settings, Secrets and variables, Actions): `SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET` and `LASTFM_API_KEY`. While any is missing the job ends green with a notice and does nothing. To run it by hand: Actions tab, "Lineup update", "Run workflow" (on `main`).

To correct a match, add the artist to `data/<year>/overrides.json` on `main` and merge that; the next run applies it and the pull request updates itself. A failed stage turns the run red and the run summary names the stage and shows the end of its output.

Similar artists, tags and listener counts come from [Last.fm](https://www.last.fm/); links to other platforms come from [MusicBrainz](https://musicbrainz.org/).

## Disclaimer

**This project is not affiliated with, endorsed by, or associated with Treefort Music Fest, Spotify, YouTube or Apple.** This is an independent, open-source community tool built by an enthusiast.

Use at your own risk. No guarantees of accuracy or availability. Lineup data may not reflect the most current information.

## Contributing

Contributions are welcome. If you find an artist missing from the lineup or matched incorrectly, open an issue. If you want to add a feature, check the issues or open a discussion first.

## Security

Found a security problem? Please report it privately; see [SECURITY.md](SECURITY.md). Do not open a public issue for it.

## Built With

This project was built with [Claude Code](https://claude.ai/code) by Anthropic.

## Contributors

- [commitconfirm LLC](https://commitconfirm.com) — publisher, creator and maintainer
- [Claude Code](https://claude.ai/code) — AI pair programmer

## License

MIT — see [LICENSE](LICENSE) for details.

---

<p align="center">
  Published by <a href="https://commitconfirm.com">commitconfirm</a>
</p>