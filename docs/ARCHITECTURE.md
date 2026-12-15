# Fortcast — Architecture

Fortcast (formerly Spotifort; https://fortcast.app, spotifort.com redirects to it).

Written 2026-11-13 from the measurements in "What the data looks like" below. This file says *how* the system is built and why. Change this file in the same pull request as any change that departs from it.

## Goals

1. A visitor with no account types a few artists and gets ranked Treefort recommendations with reasons.
2. Every library source (typed artists, Spotify, YouTube Music, later Tidal and Apple Music) feeds one artist pool, and results always come from the whole pool.
3. Everything a visitor needs is static JSON generated ahead of time. No visitor data leaves the browser except to the platform they connect.
4. Next year is a config change and a data run.

## What the data looks like (spike, 188 artists, 2026-11-13)

| Finding | Number | Consequence |
|---|---|---|
| Last.fm knows the lineup | 188/188 resolve; 175 have 100+ similar artists; 7 have none (all under 100 listeners) | Last.fm is the similarity source; a tag fallback is still needed for the smallest acts |
| Last.fm autocorrect picks the wrong artist | 3 of 188 (Ratboys, Sunbloc, PLAYDEAD) | Store the resolved name, flag non-cosmetic changes, allow an override |
| Looking up Last.fm by MusicBrainz ID is worse than by name | 28/136 not found; 1 wrong artist | Key Last.fm by name |
| Direct lineup-to-lineup links are sparse | median 3 other lineup artists; 32 artists have none | Lineup-to-lineup similarity needs more than direct links (see Scoring) |
| Outside artists that reach the lineup | 21,384 at limit 250; 11,260 with match ≥ 0.1 (416 KB raw, 143 KB gzip) | A static reverse index is small enough to ship |
| Well-known artists reach the lineup | 25 of 30 tested are in the index; the static index found as many or more lineup hits than a live lookup | The static index is the product; a live lookup adds little |
| Mega-acts with no neighbours on the lineup | Taylor Swift, Metallica, The Beatles, Bad Bunny, Billie Eilish: 0 hits statically and live | Say so honestly; offer tags as a loose fallback |
| MusicBrainz resolves Spotify IDs | 136/183; of those Apple Music 121, Deezer 116, Tidal 103, Bandcamp 91, YouTube 74 | Verified listen links for roughly 55–65% of the lineup; search links for the rest |
| Last.fm tags | 161/188 have at least one tag with count ≥ 10; median 4 usable tags | Tags are the fallback signal, never the primary one |
| Name hygiene | 59 lists contain "&"/"and" or case duplicates; 233 distinct non-Latin names | One shared normaliser, Unicode-safe |

## Data

### Two kinds of files

| | Location | Edited by | Committed |
|---|---|---|---|
| **Overrides** — hand corrections | `data/<year>/overrides.json` | The owner, by hand | Yes |
| **State** — everything the pipeline has resolved | `data/<year>/state.json` | Pipeline only | Yes |
| **Raw API cache** | `~/.cache/fortcast/` (or `$FORTCAST_CACHE_DIR`; the older `~/.cache/spotifort/` and `$SPOTIFORT_CACHE_DIR` are still honoured), outside the repository | Pipeline only | No |
| **Public outputs** — what the site loads | `public/data/<year>/lineup.json`, `similarity.json` | Generated from state + overrides | Yes |

Outputs are committed so the Cloudflare build needs no network and no secrets. The old file `public/lineups/<year>.json` was removed once nothing read it any more; `check-dist` fails if a `lineups/` directory ships.

### Artist record (state)

```
{
  "n": 17,                      // stable number, assigned once, never reused (share links depend on it)
  "id": "mabe-fratti-bill-orcutt",
  "name": "Mabe Fratti & Bill Orcutt",   // exactly as the festival writes it
  "firstSeen": "2026-11-13",
  "slug": "mabe-fratti-bill-orcutt",      // fallback only: the festival's own id for the artist (card data-slug); absent when the card has none
  "formerNames": ["Old Name"],            // only while an override is still keyed by a name the festival has since changed
  "festival": { "id": "0TS2…", "hometown": "Mexico City, Mexico",    // id: the vendor API's performer id (stable across renames)
                // fallback records carry "slug" and "fetched" (and keep any "id") instead of relying on the API
                "spotify": { "kind": "artist|album", "id": "…" } | { "kind": "user|playlist|track|…", "url": "…" },
                "links": { "appleMusic": "…", "bandcamp": "…", "instagram": "…" },   // one https URL per type
                "showtimes": [ … ] },                                                  // only if a short list of flat objects
  "spotify": { "ids": ["7yHf…", "49EC…"], "matchedName": "Mabe Fratti & Bill Orcutt", "confidence": "festival|exact|inexact|ambiguous|manual|none" },
  "mbid": "…" | null,                    // null = MusicBrainz was asked and does not know the Spotify id
  "links": { "spotify": "https://…", "appleMusic": "…", "tidal": "…", "deezer": "…", "bandcamp": "…", "youtube": "…", "soundcloud": "…", "lastfm": "…" },
  "lastfm": { "queriedName": "Ratboys", "resolvedName": "Ratboy", "nameChanged": "cosmetic|different|no", "listeners": 2813,
              "similar": [["Waxahatchee", 0.70], …],     // up to 250, match as number
              "tags": [["indie rock", 100], …] }          // count ≥ 10, stoplist applied
}
```

Fields the spec above leaves implicit, as built:

- Absent means "not looked up yet", never "not found": a record with no `spotify` is unresolved and is searched again; `confidence: "none"` means a search succeeded with no result. Likewise `mbid` (absent vs `null`) and `lastfm`.
- `lastfm` also carries `url`, and `notFound: true` (Last.fm error 6) or `skipped: true` (an override said use none). Last.fm data with `nameChanged: "different"` is **not used** by the build until an override confirms it (see Overrides).
- `ids` holds platform artist ids read from MusicBrainz URLs: `tidal`, `appleMusic`, `deezer`.
- `mbFor` (the Spotify id `mbid` was resolved from) and `mbFetched` (the MBID the links were read for) let the MusicBrainz stage resume and re-resolve when an id changes.
- `mbName` is the MusicBrainz artist's name, read with the links (`mbFetched` says which MBID it belongs to). The build uses it to confirm Spotify matches (see the `unverified` rule under Public outputs).
- Top level: `lastUpdated` (date any stage last changed data; also the date shown on the site), `lastScrape` (`{date, added, removed, renamed?}` for the review report; replaced when the lineup changes, and once on the first quiet later day, so unchanged data changes no file), `source` and `schedule` (below). Removed artists keep their record with `removed: "<date>"`.
- `source` says where this run's lineup came from, so the review report can say so: `{kind: "api", performers, excluded: {byStatus: {…}, byTag: [{name, tags}], unusable?}, duplicateNames?, musicTagsNotInTagList?}` or `{kind: "fallback", reason}`. It holds no date and no API `version` fields, so a rerun on unchanged data changes nothing.
- `schedule` is groundwork for the schedule feature (nothing reads it yet, and no public file exists): `{venues: [{id, title, address}], events: [{id, title, start, end, venueId, performers: [n, …], unknownPerformers?: [rawApiId, …], canceled}], unknownPerformerIds}`. Venues are sorted by title, events by start then id; performer API ids are mapped to lineup numbers through `festival.id`, ids that map to no lineup artist (comedy acts, say) stay raw in `unknownPerformers` and are counted. Only published events are kept. If the venues or events request fails the previous section is kept; it never fails the run. The review report's "Schedule" section gives the counts, the date range, and events with unknown performers or venues, so the first run after the festival publishes set times shows it.
- `festival` is the artist's links block, stored when the API run (or the feed fetch and parse) succeeded; stored when the fetch and parse succeeded; absent means "not fetched" (never "the festival has nothing"). From the API it holds `id`, `hometown`, `spotify` and `links` and nothing volatile; `bio`, image URLs, `trackInfo`, preview clips and the API's `version` are deliberately not kept (the text, pictures and clips are the festival's), nor is the feed's `music` (one Apple Music album link). Both sources go through the same link rules (`parseSocialLinks`): the API's `socialLinks` names ("Apple Music") and the feed's `type`s ("applemusic") give the same keys, and X is stored as `x`. `showtimes` (feed only, fallback) is empty for every performer today; the schedule now comes from the API's events. `festival.links` keeps every https link by type; only Apple Music, Tidal, Deezer, Bandcamp, YouTube and SoundCloud reach the public files, passing the same host allow-list and artist-page shape checks as MusicBrainz links (so SoundCloud search pages and YouTube pages that are not a channel or handle are dropped). There is no generic website link type.
- `spotify.confidence` is `festival` when the id came from the festival's own link (`spotify.via` says `artist`, or `album` with the album id in `spotify.albumId`; an album's artists, in the album's order, become `ids`, so a duo billing gets both members). A festival result replaces an earlier search result; when the ids differ the earlier result is kept in `spotify.supersedes` so the review report can show the change. `festival` counts as confirmed (never `unverified`). A festival link to a Spotify user, playlist or track is recorded (`festival.spotify.kind`) but not used. `spotify.confidence` is `exact` when the Spotify name equals the festival name after normalisation (so "&" vs "and" is exact), `inexact` when the top hit was used with no equal name, `ambiguous` when several share the name. `manual` is never stored in state: it is what an override produces in the build. Resolution order: override, festival artist link, festival album link, search.

### Overrides

Keyed by the festival's name for the artist. Any field present replaces the resolved value; `null` clears it.

```
{ "Barbara": { "spotifyIds": ["6hhm…"], "note": "owner confirmed 2026-11-13" },
  "PLAYDEAD": { "spotifyIds": ["6rZf…"], "lastfmName": null, "unverified": true, "note": "owner decision; Last.fm autocorrects to a UK goth band" } }
```

Fields: `spotifyIds`, `mbid`, `lastfmName`, `links` (per platform), `ids`, `tags`, `unverified`, `note`. `unverified: true` (the only valid value) makes the build flag the artist `unverified` in `lineup.json` even though an override fixed the Spotify id, for matches the owner accepted without proof; MusicBrainz confirmation (rule below) clears it. Renames: the festival may rename a performer (the API id stays). The artist keeps its number and data, and an override keyed by the old name keeps applying (the record remembers it in `formerNames`) until you re-key it; the review report and the build warnings say so in capitals. Once re-keyed the old name is dropped on the next run. The file is validated on every load (unknown fields, bad ids and URLs off the allow-list are errors). `lastfmName` is the name to ask Last.fm for, so confirming an autocorrect the pipeline flagged as `different` means setting `lastfmName` to the name Last.fm returned.

Owner decisions 2026-11-13 on the five hand-corrected "not on Spotify" artists: **JÜN** (`3hV7…`), **PLAYDEAD** (`6rZf…`) and **SOOT** (`0U98…`) take the exact-name Spotify artist, accepted but unconfirmed (could be a different act with the same name), so they carry `unverified: true`; **Fatal Femmes** and **Sautrah** stay `spotifyIds: []`, kept as not on Spotify.

Update 2026-11-13 (festival feed): the festival's own links now supply **Barbara**, **JÜN** and **Mabe Fratti & Bill Orcutt** (its album link resolves to both members), so those overrides were removed; JÜN is no longer `unverified`. The Mabe Fratti override listed Bill Orcutt first; the album lists Mabe Fratti first, so the primary id (and the legacy `spotifyId`) changed to Mabe Fratti's. **PLAYDEAD** and **SOOT** have no festival Spotify link and keep their overrides; **Fatal Femmes** (no link) and **Sautrah** (a Spotify user profile) stay as not on Spotify. The override examples above are illustrative.

The seven `manual: true` records migrated into this file, together with three Last.fm corrections found by the spike:

- **Ratboys** → `lastfmName: "Ratboy"`. Last.fm redirects "Ratboys" to its misspelling "Ratboy", but that page is the same band (same bio, Chicago indie rock; tags include "wrong name") and is the one holding the similar-artist and tag data. The page literally named "Ratboys" has 202k listeners and no data.
- **Sunbloc** → `lastfmName: null`. Autocorrect gives "Sunblock", a trance act. The real "Sunbloc" page (Albany NY, alt/punk, 1.7k listeners) has no similar artists or tags.
- **PLAYDEAD** → `lastfmName: null`. Autocorrect gives "Play Dead", a UK goth band. The "Playdead" page (1.8k listeners) has no data.

### Public outputs

`lineup.json` — loaded on every visit; keep under 60 KB gzip.

```
{ "year": 2027, "lastUpdated": "…",
  "artists": [ { "n", "id", "name", "spotifyIds": [], "ids": { "tidal": "…", "appleMusic": "…" }, "links": {…},
                 "tags": ["indie rock", …],            // top 5
                 "similar": [[n, score, "direct|neighbours|tags"], …],   // up to 12 other lineup artists
                 "unverified": true } ] }                // see the rule below
```

`unverified` is set when an override says `unverified: true` (an owner-accepted guess always stays flagged), or when the Spotify match came from search and is `inexact` or `ambiguous` **and MusicBrainz does not confirm it**. Confirmed means: the chosen Spotify id resolved to a MusicBrainz artist (the `mbid` was obtained from that Spotify URL, not set by an override) and that artist's name equals the festival name after normalisation. Of 2027's 5 ambiguous matches, 2 are confirmed this way and 3 still need a human look (listed in `review.md`).

`similarity.json` — lazy-loaded when the visitor starts typing or connects a library; keep under **250 KB gzip** (`BUDGET_SIMILARITY_GZIP`). The build enforces a deterministic raw budget instead (`BUDGET_SIMILARITY_RAW`, 1000 KB, see below); `check-dist` guards the gzip budget on the built site with 10% headroom (`GZIP_GUARD_HEADROOM`).

```
{ "minMatch": 0.1,                              // the cutoff the build settled on (see below)
  "names": ["Big Thief", "Waxahatchee", …],     // display names of outside artists, sorted by normalised key; also the autocomplete list
  "edges": [[17, 70, 4, 22], …] }               // per name: flat pairs of [lineup n, score × 100]
```

There is no `keys` array: the client derives each key with the shared `normalizeName` from `names` at load time. The build guarantees the normalised keys are unique and `names` is sorted by them, and `check-dist` verifies both.

Built from each lineup artist's Last.fm similar list at **limit 250**. The match cutoff is adaptive: the build starts at `REVERSE_MIN_MATCH` (0.1) and steps up the ladder 0.1, 0.12, 0.15, 0.2, 0.25, 0.3 (`REVERSE_MIN_MATCH_LADDER`) to the first cutoff whose file fits `BUDGET_SIMILARITY_RAW` (1000 KB of UTF-8 bytes), and fails with a clear message if none does. The ladder measures raw bytes, never gzip: zlib output differs between Node versions, and everything the build commits must be identical on every machine (the first scheduled run showed a gzip size in `review.md` changing with the Node version). 1000 KB raw is about 230 to 350 KB gzip for this file (ratio 2.8 to 4.3), so it matches the 250 KB gzip target; 2027 uses a little over half of it. `lineup.json` likewise has a raw budget (`BUDGET_LINEUP_RAW`, 280 KB). The cutoff used is written in the file (`minMatch`) and in `review.md`, which reports raw sizes only. The build fails if a file exceeds its raw budget; CI (`check-dist`) fails if a built file exceeds its gzip budget plus 10%. Lineup artists (by any of their normalised names) and self references are excluded; names that collide after normalisation merge, keeping the higher score and its spelling.

Measured for 2027 (413 artists, 2026-12-13): cutoff 0.1, 18,211 names, 35,999 pairs, 576 KB raw, 211 KB gzip of 250 KB; `lineup.json` is 259 KB raw, 57 KB gzip of 60 KB. The lineup is still growing, so both files are near their gzip budgets; `lineup.json` would need its budget raised again for much more. Headroom estimate, made at 188 artists (it was 340 KB raw, 122 KB gzip then, and has not been redone): tripling the lineup to 564 artists with no overlap between the new artists' similar lists and the existing ones (a pessimistic case) needs cutoff 0.15 and about 211 KB gzip (913 KB raw, which fits the raw budget); at 0.1 it would be 288 KB gzip and over it.

## Pipeline

One command per stage, each incremental and safe to rerun. `npm run lineup` runs `source`, `spotify`, `musicbrainz`, `lastfm` and `build` in order (`festival` runs inside `source` when it falls back). A rerun with nothing new makes four requests to the vendor API (performers, venues, tags, events) and nothing else, and changes no file.

| Stage | Reads | Does | Network |
|---|---|---|---|
| `source` | the vendor API (fallback: Treefort lineup page, then `festival`) | **Primary:** `GET <api.baseUrl>/festivals/<api.festivalId>/performers` (one request, no cache, 3 attempts, 30 s timeout, generic client name), and `/venues`, `/tags`, `/events` once each. A performer is included when `status` is `published` and it has no tags or one whose title is in `api.musicTags` (default `Music`); other statuses are excluded and counted, other tags excluded and listed. Matches records by API id first, then name (so renames keep `n`, data and overrides). Stores `festival: {id, hometown, spotify, links}`, the `schedule` section and `source`. New names get the next `n`; names gone are marked `removed`, never deleted. **Falls back** (loudly, and recorded in the review report) when the request fails, the answer is not a JSON array, or fewer than 50 performers would be included: scrapes the lineup page for names and each card's `data-slug`, then runs the `festival` stage. Fails, changing nothing, if it would remove more than half the lineup (either source). `FORTCAST_LINEUP_SOURCE=fallback` (or the older `SPOTIFORT_LINEUP_SOURCE`) skips the API, `=api` forbids the fallback | Vendor API (fallback: Treefort) |
| `festival` | state | **Fallback only.** The performer feed `GET <restBase><slug>` (REST base read from the lineup page's `tmfLineup` config, falling back to a constant; only an https URL on the festival's host is accepted). Fetches records with a slug and no stored answer (or a changed slug; `--refresh` re-fetches all) at most one request per 400 ms, 3 attempts, cached. Stores the Spotify link, other links and hometown (keeping the record's API `id`). A failure leaves the record unfetched and is retried; over half failing (after 10 requests) stops the stage with a warning and exit 0. Does nothing when the last source was the API | Treefort |
| `spotify` | state, overrides | Resolves in order: override, festival artist link (no call), festival album link (`GET /albums/{id}`, artists in order), search. Sets `confidence`. A failed album call is retried next run and never falls through to search. Needs no credential when there is nothing to look up (artist links need none) | Spotify |
| `musicbrainz` | state, overrides | Spotify URL → MBID → platform links and ids, 1 request/second. Only https URLs on the per-platform host allow-list are stored | MusicBrainz |
| `lastfm` | state, overrides | `getInfo`, `getSimilar` (250), `getTopTags` by name with autocorrect; classifies name changes; at most 4 requests/second. The API key works only while its owner has a paid Last.fm Pro subscription (since 2026-12-01): without it every read method answers HTTP 403, error 33 "Pro Required", and the stage stops the job | Last.fm |
| `build` | state + overrides | Applies overrides, computes lineup-to-lineup similarity, writes the two public files, `review.md` and `sanity.md` | None |

Rules that came out of the first version of the pipeline and the spike:

- An API failure never becomes a negative fact. A record is `unresolved` until a successful call says otherwise.
- Hand corrections live only in overrides, so a full rebuild from scratch reproduces them.
- The review report (printed, and written to `data/<year>/review.md` for the scheduled pull request) lists: the lineup source used (API or fallback, with the reason) and the performers excluded by status and by tag, Spotify ids by source (override, festival artist link, festival album link, search, none), every case where the festival link differs from an earlier search result, performers whose festival Spotify link is not an artist or album page, performers with no festival link resolved by search (the weakest matches, with their confidence), festival feed failures and artists without a slug, inexact and ambiguous Spotify matches (ambiguous ones split into confirmed by MusicBrainz and needing a human look), owner-accepted unconfirmed matches, the reverse-index cutoff used, Last.fm names that changed to a different artist, artists with no similar data, artists added, removed and renamed (with a loud note when an override still has to be re-keyed), and the schedule counts.
- Retry transient non-JSON 200s from Last.fm and never cache them. Treat Last.fm `error: 6` as "not found". Last.fm error 33 ("Pro Required", HTTP 403) means the key's owner has no Last.fm Pro subscription: the `lastfm` stage stops the job until the subscription is renewed.
- `scripts/lib/` holds pure, tested logic; the stage scripts hold only I/O. Every stage is incremental and resumable (state is saved as it goes), stops after three consecutive API failures, and never prints or caches an API key.
- Raw API answers are cached in `~/.cache/fortcast/` (or the older `~/.cache/spotifort/` when only that exists; override with `FORTCAST_CACHE_DIR`, or the older `SPOTIFORT_CACHE_DIR`, honoured by the `festival`, `musicbrainz` and `lastfm` stages through `paths.cache` in `scripts/lib/store.js`), outside the repository so a synced folder never carries it, keyed by the request without credentials, so reruns and rebuilds on one machine are free. CI starts with an empty cache and relies on state alone.
- Where it runs: locally with `npm run lineup`, and twice daily in GitHub Actions (`.github/workflows/lineup.yml`, 14:17 and 02:43 UTC). The workflow runs each stage as its own step (`.github/scripts/run-stage.sh` reports a failing stage in the job summary), keeps the API cache between runs with `actions/cache` (`FORTCAST_CACHE_DIR` in the runner's temp directory; the cache key is `fortcast-api-<run id>` and `spotifort-api-` is a second restore key, so the first runs after the rename still find the older cache), skips quietly while the three secrets are missing, and when data under `data/` or `public/data/` changed and tests, build and `check-dist` pass, force-pushes `lineup-update` and opens or updates one pull request. The title and body come from `scripts/lib/pr-text.js` (old versus new `state.json`, plus the review report); text from external APIs is made inert before it is written. A pull request opened by a workflow has its `pull_request` CI run held by GitHub as `action_required`; the job does not dispatch CI (a dispatched run does not count for the pull request's required check, and `actions: write` is not granted). The owner clicks "Approve and run" on the pull request, then merges when `check` and `Cloudflare Pages` are green. When the branch already holds the same tree on the same `main`, nothing is pushed, so the checks already held or run for that commit stay valid. The cache directory is created before the cache restore so a run that looks nothing up does not warn on save.

## Scoring

### Name normalisation (one function, used by pipeline and app)

Unicode NFKD → drop combining marks → lowercase → `&` becomes `and` → drop punctuation but keep all Unicode letters and digits → collapse whitespace → drop a leading `the `. When two names collide after normalisation their edges merge, keeping the higher score.

Implemented in `src/core/normalize.js`, with these precisions: only Latin/Greek/Cyrillic-style combining accents are dropped (kana dakuten and Indic vowel signs are kept, otherwise が and か collapse); a few letters NFKD leaves alone are folded (ø→o, ł→l, ß→ss, æ→ae, œ→oe, đ ð þ ı); apostrophes and dots vanish inside a word (`a.m.` = `am`) while other punctuation separates words (`Jay-Z` = `Jay Z`); and a name made only of punctuation or symbols (`!!!`) keeps its characters instead of collapsing to an empty key.

### Lineup-to-lineup similarity (build time)

For lineup artists A and B, three signals in [0, 1]:

- **direct** `d` — the higher of A→B and B→A Last.fm match.
- **neighbours** `g` — cosine similarity of their Last.fm similar lists as sparse vectors weighted by match. This is what makes the graph dense: two acts that share many similar artists are similar even if neither lists the other.
- **tags** `t` — cosine similarity of their tag vectors, weighted by inverse document frequency across the lineup, so "rock" counts for little and "shoegaze" for a lot.

Combined: `s = 1 − (1 − d)(1 − 0.7·g)(1 − 0.3·t)`. Keep the top 12 per artist with `s ≥ 0.08`, and record which signal contributed most (the largest of `d`, `0.7·g`, `0.3·t`; ties go to direct, then neighbours, then tags). IDF is `ln(1 + N/df)` over the lineup, and a tag's weight is `count/100 × idf`. All of these are named constants in `scripts/lib/constants.js` and `scripts/lib/similarity.js`.

**Tuned in an earlier version.** The starting tag weight was 0.4. The sanity report (`data/<year>/sanity.md`, regenerated by every build) showed 49% of neighbour links dominated by tags, and artists such as Modest Mouse getting ten near-identical "indie rock" neighbours that outranked weaker but real Last.fm links. At 0.3 tag-dominated links fall to 40%, direct rise to 37% and neighbours to 23%, with the same number of isolated artists. The neighbour weight (0.7) and cutoff (0.08) were kept. Re-run the sanity report and re-tune if a later lineup changes the mix.

### Pool to lineup recommendations (run time)

The pool is a list of `{ key, name, weight, sources }`. For each lineup artist L that the visitor does not already have:

`score(L) = 1 − Π over i of (1 − c_i · DECAY^i)`, where `c_i = weight(U) · m(U, L)` sorted descending

and `m(U, L)` is the reverse-index score if U is an outside artist, or the lineup-to-lineup score if U is itself on the lineup. The product form means many weak links add up but cannot exceed 1. The contribution decay (added with the new experience, `DECAY = 0.7` in `src/core/recommend.js`) makes the strongest few links decide the score, so a long tail of weak links from a 1,300-artist library cannot push every result to 1.00; `DECAY = 1` is the original formula. A single link is never affected. The reasons shown for L are the three pool artists with the largest `weight · m`.

- Show at most 30 recommendations with `score ≥ 0.1`, in three bands rather than as numbers: strong (≥ 0.5), good (≥ 0.25), worth a listen. For a pool of 100 or more artists with more than 10 strong results (a big library saturates the absolute bands even with the decay), the UI assigns bands by rank instead: the first 10 strong, the next 10 good, the rest worth a listen (`useRelativeBands` in `src/app/state.js`), and says so above the list.
- Weights: typed artist 1.0; Spotify top artist 1.0 falling linearly to 0.6 by rank; liked songs `min(1, 0.4 + 0.2·log2(1 + count))`; followed 0.7. An artist from several sources takes the highest.
- A typed artist that is neither on the lineup nor in the index gets an honest message ("nothing at Treefort this year is close to Metallica") and the tag picker.

### Matching the pool against the lineup

By platform ID where the source provides one (Spotify ID in `spotifyIds`, later Tidal and Apple IDs in `ids`). Otherwise by normalised name, shown with an "unconfirmed" marker. Typed artists picked from autocomplete match by `n` directly.

## App modules

```
src/core/      pure logic, no DOM, no fetch — all unit tested
  normalize.js        name normalisation (imported by scripts/ too)
  search.js           shared autocomplete: prefix, then word-prefix, then substring; shorter first
  similarity-index.js prepareSimilarity(json): outside artist key -> [{ n, score }], display name, search
  lineup-index.js     prepareLineup(json): by n, Spotify id, platform id, name; neighbours; search; tag counts
  pool.js             add, remove, merge sources, weights, serialise (pure functions over plain data)
  match.js            pool × lineup → matches (confirmed / unconfirmed)
  recommend.js        pool × lineup × similarity → ranked list with reasons; recommendByTags, listTags
  share.js            picks ↔ URL fragment
  links.js            URL allow-list (shared with scripts/), verified link or generated search link per platform
  playlist.js         playlist plan (who gets tracks, the cap of 100 picks, who is left out), own-track choice, sharing tracks between artists in page order, newest releases, name, batching
  spotify-client.js   the Spotify mode: sharedSpotifyClientId() (the shipped Client ID or null), spotifyMode(), isValidClientId
src/data/load.js lazy, memoised loaders for the two JSON files
src/sources/   one module per library source, same interface
  spotify.js     { id, label, isAvailable(), connect(clientId), isConnected(), fetchArtists(onProgress) → { items: [{ name, ids, weight }], songs, missing } }
  spotify-playlist.js  createPlaylist({ api, plan, year, now, onProgress }) → result; lookupTracks (injected API client, no storage, no DOM)
  youtube.js     { id, label, isAvailable(), connect(), isConnected(), disconnect(), listPlaylists(), fetchArtists(playlists, onProgress) → { items: [{ name, weight }], liked, songs, skipped, playlistsRead, failed, cutShort, likedCapped } }
src/app/state.js  pure view-model logic (no DOM): results, reasons, bands, suggestions, examples, share, diagnostics, every playlist message (panel, progress, outcome, failure), and the YouTube Music wording and 30-day expiry
src/ui/        rendering and events only (playlist.js renders the playlist panel, progress and outcome; youtube.js the YouTube Music chooser)
src/store.js   localStorage wrapper: versioned keys; pool, listen service, the visitor's own Client ID (none in shared mode) and the YouTube Music import time only, never tokens
src/auth.js    PKCE login for one purpose at a time (library or playlist, each with its own scopes); the access token and its granted scopes in memory only
src/youtube-auth.js  Google implicit-flow login for the YouTube Music import (youtube.readonly only); token and expiry in memory only
src/youtube.config.js  the public Google OAuth client id (empty hides the YouTube Music entry point)
src/spotify.config.js  the Spotify Client ID shipped with the site (empty: each visitor brings their own)
scripts/lib/spotify-mode-html.js  build-time page variants for the two Spotify modes (used by vite.config.js)
```

### Spotify modes: a Client ID per visitor, or one shipped with the site

`src/spotify.config.js` decides which Spotify Client ID the site logs in with, and `sharedSpotifyClientId()` in
`src/core/spotify-client.js` is the one predicate everything asks.

- **Own (default, `SPOTIFY_CLIENT_ID = ''`).** Each visitor creates a Spotify developer app and pastes its Client ID
  (a Development Mode app allows only 5 users). The panels have the Client ID field and the "Remember my Client ID"
  checkbox, `/setup` is the guide and `/why` explains it.
- **Shared (`SPOTIFY_CLIENT_ID` set to a 32-character Client ID).** Every login uses that id: `startAuth` and
  `completeAuth` use it whatever the caller passes, still with one scope set per login (library or playlist). The
  Spotify panel and the playlist panel show what is read or written and a Continue button, nothing about a Client ID.
  The store keeps no Client ID: one saved earlier (either storage, either name) is removed when the store is created,
  and saving refuses. The redirect URI logic is the same as in the other mode. Messages that spoke of "your Client ID"
  (the daily limit, a refused request) have shared variants in `src/app/state.js`; a 403 or "user not registered" on
  the token exchange, or a 403 on the first library read, says that Fortcast's Spotify connection is not open to
  everyone yet.
- **Pages.** The static pages mark the lines that differ with `<!--spotify:own-->`, `<!--spotify:shared-->` and
  `<!--spotify:end-->`, each alone on its line. A Vite plugin keeps the lines of the current mode (dev server and
  build) and removes the marker lines whole, so in own mode the pages are byte for byte what they were without
  markers. In shared mode the footers drop the links to `/setup` and `/why`; both pages stay (people have them
  bookmarked) and show a short note that no Client ID is needed, with a link home; `/why` keeps the "Formerly
  Spotifort" line and "Use at your own risk", which the home footer then also shows; `/privacy` describes the shared
  app. No script is involved, so the CSP is unchanged.
- **Local development.** `VITE_SPOTIFY_CLIENT_ID` in `.env.local` fills the Client ID field on the dev server while
  the shipped value is empty; a shipped value wins and the env value is then ignored. Production builds never use it.
- **Checks.** `check:dist` is mode-aware: in own mode the app page must have the Client ID field; in shared mode no
  page may have one or link to `/setup` or `/why`, and the shipped Client ID is not reported as a hard-coded secret
  (any other is). A shipped value that is not a valid Client ID stops the build.

To switch to shared mode: set `SPOTIFY_CLIENT_ID` in `src/spotify.config.js`, and register
`https://fortcast.app/callback` (plus `http://127.0.0.1:9090/callback` for development) as redirect URIs on that
Spotify app.

Built first (everything above except `src/sources/` and `src/ui/`), with these precisions:

- **Pool entries** are `{ key, name, weight, sources, sourceWeights, ids, n? }`, unique by key. `sourceWeights` keeps each source's weight so that clearing a source can re-weight an entry; `weight` is the highest. Sources are `typed`, `picked` (a lineup artist chosen from autocomplete, carries `n`) and library ids such as `spotify:liked`. Serialised form is `{ v: 1, entries: [{ name, sw, n?, ids? }] }`; keys and weights are recomputed on load, malformed entries are dropped, and the pool is capped at 5,000 entries.
- **Matching.** A pick matches by `n`; otherwise by Spotify id (any of the lineup artist's ids), then other platform ids, then normalised name (unconfirmed). `confirmed` is true when some entry matched by pick, or by id on a record that is not `unverified`.
- **Recommendations.** Lineup artists the visitor already matched (including by name) are excluded. `noData` lists pool artists that are not on the lineup and have no reverse-index entry; a lineup artist with no neighbours is not "no data". Scores of 0.10 count despite floating-point error.
- **Share fragments** are `s=<year>.<base64url>` (the caller adds `#`); bit `n - 1` of the set is bit `(n - 1) mod 8` of byte `(n - 1) div 8`. Numbers above 24,000 and fragments over 4,096 characters are refused; unknown numbers are dropped on decode.
- **Links.** `links.js` is the one source of truth for allowed hosts (it replaces `link-hosts.js`); `bandcamp.com` itself is allowed only for `/search`.

- **Share link.** `#s=<year>.<base64url of a bitset over n>`; picks only. Because `n` is stable, links survive lineup updates.
- **Listen links.** A verified link when `links` has one; otherwise a search URL on that platform built from the name and marked as a search. Every rendered URL passes a host allow-list.
- **Persistence.** `localStorage`, never cookies (a cookie would be sent to the server on every request and the site promises none). The Spotify setup form has a "Remember my Client ID on this device" checkbox, ticked by default; unticked, the ID lives in `sessionStorage` for the tab only. The artist pool is remembered automatically, and so is the listen service. One visible "Forget my data" control clears the pool, the Client ID, the service and the YouTube Music import time together. Keys are `fortcast:v1:pool`, `fortcast:v1:clientId`, `fortcast:v1:service` and `fortcast:v1:youtubeImportedAt` (until the rename these were `spotifort:v1:*`; when a store is created, a value under an old name whose new key is absent is copied to the new key and the old one removed, an existing new key is never overwritten, and "Forget my data" clears both names; storage is per origin, so this only carries a returning visitor's data across the rename on the same domain) (milliseconds since the epoch, re-validated on every read). A stored Client ID is re-validated against the 32-hex-character pattern on every read, and a stored service against the four known values. Access and refresh tokens are never stored.
- **One HTML entry point for the app.** `/callback` is served by the same page instead of a hand-copied duplicate; the landing preview is generated from lineup data or removed.

### As built: the new experience

- **Pages.** `src/index.html` is the only app page. A small Vite plugin (`callbackPage` in `vite.config.js`) copies the built `dist/index.html` to `dist/callback.html`, which Cloudflare Pages serves for `/callback`; the dev server serves `index.html` for `/callback` through its HTML fallback. `check-dist` verifies the two files are identical. The other pages (`lineup`, `setup`, `why`, `privacy`, `404`) are separate build inputs in `vite.config.js`; `src/privacy.html` is the privacy policy, linked from every page's footer, and it must be kept in step with what `src/store.js`, the auth modules and the sources actually do. The hard-coded "Here's what you'll see" preview is gone.
- **States.** `main.js` routes between the normal view, a read-only shared view (when `location.hash` decodes to at least one known artist; anything else is ignored) and the callback (completes the PKCE login, then imports the library or makes the playlist, whichever the login was started for; or, for a YouTube Music login, opens the chooser). Data: `lineup.json` loads at once; `similarity.json` loads on the first focus, pointer-down or input in the search box, when an example chip is tapped before it has loaded, or at start-up when a saved pool exists. Until it arrives, lineup matches show and recommendations say they are loading.
- **Pool and sources.** Hand-added artists use the `typed` (outside) and `picked` (lineup, carries `n`) sources. Removing a hand-added chip removes only those sources (`removeSources` in `pool.js`), so an artist the Spotify library also holds stays in the pool. The Spotify import is one pool source, `spotify`, weighted per artist by the highest of liked-songs, top-artist and followed weights; it is shown as one summary chip with Refresh and Remove. Refresh reuses the in-memory token if there is one, otherwise logs in again with the stored Client ID.
- **Spotify import.** Liked Songs: the first page gives `total`, the rest are read 50 at a time with at most 4 requests in flight. Top artists: `medium_term` and `long_term`, 50 each. Followed: cursor paging. 401 stops the import ("login expired"); 429 waits for `Retry-After` (clamped to 1–30 s, up to 5 attempts); 5xx and network errors back off and retry; a failure of top or followed artists (e.g. 403 when a scope was not granted) is reported and the import continues. The bearer token is only sent to `https://api.spotify.com/`.
- **Autocomplete.** WAI-ARIA combobox with a listbox popup: lineup hits first (up to 4, labelled "Playing Treefort"), then outside artists, 8 in all. No debounce (one linear pass per keystroke); the result count is announced after typing pauses. Enter with no highlighted option adds an exact match; otherwise it asks the visitor to pick a suggestion, or, when nothing matches, says that no one playing Treefort this year is a close enough match to that artist (common for very well-known artists) and offers the genre picker. Unknown names are never added.
- **"No data" messages** are shown only for hand-added artists that the index has nothing for (in practice, ones restored from an older saved pool), never for library imports.
- **Examples.** `exampleArtists` in `festival.config.js` (injected at build time as `__EXAMPLE_ARTISTS__`). Before the similarity index loads they are checked against the lineup only, then re-checked; any that resolve to nothing are dropped. `tests/examples.test.js` and `check-dist` fail on a stale example.
- **Diagnostics.** In development builds every recompute logs its time, pool size, the number of pool artists that contributed, and the score distribution (min, median, max, count per band, whether rank bands are in use).

### As built in PR B (playlist engine)

The engine was merged without being loaded by any page; the interface that loads it is described under "As built in PR C" below.

- **Requests.** Search first, for every artist, 4 artists in flight: `GET /search?type=track&limit=10&q=artist:"NAME"`. Own tracks are then shared out in page order (an earlier artist keeps a track two artists share; the result does not depend on which answer arrived first). An artist still short of 3 tracks, or whose search did not work, uses the newest releases: `GET /artists/{id}/albums?include_groups=album,single&limit=10`, then `GET /albums/{id}/tracks` for up to the 3 newest releases, for each of the artist's Spotify ids, skipping tracks already taken. A final share-out in page order follows. An artist whose only own tracks are held by an earlier artist is padded with the shared track, which appears once in the playlist; two artists that both went straight to newest releases and share a release track can end one track short. All lookups finish, then `POST /me/playlists` (`public: false`), then `POST /playlists/{id}/items`, 100 at a time, in order. Progress goes to a callback (`lookup`, `create`, `add`).
- **Search stops.** Search stops for the remaining artists, who use newest releases (it is never retried), for one of four reasons: `quota` (a 429 with `reason: "QUOTA_EXCEEDED"`), `rate` (any 429 that survived its 5 attempts), `errors` (3 searches in a row failed with a 5xx or an unreadable 200; `SEARCH_ERROR_LIMIT`, counted in the order searches finish) or `network` (a search with no answer after 5 attempts). For `network` the engine counts every HTTP answer to any lookup request in the run: if the count rose while the search was failing, the connection works and search stops; otherwise the artist's newest-releases request is the probe, and if it makes no request or gets no answer too, the lookup fails as offline and nothing is created (answers from before the failing search began do not count). The rule does not depend on reading `reason` in the browser: on 2026-11-23 the browser showed status 429 and the message "Too many requests", and reading `reason` there was not observed directly (a script outside the browser captured it). Cost before the switch: `rate` is 5 requests and 4 waits of 1 to 30 s (worst case 120 s, typically about 4 s); `network` is 5 requests and 4 waits totalling 7.5 s; `errors` is 15 requests at 1 in flight; up to 4 artists pay at once.
- **Errors.** A POST is retried only on a 429; a 5xx or no answer is not, because the request may have been carried out. The newest-releases route stops for everyone on a `quota` answer (kind `quota`, never retried, applied to every request through `createApi`) or on a 429 that survived its retries (kind `rate`); the remaining artists are left out as `quota` (`releasesStopReason`). Any other failed lookup request affects that artist only. A 401, a 403 or no connection stops everything before anything is created. On the create request, a 401, 403, 429 (after its retries) or other 4xx rejects (nothing created); no answer, a 5xx, or a 2xx whose body is empty, not JSON or has no valid id resolves `unconfirmed` (one create request, no url, no id, no tracks added; a playlist may exist, so the visitor must look in Spotify before making another). With no track found, nothing is created (`empty`). A failure while adding resolves as `incomplete`, with the link and what was added. `unconfirmed` and `incomplete` carry their own `error.kind` (`'unconfirmed'`, `'incomplete'`, the underlying kind in `error.cause`) and messages that never say to try again; read `status` first. A progress callback that throws is ignored. After a fatal error no new artist starts and no progress is emitted, but up to 3 other in-flight requests finish their retries (`createApi` cannot cancel them).
- **Track rules.** Padding with a shared track uses only tracks claimed by an earlier artist in page order. When an artist's own track goes to an earlier artist, that artist's other versions of the same song are skipped too; song keys are never compared between artists.
- **Result.** `status` (`created`, `incomplete`, `empty`, `unconfirmed`), `url`, `playlistId`, `name`, `trackCount`, `artistCount`, `plannedTracks`, `leftOut` (`n`, `name`, `reason`), `newestReleases` (`n`, `name`, `searched`), `searchExhausted`, `searchStopReason` (`quota`, `rate`, `errors`, `network` or `null`), `releasesExhausted`, `releasesStopReason` (`quota`, `rate` or `null`), `error` (`null`, or `kind` `'incomplete'`/`'unconfirmed'`, `cause`, `message`).

### As built: YouTube Music import (read-only)

- **Entry point.** "or connect your YouTube Music library" beside the Spotify link, shown only when `YOUTUBE_CLIENT_ID` in `src/youtube.config.js` is not empty. Its panel says what is read (Liked Music and any of the visitor's own playlists they choose; artist names only are kept), that nothing in the YouTube account changes, Google's consent wording ("View your YouTube account"), that the import uses the YouTube API Services (YouTube Terms of Service, Google Privacy Policy) and how to revoke (Google Account permissions). One shared, public Google client id; there is no client secret and no visitor setup.
- **Login.** The OAuth 2.0 implicit flow by plain top-level redirect to `https://accounts.google.com/o/oauth2/v2/auth` (`response_type=token`, scope `https://www.googleapis.com/auth/youtube.readonly` only, `redirect_uri=<origin>/callback`, no `include_granted_scopes`). Google refuses the Authorization Code flow with PKCE but no secret for a web client, so the implicit flow is the only one a static site can use. No Google script is loaded. The `state` is `<random>.youtube`, kept in `sessionStorage` under its own key (`fortcast_youtube_oauth_state`; a state stored under the older `spotifort_youtube_oauth_state` is still accepted and removed, as are the Spotify login's older `spotifort_pkce_verifier` and `spotifort_oauth_state`, because a login may be in flight during a deploy), so a YouTube login never disturbs a Spotify one.
- **Callback.** Spotify answers in the query (`?code=`), Google in the fragment (`#access_token=…`; an error that might come in the query is recognised by its `.youtube` state). A share link (`#s=`) carries none of the OAuth keys, so it is never read as a login, and a query with `code` is always Spotify's. So that no other script (the edge-injected analytics beacon) can read the token, `public/oauth-handoff.js`, a classic same-origin script first in `<head>` (copied to `dist/` as is, not bundled), moves an OAuth-looking fragment on `/callback` into `window.__fortcastOAuthFragment` and drops it from the address bar. `main.js` then calls `takeYouTubeCallback` synchronously at startup: it reads the handed-over fragment (or `location.hash` if there is none), replaces the URL with `/`, then checks the state (a mismatch, a missing stored state or a replay is rejected and the stored state stays), refuses `error` answers (`access_denied` has its own message), a missing or malformed token, a non-Bearer token and a granted scope without `youtube.readonly`. The token and its expiry (`expires_in`, about an hour; a minute's margin) stay in memory only.
- **Reading.** `src/sources/youtube.js`, sequential pages with a 100 ms pause; every call costs 1 unit of one daily quota shared by all visitors, so a 4xx is never retried and a network error or 5xx is retried once. Liked Music: `playlistItems?playlistId=LM` (undocumented but readable), falling back to `videos?myRating=like` (documented; YouTube stops near 1,000) when the first `LM` request gets a 4xx other than 401 or the daily limit, or comes back empty. Playlists: `playlists?mine=true` (title, `itemCount`, largest first), then `playlistItems` for each chosen one, at most 5,000 items in all per import (Liked Music not counted); a playlist the cap cuts short is named in the result. Only items on a "Name - Topic" channel name an artist (`videoOwnerChannelTitle`, or `channelTitle` for videos); the rest, and generic Topic channels (Various Artists, Release), are counted as skipped (once per video id). A playlist is tallied on its own and merged only when it was read without a refusal. A song counts once per artist across Liked Music and playlists (by video id) and the weight is the liked-songs formula over that count. There is no artist id, so YouTube entries match the lineup by name and show as unconfirmed.
- **Errors.** 401: the hour is up; the token is dropped and the visitor is offered a new login. 403 with `quotaExceeded`, `dailyLimitExceeded` or `rateLimitExceeded` (or a 429): "YouTube's daily limit for Fortcast has been reached. Try again tomorrow." Another 403 or a 404 on a chosen playlist: that playlist is skipped and named; the import carries on. Anything else stops the import and nothing is reported as imported.
- **Flow.** After the login the chooser shows Liked Music (checked, disabled) and the visitor's playlists (none preselected). The import shares the "My artists" progress line and ends with one chip, "YouTube Music · N artists", with Refresh (the chooser again while the token lasts; otherwise the panel explains that Google's permission lasts an hour and offers Continue) and Remove. Both libraries can be connected at once; an artist in both is one pool entry with two sources. Playlist ids, titles and the choice are memory only. "Forget my data" or Remove during an import bumps an import generation, and the import (Spotify or YouTube) is discarded when it ends, saving nothing. No YouTube control on the Shared picks view.
- **Storage and expiry.** The pool stores YouTube entries like any other (source `youtube`, name and weight); `fortcast:v1:youtubeImportedAt` holds the import time. YouTube's API policy limits keeping API data to 30 days without a refresh, so on load `expireYouTube` removes the `youtube` source from a pool whose import is older than 30 days (or has no valid time) and the page says so. A pool saved before this feature has no YouTube entries and loads unchanged.
- **CSP.** `connect-src` gains `https://www.googleapis.com` only; the login is a navigation, which `form-action` does not govern.
- **Revoke.** Remove on the YouTube chip and "Forget my data" call `revokeYouTubeToken` (`src/youtube-auth.js`): when a good token is in memory it is POSTed (`application/x-www-form-urlencoded`, body `token=…`) to `https://oauth2.googleapis.com/revoke`, and it is dropped from memory whatever the outcome; with none in memory nothing is sent. It never throws and nothing waits for it. Google documents the endpoint as supporting JSONP and form posts but not CORS, so an unreadable answer is "unconfirmed" and says nothing new; a 2xx says Fortcast's access was taken back. `connect-src` therefore also lists `https://oauth2.googleapis.com`.

### As built in PR C (playlist interface)

- **Control.** "Make a Spotify playlist" sits beside "Share my picks" in the "My artists" box, so it shows whenever that box does (the pool has artists, or an import or playlist message is on show) and never on the Shared picks view. It opens a panel in the same box. With no Treefort picks, or none with a Spotify page we are sure of, the panel says so and offers nothing to continue.
- **Panel before login.** One summary line from `planEstimate` ("about N tracks: up to 3 each from M of your Treefort picks", or "from the first 100 of your N Treefort picks" when the cap applies), notes (how many picks are beyond the cap; how many will be left out; that a second playlist does not replace the first), what Spotify's consent screen says (its two blocks, as the owner saw them on 2026-11-23), who can open the playlist and how to choose "Make private", and the Client ID: a saved one is used as it is ("Use a different one" shows the field), otherwise the field and the "Remember my Client ID" checkbox appear with links to `/setup` and `/why`. The button reads "Continue to Spotify", or "Make the playlist" when a token with the playlist scope is already in memory (then there is no redirect).
- **Login round trip.** `startAuth(clientId, purpose)` takes `library` or `playlist` and requests only that purpose's scopes (`user-library-read user-top-read user-follow-read`, or `playlist-modify-private`). The purpose rides in the OAuth `state` value (`<random>.<purpose>`), which was already kept in `sessionStorage` and is returned by Spotify, so nothing new is stored. `completeAuth` returns the purpose only after the stored and returned states matched; a state with no known purpose means `library`. On `/callback` a playlist login runs the creation straight away. It runs once: `completeAuth` removes the state and the verifier and replaces the URL with `/`, so a reload has no code to act on, and a second visit to the old callback URL fails the state check. The granted scopes (from the token response, else the scopes requested) are kept in memory with the token; `hasScopes` decides whether a token can be reused, so a playlist token is never used for a library refresh and the reverse.
- **Creating.** Before the redirect the pool is saved (as for the library import). Every run, straight after the login or from the panel with a token still in memory, goes through one function (`runPlaylist`): the similarity index is loaded, the results are recomputed and `playlistPlan` is built from them in page order; if the index cannot be loaded nothing is created. `createPlaylist` gets an API client made from the in-memory token, the festival year and the visitor's local date. One creation is in flight at most: a flag is set before the first await. While it is set, both playlist buttons and both "Forget my data" buttons are disabled, "Connect Spotify" and the library's Refresh refuse with a message, and leaving the page asks first (`beforeunload`), so a run cannot be abandoned part-way. The outcome is rendered outside the `try` around the run, so a display error cannot be reported as "nothing was created". Progress (`lookup`, `create`, `add`) updates a visible line; the shared live region speaks only when the phase changes.
- **Outcome.** `playlistOutcome` in `src/app/state.js` reads `status` first and never the `error` field. `created`: counts, the playlist's name, an "Open Spotify" link, the visibility note, which artists got newest releases, the left-out picks grouped by reason, each with its usual listen or search link. `incomplete`: the link and "at least N of M tracks"; it says that making a playlist again would create a second one. `empty`: nothing was created, with the reasons. `unconfirmed`: look in Spotify for the name before making another; if it is there it is empty. Neither `incomplete` nor `unconfirmed` says to try again (tested). A rejection (`playlistFailure`) always says nothing was created; an expired login also clears the token. The four `searchStopReason` values and the two `releasesStopReason` values each have a sentence; `rate` says the limit may be a daily one, because the browser may not be able to tell.
- **Wording that changed.** The 429 messages in `createApi` (a daily limit "can take up to a day to clear"; no more "try again in a minute"), the privacy line on every page, `/setup` (the two permissions, each asked for only when chosen) and the README.
- **The cap.** `playlistPlan` gives tracks to at most 100 picks (`MAX_PLAYLIST_ARTISTS`), in page order, counted after the left-out rules (an unverified pick or one with no Spotify page does not use up a place). Every pick after the hundredth is only counted, in the plan's `beyondCap`: it is not in `leftOut`, has no reason and is not named. The count goes to the panel and, through `playlistOutcome(result, { beyondCap })`, to the outcome as its own sentence (`capNote`). A run therefore makes at most 100 searches.
- **Stored.** Nothing about a playlist. `src/store.js` is unchanged.
- **Size.** The engine and its wording load with the main page (a static import, so nothing can fail to load right after the login): its JavaScript grew from 49.3 kB to 77.1 kB (18.3 kB to 27.3 kB gzipped). `src/app/state.js` is shared with `/lineup`, which therefore loads the wording too.
- **Tracked items decided in PR C.** No `market` is sent and `is_playable` is not checked: `GET /me` no longer returns `country`, `available_markets` is gone from responses, and `market=from_token` has not been live-tested; an untested change to the search request could turn every search into an error. In development the lookup log lists the field names of the first search track, so a local run shows whether `is_playable` is present. Version collapsing gained `piano`, `spotify singles`, `recorded at` and a bare trailing `feat.` or `featuring` credit; "Home" and "Home - With Friends" are still merged, and "Song -Live" and a bare `ft.` credit (also Fort and feet) are still not collapsed (all tested as known limits).
- **Diagnostics.** In development every 429 is logged with its status, `Retry-After`, body and path (query removed), so the local test can show how the browser sees a quota answer without spending quota on purpose.

### As built: song clips

- **What.** A play button on each artist row built by `src/ui/rows.js` (Playing Treefort, Recommended, the genre results and the Shared picks view; not the `[+]` panel, not `/lineup`) plays a short preview of that artist in the page. Only artists whose `lineup.json` record carries an Apple Music artist id (`ids.appleMusic`, written by the build from MusicBrainz and festival links) get the button; there is no search by name.
- **Source.** On the first press for an artist, the browser asks Apple's iTunes Lookup API (`https://itunes.apple.com/lookup?id=<id>&entity=song&limit=10`, CORS `*`, no key; about 20 requests a minute per visitor IP). `src/sources/itunes-clips.js` (pure, fetch injected) picks the first song credited to that same artist id with a `previewUrl` on `https://audio-ssl.itunes.apple.com`. The answer (clip or "no clip") is kept in memory for the page session, so each artist costs at most one request; an error is not kept, so the next press asks again, and nothing is retried automatically. No preview URL is stored or shipped in the data files.
- **Player.** `src/ui/clip-player.js` holds one `<audio>` element for the page (never in the document, `preload="none"`): starting a clip stops any other, pressing the playing row pauses, and the button resets at the end. State is keyed by Apple artist id, so a row rebuilt by a re-render shows the current state. Nothing plays without a press. Beside a played clip the row shows the track name, "Preview provided courtesy of iTunes" and a link to the song on Apple Music; "No clip found" and errors go to a polite status line.
- **CSP.** `connect-src` gains `https://itunes.apple.com` and a `media-src 'self' https://audio-ssl.itunes.apple.com` directive is added (`default-src 'self'` would otherwise block the audio).

## Live lookup — reduced role

The design interview chose "precomputed plus live". The spike shows the live part adds little: for artists missing from the static index, a live Last.fm similar lookup found zero lineup artists in every case tested, and for artists in the index the static data found as many or more. So:

- The new experience ships **fully static** and must be complete without any server call.
- The Pages Function comes afterwards as an enhancement with one job: for a typed name that is not in the index, return Last.fm's corrected name and top tags, so the tag fallback works for any artist rather than only via the picker. It is stateless, rate-limited, caches by artist name only, and can be dropped without harming anything else.

## Constraints carried through

- **Privacy.** No visitor data is stored or logged server-side. The static experience makes no third-party requests until the visitor asks for one: connecting Spotify talks only to Spotify, connecting YouTube Music only to Google, and pressing play on a clip only to Apple (the lookup and the preview audio, which tell Apple the visitor's IP address and the artist). Site copy says "nothing stored", and names the Last.fm lookup once the function exists.
- **Security.** The Content-Security-Policy stays `script-src 'self'; style-src 'self'; connect-src 'self'` plus Spotify, the YouTube Data API (`https://www.googleapis.com`), Google's token revoke endpoint (`https://oauth2.googleapis.com`) and the iTunes lookup (`https://itunes.apple.com`), with `media-src 'self' https://audio-ssl.itunes.apple.com` for the clips. All data-derived text goes through `escapeHtml`; all data-derived URLs through the allow-list. `scripts/check-dist.js` enforces this on every pull request, and gains the size budgets above.
- **Licences.** Last.fm data is used non-commercially with a visible credit and a link to each artist's Last.fm page. MusicBrainz core data is CC0.
- **Dependencies.** No runtime dependencies in the shipped bundle.

## Known gaps

- The exact-name problem is now limited to performers without a festival Spotify link (2027: 19 of 413 have no festival Spotify link and are resolved by search, and 4 more have a festival link that is not an artist or album page; the review report lists them). For those, search by name has no second source when MusicBrainz does not know the artist; they ship flagged `unverified` only when the name match was inexact or ambiguous (and MusicBrainz does not confirm it) or an override says so, and the rest rely on the owner's review of the report. Festival links also cover search's blind spot for very common names.
- The lineup now comes from the festival app vendor's documented public API (https://dionysustickets.com/api-docs/): read-only, no credentials, versioned (`v1`). It is still a third party: the meaning of `status` and `tags`, and the festival id, are the festival's data entry. Later lineup waves add comedy, film and podcast acts; the `api.musicTags` filter keeps them out of music matching and the report lists who was excluded. If the vendor's tag titles change, the report warns when none of `musicTags` is in the festival's tag list.
- **Fallback.** If the API fails, is not a JSON array or returns under 50 included performers, the `source` stage scrapes the Treefort lineup page and the `festival` stage reads the website's performer feed. That feed is undocumented (the endpoint the lineup page's own script calls; `robots.txt` disallows only `/wp-admin/`) and can change or disappear without notice: bad answers are failures for one performer (retried), a mostly failing feed stops the stage with a warning, and the pipeline carries on with search. The fallback is covered by tests and can be forced with `FORTCAST_LINEUP_SOURCE=fallback`; on 2026-11-13 it produced byte-identical `lineup.json` and `similarity.json` to the API path. `npm run lineup:festival -- --refresh` re-reads everyone after a fallback run.
- `schedule` in the state is groundwork only: venues are fetched (68 for 2027), events are empty until the festival publishes set times, and nothing reads the section yet. The event shape comes from the vendor's documented `RestEvent` schema, not from a real event, so the first real events need a look at the review report's Schedule section (times are kept as the API gives them).
- A festival link is trusted as the festival's own statement, but it can be wrong (a Spotify user, album or the wrong act). Non-artist links are reported, an album resolves to its credited artists, and an override still beats the festival.
- Fifty-five of the 413 lineup artists have no Last.fm similar artists (listed in the review report). They can be matched but will rarely be recommended.
- Collaboration billings resolve to one member in MusicBrainz; their platform links may point at that member.
