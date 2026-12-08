// js/fpl-data.js
//
// Fetches and normalizes data from the FPL API (via the Netlify proxy
// function, since the real API blocks direct browser requests with CORS).
//
// Data sources used:
//   - bootstrap-static/        -> all players, teams, gameweeks
//   - fixtures/                -> every match, past and upcoming
//   - element-summary/{id}/    -> one player's per-gameweek history + upcoming fixtures
//   - event/{id}/live/         -> every player's stats for one gameweek (recent minutes)
//   - team/set-piece-notes/    -> official set-piece taker notes (often sparse early season)
//
// The expected points model that scores players lives in model.js.

const PROXY_BASE = '/.netlify/functions/fpl-proxy?path=';

// In-memory cache so we don't re-fetch the same data multiple times per
// page load. This resets on page refresh - that's fine, FPL data doesn't
// need to be more fresh than that.
const cache = {
  bootstrap: null,
  fixtures: null,
  setPieceNotes: null,
  elementSummaries: new Map(), // playerId -> summary data
};

async function fetchFromProxy(path) {
  const response = await fetch(PROXY_BASE + encodeURIComponent(path));
  if (!response.ok) {
    throw new Error(`Failed to fetch ${path}: ${response.status}`);
  }
  return response.json();
}

/**
 * Fetches the core dataset: all players, all teams, all gameweeks.
 * This is the foundation almost everything else builds on.
 */
export async function getBootstrapData() {
  if (!cache.bootstrap) {
    cache.bootstrap = await fetchFromProxy('bootstrap-static/');
  }
  return cache.bootstrap;
}

/**
 * Fetches every fixture in the season - past results and future matches.
 */
export async function getFixtures() {
  if (!cache.fixtures) {
    cache.fixtures = await fetchFromProxy('fixtures/');
  }
  return cache.fixtures;
}

/**
 * Fetches a single player's detailed history: their per-gameweek stats
 * this season (with opponent_team on each entry), past-season summaries,
 * and their remaining fixtures.
 */
export async function getElementSummary(playerId) {
  if (!cache.elementSummaries.has(playerId)) {
    const data = await fetchFromProxy(`element-summary/${playerId}/`);
    cache.elementSummaries.set(playerId, data);
  }
  return cache.elementSummaries.get(playerId);
}

/**
 * Fetches official set-piece taker notes. Note: early in the season this
 * is often just placeholder text ("Check back for additional notes soon")
 * for every team - see getSetPieceTakersFromPlayerData() below for a more
 * reliable source using data you already have.
 */
export async function getSetPieceNotes() {
  if (!cache.setPieceNotes) {
    cache.setPieceNotes = await fetchFromProxy('team/set-piece-notes/');
  }
  return cache.setPieceNotes;
}

/**
 * Fetches every player's stats for one gameweek, slimmed down to what the
 * model needs: Map playerId -> { minutes, starts }.
 */
export async function getEventLive(eventId) {
  const data = await fetchFromProxy(`event/${eventId}/live/`);
  return new Map(data.elements.map((e) => [e.id, { minutes: e.stats.minutes, starts: e.stats.starts }]));
}

const RECENT_GAMEWEEKS = 4;

/**
 * Loads everything needed to power the dashboard in one call.
 * Returns { bootstrap, fixtures, liveByEvent } where liveByEvent holds
 * the last few finished gameweeks (used to judge who's starting lately).
 * Set-piece takers come from player data in bootstrap, so the set-piece
 * notes endpoint isn't fetched here.
 */
export async function loadDashboardData() {
  const [bootstrap, fixtures] = await Promise.all([
    getBootstrapData(),
    getFixtures(),
  ]);

  // Recent minutes are a nice-to-have: if any gameweek fails to load, the
  // model falls back to season-long start rates instead of breaking the page.
  const recentEventIds = bootstrap.events
    .filter((e) => e.finished)
    .slice(-RECENT_GAMEWEEKS)
    .map((e) => e.id);
  const results = await Promise.allSettled(recentEventIds.map((id) => getEventLive(id)));
  const liveByEvent = new Map();
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') liveByEvent.set(recentEventIds[i], r.value);
  });

  return { bootstrap, fixtures, liveByEvent };
}

/**
 * True for a fixture that hasn't been played yet AND has actually been
 * scheduled. Postponed / not-yet-rearranged matches come back from the
 * API with event: null and kickoff_time: null - new Date(null) is 1970,
 * so without this check they'd sort to the front and be treated as a
 * team's "next" fixture.
 */
function isScheduledUpcoming(f) {
  return !f.finished && f.event != null && f.kickoff_time != null;
}

// ---------------------------------------------------------------------
// League table
// ---------------------------------------------------------------------

/**
 * Computes the league table from match results. The FPL API has no
 * standings endpoint, so this is built directly from fixture data.
 *
 * By counting any fixture that has started (not just ones marked
 * "finished"), the table reflects live scores while matches are in
 * progress - not just after full time.
 *
 * @param {string} filter - 'all' (default), 'home', or 'away'. 'home'
 *   only counts each team's home fixtures toward their record, 'away'
 *   only counts their away fixtures - useful for spotting home/away form.
 */
export function getLeagueTable(bootstrap, fixtures, filter = 'all') {
  const table = new Map();

  for (const team of bootstrap.teams) {
    table.set(team.id, {
      team,
      played: 0,
      won: 0,
      drawn: 0,
      lost: 0,
      goalsFor: 0,
      goalsAgainst: 0,
      points: 0,
    });
  }

  const includeHome = filter !== 'away';
  const includeAway = filter !== 'home';

  for (const fixture of fixtures) {
    if (!fixture.started) continue;

    const hs = fixture.team_h_score;
    const as = fixture.team_a_score;
    if (hs == null || as == null) continue;

    if (includeHome) {
      const home = table.get(fixture.team_h);
      home.played += 1;
      home.goalsFor += hs;
      home.goalsAgainst += as;
      if (hs > as) { home.won += 1; home.points += 3; }
      else if (hs < as) { home.lost += 1; }
      else { home.drawn += 1; home.points += 1; }
    }

    if (includeAway) {
      const away = table.get(fixture.team_a);
      away.played += 1;
      away.goalsFor += as;
      away.goalsAgainst += hs;
      if (as > hs) { away.won += 1; away.points += 3; }
      else if (as < hs) { away.lost += 1; }
      else { away.drawn += 1; away.points += 1; }
    }
  }

  return [...table.values()]
    .map((row) => ({ ...row, goalDifference: row.goalsFor - row.goalsAgainst }))
    .sort((a, b) =>
      b.points - a.points ||
      b.goalDifference - a.goalDifference ||
      b.goalsFor - a.goalsFor
    );
}

/**
 * True if any fixture in the current gameweek is currently in progress
 * (started but not yet finished). Used to show a "Live" indicator.
 */
export function isGameweekLive(bootstrap, fixtures) {
  const gwFixtures = getCurrentGameweekFixtures(bootstrap, fixtures);
  return gwFixtures.some((f) => f.started && !f.finished_provisional);
}

// ---------------------------------------------------------------------
// Current gameweek fixtures (for the live scores ticker)
// ---------------------------------------------------------------------

/**
 * Returns every fixture belonging to the current gameweek, in kickoff
 * order, regardless of whether it's finished, in progress, or upcoming.
 * `started` and `finished_provisional` on each fixture indicate live
 * status; `team_h_score`/`team_a_score` update during play.
 */
export function getCurrentGameweekFixtures(bootstrap, fixtures) {
  const currentEvent = bootstrap.events.find((e) => e.is_current) ||
    bootstrap.events.find((e) => e.is_next);
  if (!currentEvent) return [];

  return fixtures
    .filter((f) => f.event === currentEvent.id)
    .sort((a, b) => new Date(a.kickoff_time) - new Date(b.kickoff_time));
}

/**
 * Fetches basic public info about an FPL manager (team name, manager name,
 * overall rank, etc.) - no login required, just their Team ID.
 */
export async function getEntryInfo(entryId) {
  return fetchFromProxy(`entry/${entryId}/`);
}

/**
 * Fetches an FPL manager's squad picks for a given gameweek - which 15
 * players, who's captain/vice-captain, and who's on the bench. Public
 * data, no login required.
 */
export async function getEntryPicks(entryId, eventId) {
  return fetchFromProxy(`entry/${entryId}/event/${eventId}/picks/`);
}

/**
 * A manager's season so far: points, bank and transfers per gameweek,
 * plus which chips they've played and when.
 */
export async function getEntryHistory(entryId) {
  return fetchFromProxy(`entry/${entryId}/history/`);
}

/**
 * Every transfer a manager has made this season, with the price paid -
 * used to work out selling prices.
 */
export async function getEntryTransfers(entryId) {
  return fetchFromProxy(`entry/${entryId}/transfers/`);
}

/**
 * First page (up to 50 managers) of a classic league's standings.
 */
export async function getLeagueStandings(leagueId) {
  return fetchFromProxy(`leagues-classic/${leagueId}/standings/`);
}

// ---------------------------------------------------------------------
// Set-piece takers
// ---------------------------------------------------------------------

/**
 * Builds a set-piece taker list per team directly from player data
 * (penalties_order, direct_freekicks_order, corners_and_indirect_freekicks_order).
 * This is more reliable early in the season than the notes endpoint, which
 * is often unpopulated until injuries/rotation force an update.
 *
 * Returns a Map<teamId, { penalties: [...players sorted by order], freeKicks: [...], corners: [...] }>
 */
export function getSetPieceTakersFromPlayerData(bootstrap) {
  const takersByTeam = new Map();

  for (const team of bootstrap.teams) {
    takersByTeam.set(team.id, { penalties: [], freeKicks: [], corners: [] });
  }

  for (const player of bootstrap.elements) {
    const entry = takersByTeam.get(player.team);
    if (!entry) continue;

    if (player.penalties_order != null) {
      entry.penalties.push({ player, order: player.penalties_order });
    }
    if (player.direct_freekicks_order != null) {
      entry.freeKicks.push({ player, order: player.direct_freekicks_order });
    }
    if (player.corners_and_indirect_freekicks_order != null) {
      entry.corners.push({ player, order: player.corners_and_indirect_freekicks_order });
    }
  }

  for (const entry of takersByTeam.values()) {
    entry.penalties.sort((a, b) => a.order - b.order);
    entry.freeKicks.sort((a, b) => a.order - b.order);
    entry.corners.sort((a, b) => a.order - b.order);
  }

  return takersByTeam;
}

/**
 * Finds a team's next unplayed fixture, along with the opponent's ID and
 * whether the team is playing at home.
 */
export function getNextFixture(teamId, fixtures) {
  const upcoming = fixtures
    .filter((f) => isScheduledUpcoming(f) && (f.team_h === teamId || f.team_a === teamId))
    .sort((a, b) => new Date(a.kickoff_time) - new Date(b.kickoff_time));

  if (upcoming.length === 0) return null;

  const fixture = upcoming[0];
  const isHome = fixture.team_h === teamId;
  const opponentId = isHome ? fixture.team_a : fixture.team_h;

  return { fixture, isHome, opponentId };
}

/**
 * Returns a team's next N upcoming fixtures with FPL's own difficulty
 * rating (1 = easiest, 5 = hardest) from that team's point of view.
 * Used for the fixture difficulty ticker.
 */
export function getUpcomingFixturesWithDifficulty(teamId, fixtures, n = 5) {
  return fixtures
    .filter((f) => isScheduledUpcoming(f) && (f.team_h === teamId || f.team_a === teamId))
    .sort((a, b) => new Date(a.kickoff_time) - new Date(b.kickoff_time))
    .slice(0, n)
    .map((f) => {
      const isHome = f.team_h === teamId;
      return {
        opponentId: isHome ? f.team_a : f.team_h,
        difficulty: isHome ? f.team_h_difficulty : f.team_a_difficulty,
        isHome,
      };
    });
}

// ---------------------------------------------------------------------
// Player history against a specific opponent
// ---------------------------------------------------------------------

/**
 * Filters a player's current-season match history down to games played
 * against a specific opponent team, and summarizes goal involvement.
 *
 * Note: element-summary's "history_past" (previous seasons) does NOT
 * include opponent-level detail, only season totals - so this can only
 * cover the current season using the standard FPL API.
 */
export function getHistoryAgainstOpponent(elementSummary, opponentTeamId) {
  const matches = elementSummary.history.filter((gw) => gw.opponent_team === opponentTeamId);

  const totals = matches.reduce(
    (acc, gw) => {
      acc.minutes += gw.minutes;
      acc.goals += gw.goals_scored;
      acc.assists += gw.assists;
      acc.expectedGoalInvolvements += parseFloat(gw.expected_goal_involvements || 0);
      return acc;
    },
    { minutes: 0, goals: 0, assists: 0, expectedGoalInvolvements: 0 }
  );

  return {
    matches,
    matchCount: matches.length,
    totals,
    isSmallSample: matches.length < 2 || totals.minutes < 90,
  };
}
