// js/model.js
//
// Expected points (xPts) model. Built once per page load, then every
// section of the dashboard reads from it instead of re-scoring players.
//
// For each player and each of the next few gameweeks:
//
//   xPts = for every fixture the team has that gameweek:
//            appearance points       (chance of starting / coming on)
//          + goals   x position's goal value   (xG rate, scaled to the fixture)
//          + assists x 3                       (xA rate, scaled to the fixture)
//          + clean sheet chance x position's CS value   (Poisson: e^-goals expected against)
//          - goals conceded (DEF/GKP lose 1 per 2 conceded)
//          + defensive contribution points (chance of hitting the threshold)
//          + saves (GKP, 1 per 3)
//          + bonus and card rates
//          ... all multiplied by the chance the player is available.
//
// Blank gameweeks contribute 0, double gameweeks add both fixtures.
//
// This is a rough model, not a calibrated prediction - the weightings are
// sensible defaults, not fitted to past results. It's meant to put every
// player on the same scale (points) so the comparisons are fair.

const POSITIONS = { 1: 'GKP', 2: 'DEF', 3: 'MID', 4: 'FWD' };

// Defensive contribution thresholds (clearances, blocks, interceptions,
// tackles - plus recoveries for MID/FWD). Not exposed by the API.
const DC_THRESHOLDS = { DEF: 10, MID: 12, FWD: 12 };

// Fallback scoring, used only if the API's game_config.scoring is missing.
const DEFAULT_SCORING = {
  long_play: 2,
  short_play: 1,
  goals_scored: { GKP: 10, DEF: 6, MID: 5, FWD: 4 },
  assists: 3,
  clean_sheets: { GKP: 4, DEF: 4, MID: 1, FWD: 0 },
  goals_conceded: { GKP: -1, DEF: -1, MID: 0, FWD: 0 },
  saves: 1,
  yellow_cards: -1,
  defensive_contribution: { GKP: 0, DEF: 2, MID: 2, FWD: 2 },
};

const HORIZON_GWS = 5;
const HORIZON_WEIGHTS = [1, 0.9, 0.8, 0.7, 0.6]; // nearer gameweeks count more
const HOME_FACTOR = 1.1; // home sides score ~10% more, away sides ~10% less
const TEAM_PRIOR_GAMES = 4; // shrink team ratings toward average early on
const PLAYER_PRIOR_MINUTES = 450; // shrink per-90 rates toward position average
const RECENT_WEIGHT = 0.7; // recent starts vs season-long starts

// Tag cut-offs (percentile of weighted xPts within position)
const GET_PERCENTILE = 0.85;
const AVOID_PERCENTILE = 0.3;

// Clean sheet bands. The league-wide clean sheet rate is roughly 25-30%,
// so "Good chance" means clearly better than an average fixture.
const CS_GOOD = 0.35;
const CS_TOSSUP = 0.25;

// ---------------------------------------------------------------------
// Poisson helpers
// ---------------------------------------------------------------------

function poissonPmfs(mean) {
  const max = Math.max(20, Math.ceil(mean + 8 * Math.sqrt(mean + 1)));
  const pmfs = [Math.exp(-mean)];
  for (let x = 1; x <= max; x++) pmfs.push(pmfs[x - 1] * mean / x);
  return pmfs;
}

/** P(X >= threshold) for X ~ Poisson(mean). */
function poissonAtLeast(mean, threshold) {
  if (mean <= 0) return 0;
  const pmfs = poissonPmfs(mean);
  let below = 0;
  for (let x = 0; x < threshold && x < pmfs.length; x++) below += pmfs[x];
  return Math.max(0, 1 - below);
}

/** E[floor(X / k)] for X ~ Poisson(mean) - e.g. "-1 per 2 goals conceded". */
function poissonFloorDiv(mean, k) {
  if (mean <= 0) return 0;
  const pmfs = poissonPmfs(mean);
  let total = 0;
  for (let x = k; x < pmfs.length; x++) total += Math.floor(x / k) * pmfs[x];
  return total;
}

const num = (v) => parseFloat(v) || 0;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// ---------------------------------------------------------------------
// Building blocks
// ---------------------------------------------------------------------

function isPlayed(f) {
  return f.finished || f.finished_provisional;
}

/** Team attack/defence in expected goals per match, built from player xG/xGC. */
function buildTeamRatings(bootstrap, fixtures) {
  const ratings = new Map();
  for (const team of bootstrap.teams) {
    ratings.set(team.id, { xg: 0, xgcSum: 0, minutes: 0, games: 0 });
  }
  for (const f of fixtures) {
    if (!isPlayed(f)) continue;
    if (ratings.has(f.team_h)) ratings.get(f.team_h).games += 1;
    if (ratings.has(f.team_a)) ratings.get(f.team_a).games += 1;
  }
  for (const p of bootstrap.elements) {
    const r = ratings.get(p.team);
    if (!r) continue;
    r.xg += num(p.expected_goals);
    // Each player's xGC is "xG the team conceded while I was on the pitch",
    // so the minutes-weighted average across the squad is the team's rate.
    r.xgcSum += num(p.expected_goals_conceded);
    r.minutes += p.minutes || 0;
  }

  const raw = [...ratings.values()];
  const withGames = raw.filter((r) => r.games > 0);
  const avgAttack = withGames.length
    ? withGames.reduce((s, r) => s + r.xg / r.games, 0) / withGames.length
    : 1.35;
  const leagueAvg = avgAttack > 0 ? avgAttack : 1.35;

  // xG tells us which teams are stronger; actual goals tell us the overall
  // scoring level (xG can run a few % above real goals). Blend toward the
  // xG level early in the season when few matches have been played.
  let goals = 0;
  let teamMatches = 0;
  for (const f of fixtures) {
    if (!isPlayed(f) || f.team_h_score == null || f.team_a_score == null) continue;
    goals += f.team_h_score + f.team_a_score;
    teamMatches += 2;
  }
  const actualAvg = teamMatches ? goals / teamMatches : leagueAvg;
  const goalLevel = (teamMatches * actualAvg + 60 * leagueAvg) / (teamMatches + 60);

  const out = new Map();
  for (const [teamId, r] of ratings) {
    const n = r.games;
    const attackObs = n ? r.xg / n : leagueAvg;
    const defenceObs = r.minutes ? r.xgcSum / (r.minutes / 90) : leagueAvg;
    out.set(teamId, {
      games: n,
      attack: (n * attackObs + TEAM_PRIOR_GAMES * leagueAvg) / (n + TEAM_PRIOR_GAMES),
      defence: (n * defenceObs + TEAM_PRIOR_GAMES * leagueAvg) / (n + TEAM_PRIOR_GAMES),
    });
  }
  return { ratings: out, leagueAvg, goalLevel };
}

/** Expected goals for `teamId` in a fixture vs `opponentId`. */
function expectedGoals(teamRatings, leagueAvg, goalLevel, teamId, opponentId, isHome) {
  const t = teamRatings.get(teamId);
  const o = teamRatings.get(opponentId);
  if (!t || !o) return goalLevel;
  return goalLevel * (t.attack / leagueAvg) * (o.defence / leagueAvg) *
    (isHome ? HOME_FACTOR : 2 - HOME_FACTOR);
}

/** Map teamId -> Map eventId -> [fixture info], for the horizon gameweeks. */
function buildFixtureMap(bootstrap, fixtures, horizon, teamRatings, leagueAvg, goalLevel) {
  const map = new Map(bootstrap.teams.map((t) => [t.id, new Map(horizon.map((e) => [e, []]))]));
  const horizonSet = new Set(horizon);

  for (const f of fixtures) {
    if (f.event == null || !horizonSet.has(f.event) || isPlayed(f)) continue;
    for (const isHome of [true, false]) {
      const teamId = isHome ? f.team_h : f.team_a;
      const opponentId = isHome ? f.team_a : f.team_h;
      const goalsFor = expectedGoals(teamRatings, leagueAvg, goalLevel, teamId, opponentId, isHome);
      const goalsAgainst = expectedGoals(teamRatings, leagueAvg, goalLevel, opponentId, teamId, !isHome);
      map.get(teamId)?.get(f.event)?.push({
        fixture: f,
        opponentId,
        isHome,
        difficulty: isHome ? f.team_h_difficulty : f.team_a_difficulty,
        goalsFor,
        goalsAgainst,
        pCleanSheet: Math.exp(-goalsAgainst),
      });
    }
  }
  for (const byEvent of map.values()) {
    for (const list of byEvent.values()) {
      list.sort((a, b) => new Date(a.fixture.kickoff_time) - new Date(b.fixture.kickoff_time));
    }
  }
  return map;
}

/** Minutes-weighted per-90 averages by position, used as shrinkage priors. */
function buildPositionPriors(bootstrap) {
  const sums = {};
  for (const pos of Object.values(POSITIONS)) {
    sums[pos] = { minutes: 0, xg: 0, xa: 0, dc: 0, saves: 0, bonus: 0, yellow: 0 };
  }
  for (const p of bootstrap.elements) {
    const pos = POSITIONS[p.element_type];
    if (!pos || p.minutes < PLAYER_PRIOR_MINUTES) continue;
    const s = sums[pos];
    s.minutes += p.minutes;
    s.xg += num(p.expected_goals);
    s.xa += num(p.expected_assists);
    s.dc += num(p.defensive_contribution);
    s.saves += num(p.saves);
    s.bonus += num(p.bonus);
    s.yellow += num(p.yellow_cards);
  }
  const priors = {};
  for (const [pos, s] of Object.entries(sums)) {
    const per90 = (v) => (s.minutes ? v / (s.minutes / 90) : 0);
    priors[pos] = {
      xg: per90(s.xg), xa: per90(s.xa), dc: per90(s.dc),
      saves: per90(s.saves), bonus: per90(s.bonus), yellow: per90(s.yellow),
    };
  }
  return priors;
}

/** Per-90 rates for a player, shrunk toward the position average. */
function playerRates(p, prior) {
  const denom = (p.minutes + PLAYER_PRIOR_MINUTES) / 90;
  const shrink = (total, priorRate) => (total + priorRate * PLAYER_PRIOR_MINUTES / 90) / denom;
  return {
    xg: shrink(num(p.expected_goals), prior.xg),
    xa: shrink(num(p.expected_assists), prior.xa),
    dc: shrink(num(p.defensive_contribution), prior.dc),
    saves: shrink(num(p.saves), prior.saves),
    bonus: shrink(num(p.bonus), prior.bonus),
    yellow: shrink(num(p.yellow_cards), prior.yellow),
  };
}

/**
 * Chance of starting / coming off the bench, from the last few gameweeks
 * (live data) blended with the season-long start rate. Recent matters
 * more - a player dropped three weeks ago shouldn't still look nailed.
 */
function playingChances(p, teamGames, recent) {
  const seasonStart = teamGames ? clamp((p.starts || 0) / teamGames, 0, 1) : 0;
  const seasonSub = p.minutes > 0 && seasonStart < 1 ? 0.05 : 0;

  let pStart = seasonStart;
  let pSub = seasonSub;
  if (recent && recent.teamFixtures > 0) {
    const recentStart = clamp(recent.starts / recent.teamFixtures, 0, 1);
    const recentSub = clamp(recent.subApps / recent.teamFixtures, 0, 1);
    pStart = RECENT_WEIGHT * recentStart + (1 - RECENT_WEIGHT) * seasonStart;
    pSub = RECENT_WEIGHT * recentSub + (1 - RECENT_WEIGHT) * seasonSub;
  }
  pSub = Math.min(pSub, 1 - pStart);

  const minsPerStart = p.starts > 0 ? clamp(p.minutes / p.starts, 45, 90) : 70;
  return { pStart, pSub, minsPerStart };
}

const OUT_STATUS_LABELS = { i: 'Injured', s: 'Suspended', u: 'Unavailable', n: 'Not available' };

/**
 * Availability for the gameweek `k` steps ahead (0 = next gameweek).
 * Uses FPL's chance-of-playing for next round, then assumes a flagged
 * player recovers 25 points per gameweek after that - unless they've
 * left the club ('u').
 */
function availability(p, k) {
  if (p.status === 'u') return 0;
  let chance = p.chance_of_playing_next_round;
  if (chance == null) chance = p.status in OUT_STATUS_LABELS ? 0 : 100;
  return clamp(chance / 100 + 0.25 * k, 0, 1);
}

/** Expected points for one fixture, plus a breakdown for explanations. */
function fixtureXPts(pos, rates, chances, teamRating, fx, scoring) {
  const { pStart, pSub, minsPerStart } = chances;
  const expMinutes = pStart * minsPerStart + pSub * 20;
  const frac = expMinutes / 90;
  const attackScale = teamRating && teamRating.attack > 0 ? fx.goalsFor / teamRating.attack : 1;
  const defenceScale = teamRating && teamRating.defence > 0 ? fx.goalsAgainst / teamRating.defence : 1;
  const startFrac = minsPerStart / 90;

  const appearance = pStart * scoring.long_play + pSub * scoring.short_play;
  const goals = rates.xg * attackScale * frac * (scoring.goals_scored[pos] ?? 0);
  const assists = rates.xa * attackScale * frac * scoring.assists;
  const cleanSheet = pStart * fx.pCleanSheet * (scoring.clean_sheets[pos] ?? 0);
  const conceded = pStart * poissonFloorDiv(fx.goalsAgainst * startFrac, 2) * (scoring.goals_conceded[pos] ?? 0);

  const dcThreshold = DC_THRESHOLDS[pos];
  const pDefCon = dcThreshold ? poissonAtLeast(rates.dc * startFrac, dcThreshold) : 0;
  const defCon = pStart * pDefCon * (scoring.defensive_contribution[pos] ?? 0);

  const saves = pos === 'GKP'
    ? pStart * poissonFloorDiv(rates.saves * startFrac * defenceScale, 3) * scoring.saves
    : 0;
  const bonus = rates.bonus * frac;
  const cards = rates.yellow * frac * scoring.yellow_cards;

  const total = appearance + goals + assists + cleanSheet + conceded + defCon + saves + bonus + cards;
  return { total, appearance, goals, assists, cleanSheet, conceded, defCon, saves, bonus, cards, pDefCon };
}

/** Recent starts/sub appearances per player from event live data. */
function buildRecentAppearances(liveByEvent, fixtures, bootstrap) {
  const teamFixturesByEvent = new Map();
  for (const f of fixtures) {
    if (f.event == null || !isPlayed(f)) continue;
    if (!teamFixturesByEvent.has(f.event)) teamFixturesByEvent.set(f.event, new Map());
    const m = teamFixturesByEvent.get(f.event);
    m.set(f.team_h, (m.get(f.team_h) || 0) + 1);
    m.set(f.team_a, (m.get(f.team_a) || 0) + 1);
  }

  const teamOf = new Map(bootstrap.elements.map((p) => [p.id, p.team]));
  const recent = new Map();
  for (const [eventId, live] of liveByEvent) {
    const teamFixtures = teamFixturesByEvent.get(eventId);
    if (!teamFixtures || !live) continue;
    for (const [playerId, stats] of live) {
      const teamCount = teamFixtures.get(teamOf.get(playerId)) || 0;
      if (teamCount === 0) continue; // blank gameweek for this team
      const r = recent.get(playerId) || { starts: 0, subApps: 0, teamFixtures: 0, gameweeks: 0 };
      r.starts += Math.min(stats.starts || 0, teamCount);
      if ((stats.starts || 0) === 0 && stats.minutes > 0) r.subApps += 1;
      r.teamFixtures += teamCount;
      r.gameweeks += 1;
      recent.set(playerId, r);
    }
  }
  return recent;
}

// ---------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------

/**
 * Builds the model. `liveByEvent` is a Map eventId -> Map playerId ->
 * { minutes, starts } for the last few finished gameweeks (may be empty,
 * in which case season-long start rates are used).
 */
export function buildModel(bootstrap, fixtures, liveByEvent = new Map()) {
  const scoring = { ...DEFAULT_SCORING, ...(bootstrap.game_config?.scoring || {}) };

  const nextEvent = bootstrap.events.find((e) => e.is_next);
  const horizon = nextEvent
    ? bootstrap.events.filter((e) => e.id >= nextEvent.id).slice(0, HORIZON_GWS).map((e) => e.id)
    : [];

  const { ratings: teamRatings, leagueAvg, goalLevel } = buildTeamRatings(bootstrap, fixtures);
  const fixtureMap = buildFixtureMap(bootstrap, fixtures, horizon, teamRatings, leagueAvg, goalLevel);
  const priors = buildPositionPriors(bootstrap);
  const recentByPlayer = buildRecentAppearances(liveByEvent, fixtures, bootstrap);

  const projections = new Map();
  for (const p of bootstrap.elements) {
    const pos = POSITIONS[p.element_type];
    if (!pos) continue;

    const teamRating = teamRatings.get(p.team);
    const rates = playerRates(p, priors[pos]);
    const recent = recentByPlayer.get(p.id) || null;
    const baseChances = playingChances(p, teamRating ? teamRating.games : 0, recent);
    const teamFixtures = fixtureMap.get(p.team);

    const byEvent = horizon.map((eventId, k) => {
      const avail = availability(p, k);
      const chances = { ...baseChances, pStart: baseChances.pStart * avail, pSub: baseChances.pSub * avail };
      const fxList = teamFixtures ? teamFixtures.get(eventId) : [];
      const perFixture = fxList.map((fx) => ({ fx, ...fixtureXPts(pos, rates, chances, teamRating, fx, scoring) }));
      return {
        eventId,
        availability: avail,
        fixtureCount: fxList.length,
        fixtures: perFixture,
        xPts: perFixture.reduce((s, f) => s + f.total, 0),
      };
    });

    projections.set(p.id, {
      player: p,
      pos,
      rates,
      recent,
      pStart: baseChances.pStart,
      pSub: baseChances.pSub,
      byEvent,
      xPtsNext: byEvent.length ? byEvent[0].xPts : 0,
      xPtsHorizon: byEvent.reduce((s, e) => s + e.xPts, 0),
      weightedXPts: byEvent.reduce((s, e, k) => s + e.xPts * HORIZON_WEIGHTS[k], 0),
    });
  }

  const model = { bootstrap, horizon, nextEventId: horizon[0] ?? null, teamRatings, leagueAvg, goalLevel, fixtureMap, projections };
  assignTagsAndReasons(model);
  return model;
}

/**
 * Comparison pool per position: players getting regular minutes, so a
 * percentile means "compared with realistic options", not with the
 * dozens of squad players who never play.
 */
function regularsPool(model, pos) {
  if (!model._pools) model._pools = new Map();
  if (!model._pools.has(pos)) {
    const pool = [...model.projections.values()].filter((pr) => {
      const games = model.teamRatings.get(pr.player.team)?.games || 0;
      return pr.pos === pos && games > 0 && pr.player.minutes >= games * 90 * 0.25;
    });
    model._pools.set(pos, {
      weighted: pool.map((pr) => pr.weightedXPts).sort((a, b) => a - b),
      next: pool.map((pr) => pr.xPtsNext).sort((a, b) => a - b),
    });
  }
  return model._pools.get(pos);
}

function percentileIn(sorted, value) {
  if (!sorted.length) return 0;
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  return lo / sorted.length;
}

function assignTagsAndReasons(model) {
  const { horizon } = model;
  for (const pr of model.projections.values()) {
    const p = pr.player;
    const reasons = [];

    const nextAvail = horizon.length ? pr.byEvent[0].availability : 1;
    const isFlagged = nextAvail < 0.75;
    if (isFlagged) {
      reasons.push(p.news || OUT_STATUS_LABELS[p.status] || 'Flagged as a doubt for the next match');
    }

    if (horizon.length) {
      reasons.push(`${pr.xPtsNext.toFixed(1)} xPts next GW · ${pr.xPtsHorizon.toFixed(1)} over the next ${horizon.length}`);
    }

    for (const e of pr.byEvent) {
      if (e.fixtureCount >= 2) reasons.push(`Double gameweek in GW ${e.eventId}`);
      else if (e.fixtureCount === 0) reasons.push(`Blank in GW ${e.eventId} - no fixture`);
    }

    const recent = pr.recent;
    if (p.minutes > 0 && pr.pStart < 0.6) {
      reasons.push(recent && recent.teamFixtures
        ? `Rotation risk - started ${recent.starts} of the last ${recent.teamFixtures} matches`
        : 'Rotation risk - not a regular starter');
    } else if (pr.pStart >= 0.9) {
      reasons.push(recent && recent.teamFixtures
        ? `Nailed - started ${recent.starts} of the last ${recent.teamFixtures} matches`
        : 'Nailed-on starter');
    }

    const nextFx = pr.byEvent[0]?.fixtures[0];
    if (nextFx && (pr.pos === 'DEF' || pr.pos === 'GKP') && nextFx.fx.pCleanSheet >= CS_GOOD) {
      reasons.push(`Strong clean-sheet chance next GW (${Math.round(nextFx.fx.pCleanSheet * 100)}%)`);
    }
    if (nextFx && nextFx.pDefCon >= 0.35) {
      reasons.push(`Hits the defensive contribution bonus in ~${Math.round(nextFx.pDefCon * 100)}% of starts`);
    }

    const roles = [];
    if (p.penalties_order === 1) roles.push('penalties');
    if (p.direct_freekicks_order === 1) roles.push('free kicks');
    if (p.corners_and_indirect_freekicks_order === 1) roles.push('corners');
    if (roles.length) reasons.push(`On ${roles.join(', ')}`);

    const pool = regularsPool(model, pr.pos);
    const percentile = percentileIn(pool.weighted, pr.weightedXPts);

    let tag;
    if (isFlagged || percentile < AVOID_PERCENTILE) tag = 'Avoid';
    else if (percentile >= GET_PERCENTILE) tag = 'Get';
    else tag = 'Monitor';

    const ownership = num(p.selected_by_percent);
    if (tag === 'Get' && ownership < 10) {
      reasons.push(`Only ${ownership}% owned - a differential the numbers back`);
    }

    pr.percentile = percentile;
    pr.isFlagged = isFlagged;
    pr.tag = tag;
    pr.reasons = reasons;
    pr.ownership = ownership;
  }
}

export function getProjection(model, playerId) {
  return model.projections.get(playerId) || null;
}

/** Top players at a position by weighted xPts, excluding Avoid-tagged. */
export function getTopByPosition(model, elementType, count = 5) {
  const pos = POSITIONS[elementType];
  return [...model.projections.values()]
    .filter((pr) => pr.pos === pos && pr.tag !== 'Avoid')
    .sort((a, b) => b.weightedXPts - a.weightedXPts)
    .slice(0, count);
}

/**
 * Low-owned players the model rates highly, built on season-long
 * underlying numbers (xG, xA, defensive actions, minutes) rather than
 * recent points. To qualify a player must:
 *   - be under `ownershipCeiling`% owned
 *   - have a real sample: 540+ minutes, starting 60%+ of the team's games
 *   - be starting now (70%+ chance from recent starts)
 *   - rank in the top 15% of regulars at his position on xPts
 * Ranked by xPts percentile within position, so defenders and attackers
 * compete fairly, with at most 2 players per club.
 */
export function getDifferentials(model, count = 8, ownershipCeiling = 10) {
  const perClub = new Map();
  const picks = [];
  const candidates = [...model.projections.values()]
    .filter((pr) => {
      const games = model.teamRatings.get(pr.player.team)?.games || 0;
      return pr.ownership < ownershipCeiling &&
        pr.tag === 'Get' &&
        pr.player.minutes >= 540 &&
        games > 0 && (pr.player.starts || 0) / games >= 0.6 &&
        pr.pStart >= 0.7;
    })
    .sort((a, b) => b.percentile - a.percentile || b.weightedXPts - a.weightedXPts);

  for (const pr of candidates) {
    const n = perClub.get(pr.player.team) || 0;
    if (n >= 2) continue;
    perClub.set(pr.player.team, n + 1);
    picks.push({ ...pr, evidence: getDifferentialEvidence(model, pr) });
    if (picks.length >= count) break;
  }
  return picks;
}

/**
 * The numbers behind a differential pick, in plain language: how often
 * he starts, his underlying output, and whether his actual returns are
 * running behind his chances (due a return) or ahead of them (may cool).
 */
export function getDifferentialEvidence(model, pr) {
  const p = pr.player;
  const games = model.teamRatings.get(p.team)?.games || 0;
  const xgi = num(p.expected_goal_involvements);
  const returns = (p.goals_scored || 0) + (p.assists || 0);
  const gap = xgi - returns;
  const xgi90 = p.minutes ? xgi / (p.minutes / 90) : 0;
  const nextFx = pr.byEvent[0]?.fixtures[0];

  let signal;
  let signalType;
  if (gap >= 1.5) {
    signal = `Due a return: ${xgi.toFixed(1)} expected goals + assists, but only ${returns} so far`;
    signalType = 'good';
  } else if (gap <= -2) {
    signal = `Returns running ahead of his chances (${returns} goals + assists from ${xgi.toFixed(1)} expected) - may cool off`;
    signalType = 'risk';
  } else if ((pr.pos === 'DEF' || pr.pos === 'MID') && nextFx && nextFx.pDefCon >= 0.35) {
    signal = `Earns defensive contribution points in ~${Math.round(nextFx.pDefCon * 100)}% of starts`;
    signalType = 'good';
  } else if ((pr.pos === 'DEF' || pr.pos === 'GKP') && nextFx && nextFx.fx.pCleanSheet >= 0.3) {
    signal = `${Math.round(nextFx.fx.pCleanSheet * 100)}% clean sheet chance next gameweek`;
    signalType = 'good';
  } else {
    signal = `Returns in line with his chances (${returns} goals + assists from ${xgi.toFixed(1)} expected)`;
    signalType = 'neutral';
  }

  return {
    starts: p.starts || 0,
    games,
    xgi90,
    xPtsHorizon: pr.xPtsHorizon,
    horizonGws: pr.byEvent.length,
    signal,
    signalType,
  };
}

/**
 * Teams with the easiest runs over their next `n` gameweeks, relative to
 * their own strength. For each fixture, compares the goals they're
 * expected to score and concede with what they'd expect against an
 * average opponent at a neutral ground. `ease` 1.2 means the run is about
 * 20% kinder than average. Runs with a blank gameweek are skipped.
 *
 * Uses the model's team ratings rather than FPL's 1-5 difficulty, which
 * is too coarse to separate teams (most fixtures are rated 3).
 */
export function getFixtureSwingPicks(model, n = 3, minEase = 1.1, playersPerTeam = 2, maxTeams = 4) {
  const events = model.horizon.slice(0, n);
  if (events.length < n) return [];

  return model.bootstrap.teams
    .map((team) => {
      const rating = model.teamRatings.get(team.id);
      const lists = events.map((e) => model.fixtureMap.get(team.id).get(e));
      if (!rating || lists.some((list) => list.length === 0)) return null;
      const neutralFor = model.goalLevel * rating.attack / model.leagueAvg;
      const neutralAgainst = model.goalLevel * rating.defence / model.leagueAvg;
      const all = lists.flat();
      const ease = all.reduce((s, fx) =>
        s + (fx.goalsFor / neutralFor + neutralAgainst / fx.goalsAgainst) / 2, 0) / all.length;
      const avgDifficulty = all.reduce((s, fx) => s + fx.difficulty, 0) / all.length;
      return { team, ease, avgDifficulty };
    })
    .filter((entry) => entry && entry.ease >= minEase)
    .sort((a, b) => b.ease - a.ease)
    .slice(0, maxTeams)
    .map(({ team, ease, avgDifficulty }) => ({
      team,
      ease,
      avgDifficulty,
      players: [...model.projections.values()]
        .filter((pr) => pr.player.team === team.id && pr.tag !== 'Avoid')
        .sort((a, b) => b.weightedXPts - a.weightedXPts)
        .slice(0, playersPerTeam),
    }))
    .filter((entry) => entry.players.length > 0);
}

/** Captaincy is a one-gameweek call: rank by next-GW xPts only. */
export function getCaptainOptions(model, playerIds, count = 3) {
  return playerIds
    .map((id) => model.projections.get(id))
    .filter(Boolean)
    .sort((a, b) => b.xPtsNext - a.xPtsNext)
    .slice(0, count);
}

/** Clean sheet chances for a team's fixtures in the next gameweek. */
export function getCleanSheetOutlook(model, teamId) {
  if (model.nextEventId == null) return null;
  const list = model.fixtureMap.get(teamId)?.get(model.nextEventId) || [];
  if (!list.length) return { eventId: model.nextEventId, fixtures: [], verdict: 'Blank' };

  const avg = list.reduce((s, fx) => s + fx.pCleanSheet, 0) / list.length;
  let verdict;
  if (avg >= CS_GOOD) verdict = 'Good chance';
  else if (avg >= CS_TOSSUP) verdict = 'Toss-up';
  else verdict = 'Unlikely';

  return { eventId: model.nextEventId, fixtures: list, verdict, pCleanSheet: avg };
}

/** Selection verdict for next gameweek, relative to the player's position. */
export function getNextGameweekVerdict(model, playerId) {
  const pr = model.projections.get(playerId);
  if (!pr || model.nextEventId == null) return { verdict: 'No upcoming gameweek', projection: pr };

  const next = pr.byEvent[0];
  if (next.fixtureCount === 0) {
    return { verdict: `Blank - no fixture in GW ${next.eventId}`, projection: pr };
  }
  if (pr.isFlagged) return { verdict: 'Risky pick', projection: pr };

  const percentile = percentileIn(regularsPool(model, pr.pos).next, pr.xPtsNext);
  let verdict;
  if (percentile >= GET_PERCENTILE) verdict = 'Strong pick';
  else if (percentile >= 0.5) verdict = 'Reasonable pick';
  else verdict = 'Risky pick';

  return { verdict, percentile, projection: pr };
}
