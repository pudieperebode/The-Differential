# The Differential

An FPL analytics dashboard - fixture difficulty, differentials, clean
sheet likelihood, set-piece takers, player recommendations, a live
league table, and more, all built on the public FPL API.

This is plain JavaScript (ES modules) - no framework required.

## Why there's a `netlify/functions` folder

The official FPL API (`fantasy.premierleague.com/api/...`) does not send
CORS headers, so calling it directly with `fetch()` from a browser will
fail. `netlify/functions/fpl-proxy.js` is a small serverless function that
runs on Netlify's servers, fetches the real data, and passes it back to
your front end with CORS allowed. When you deploy this repo to Netlify,
the function goes live automatically at `/.netlify/functions/fpl-proxy`.

**If you're testing locally before deploying:** install the Netlify CLI
(`npm install -g netlify-cli`) and run `netlify dev` instead of opening
the HTML file directly - this runs the function locally too.

## Files

- `index.html` - the page structure: three "pages" (Dashboard, Table & Prices, How It Works) shown one at a time by the URL hash (#dashboard, #table, #guide)
- `css/styles.css` - visual design (matchday team-sheet look: hairline rules, one serif numeral as the hero, gold/clay verdict tags)
- `js/app.js` - renders data into the DOM
- `netlify/functions/fpl-proxy.js` - the CORS proxy (see above)
- `js/fpl-data.js` - fetches FPL data, plus the league table and set-piece helpers
- `js/model.js` - the expected points model that scores every player
- `js/squad-tools.js` - transfer suggestions, chip planner, mini-league ownership, price changes

## Running it locally

You need the Netlify CLI so the proxy function actually runs:

```
npm install -g netlify-cli
cd fpl-dashboard
netlify dev
```

This opens the site at a local URL (usually `localhost:8888`) with the
proxy function working exactly as it will in production. Opening
`index.html` directly in a browser will NOT work - the fetch calls will
fail because there's no server running the proxy function.

## What's in `fpl-data.js`

### Fetching
- `getBootstrapData()` - all players, teams, gameweeks
- `getFixtures()` - every match, past and upcoming
- `getElementSummary(playerId)` - one player's per-gameweek history + upcoming fixtures
- `getEventLive(eventId)` - every player's minutes/starts for one gameweek
- `getSetPieceNotes()` - official set-piece notes (often sparse early season; not loaded by default)
- `loadDashboardData()` - fetches bootstrap + fixtures, then the last 4 finished gameweeks' live data
- `getEntryInfo`, `getEntryPicks`, `getEntryHistory`, `getEntryTransfers` - a manager's public team data (no login)
- `getLeagueStandings(leagueId)` - first page of a classic league

### Other helpers
| Feature | Function | Notes |
|---|---|---|
| Set-piece takers | `getSetPieceTakersFromPlayerData(bootstrap)` | Uses `penalties_order`/`direct_freekicks_order`/`corners_and_indirect_freekicks_order` from player data - more reliable than the notes endpoint early in the season |
| League table | `getLeagueTable(bootstrap, fixtures, filter)` | Built from results, live while games are in progress |
| Opponent-specific history | `getHistoryAgainstOpponent(elementSummary, opponentTeamId)` | Current season only. Shown for interest - too small a sample to drive decisions |

## What's in `model.js` - expected points

`buildModel(bootstrap, fixtures, liveByEvent)` scores every player once per
page load. For each of the next 5 gameweeks it estimates expected points
(xPts) using this season's scoring rules from `game_config.scoring`:

- **Team ratings** - attack and defence in expected goals per match, built
  from players' xG and xGC (the API's own team strength fields are 0 this
  season). The overall goal level is calibrated to actual goals scored.
- **Per fixture** - expected goals for/against with a home/away
  adjustment; clean sheet chance is `e^-goalsAgainst` (Poisson).
- **Per player** - xG, xA, defensive contributions, saves, bonus and card
  rates per 90, shrunk toward the position average for low-minute players.
- **Playing time** - chance of starting from the last 4 gameweeks
  (weighted 70%) and the season (30%), multiplied by FPL's chance of
  playing. It multiplies the points instead of adding a bonus.
- **Double / blank gameweeks** - grouped by gameweek, so a double adds both
  fixtures and a blank scores 0.

Tags compare a player with regular starters in the same position on
weighted xPts (nearer gameweeks count more): top 15% = Get/Keep, bottom
30% or flagged = Avoid/Sell, otherwise Monitor.

| Function | Used for |
|---|---|
| `getTopByPosition(model, elementType, count)` | Players to Target |
| `getDifferentials(model, count, ownershipCeiling)` | Differentials Watch |
| `getFixtureSwingPicks(model, n, minEase, perTeam, maxTeams)` | Fixture Swing Picks - runs judged on the model's team ratings, not FPL's coarse 1-5 difficulty |
| `getCaptainOptions(model, playerIds, count)` | Captain options (next gameweek only) |
| `getCleanSheetOutlook(model, teamId)` | Clean Sheet Watch |
| `getNextGameweekVerdict(model, playerId)` | Player vs Next Opponent |

It's a rough model with sensible default weightings, not one fitted to
past results - treat the numbers as a way to compare players, not exact
predictions. FPL's own `ep_next` is shown next to it as a sense check.

## What's in `squad-tools.js`

Pure functions (no DOM, no network) used by My Squad and Price Changes:

| Function | What it does |
|---|---|
| `getSellingPrices(ids, bootstrap, transfers, chips)` | Purchase price from transfer history; FPL keeps half of any rise |
| `estimateFreeTransfers(history, entry, bootstrap)` | Replays the season: +1 per GW up to the cap, WC/FH weeks don't use any |
| `suggestTransfers(model, ids, bank, prices, freeTransfers)` | Best swaps one at a time, scored on best XI + captain over 4 GWs; flags whether a -4 pays |
| `planChips(model, ids, bootstrap, history)` | Best week for each unused chip in the current half-season window |
| `getLeagueOwnership(model, rivalPicks, myPicks)` / `chooseRivals` | Effective ownership among the 15 nearest rivals: threats and edges |
| `getPriceWatch(bootstrap)` / `getPriceOutlook(player)` | Risers and fallers from FPL's `price_change_percent` and projections |

The proxy allows `leagues-classic/` for league standings, alongside `entry` for team data.

## A known limitation worth remembering

`element-summary`'s `history_past` field only gives season-level totals
for previous years - no opponent breakdown. So "goal involvement vs this
opponent" can only be calculated from the *current* season with this API.

## Example usage

```js
import { loadDashboardData } from './js/fpl-data.js';
import { buildModel, getNextGameweekVerdict } from './js/model.js';

const { bootstrap, fixtures, liveByEvent } = await loadDashboardData();
const model = buildModel(bootstrap, fixtures, liveByEvent);

const player = bootstrap.elements.find((p) => p.web_name === 'Saka');
const { verdict, projection } = getNextGameweekVerdict(model, player.id);
console.log(verdict, projection.xPtsNext.toFixed(1)); // e.g. "Strong pick 5.2"
```
