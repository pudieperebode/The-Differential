// js/squad-tools.js
//
// Decision tools built on top of the expected points model (model.js):
//   - selling prices and free transfers (from public entry data)
//   - transfer suggestions, scored on what your best XI would actually
//     score, not on one player's points in isolation
//   - chip planner (Bench Boost, Triple Captain, Free Hit, Wildcard)
//   - mini-league ownership (who your rivals own and captain)
//   - price change watch (from FPL's own price change projections)
//
// All functions here are pure: they take data, return results, and never
// touch the DOM or the network.

const TRANSFER_HORIZON = 4; // gameweeks a transfer is judged over
const HIT_COST = 4;
const HIT_MARGIN = 1; // a -4 only "pays" if the model gains at least 5
const SAVE_THRESHOLD = 1.5; // below this gain, banking the transfer is fine
const CANDIDATES_PER_SLOT = 8;

// ---------------------------------------------------------------------
// Money and transfers
// ---------------------------------------------------------------------

export function formatPrice(tenths) {
  return `£${(tenths / 10).toFixed(1)}m`;
}

/**
 * Selling price for every player in the squad. FPL keeps half of any
 * price rise (rounded down to £0.1m), and a price fall is passed on in
 * full. Purchase price comes from the most recent transfer in; players
 * kept from the original squad are assumed bought at their start price.
 * Free Hit transfers are ignored because the squad reverts afterwards.
 *
 * Returns Map playerId -> { purchase, now, sell, isEstimate }.
 */
export function getSellingPrices(squadIds, bootstrap, transfers, chips) {
  const freeHitEvents = new Set((chips || []).filter((c) => c.name === 'freehit').map((c) => c.event));
  const byId = new Map(bootstrap.elements.map((p) => [p.id, p]));
  const latestIn = new Map();

  const sorted = [...(transfers || [])].sort((a, b) => new Date(b.time) - new Date(a.time));
  for (const t of sorted) {
    if (freeHitEvents.has(t.event)) continue;
    if (!latestIn.has(t.element_in)) latestIn.set(t.element_in, t.element_in_cost);
  }

  const prices = new Map();
  for (const id of squadIds) {
    const p = byId.get(id);
    if (!p) continue;
    const now = p.now_cost;
    const hasTransfer = latestIn.has(id);
    const purchase = hasTransfer ? latestIn.get(id) : now - (p.cost_change_start || 0);
    const sell = now <= purchase ? now : purchase + Math.floor((now - purchase) / 2);
    prices.set(id, { purchase, now, sell, isEstimate: !transfers || !hasTransfer });
  }
  return prices;
}

/**
 * Free transfers available for the next deadline, replaying the season:
 * +1 per gameweek, banked up to the cap, used transfers deducted, and
 * Wildcard / Free Hit gameweeks leaving the count untouched.
 */
export function estimateFreeTransfers(history, entry, bootstrap) {
  if (!history || !history.current) return null;
  const maxFree = (bootstrap.game_settings?.max_extra_free_transfers ?? 4) + 1;
  const chipByEvent = new Map((history.chips || []).map((c) => [c.event, c.name]));
  const started = entry?.started_event ?? 1;

  let free = 1;
  const rows = [...history.current].filter((r) => r.event > started).sort((a, b) => a.event - b.event);
  for (const row of rows) {
    const chip = chipByEvent.get(row.event);
    if (chip !== 'wildcard' && chip !== 'freehit') {
      free = Math.max(0, free - (row.event_transfers || 0));
    }
    free = Math.min(maxFree, free + 1);
  }
  return { free, max: maxFree };
}

// ---------------------------------------------------------------------
// Team-level expected points
// ---------------------------------------------------------------------

/**
 * Best legal starting XI for one gameweek (1 GKP, 3+ DEF, 2+ MID, 1+ FWD)
 * plus the captain's extra points. Greedy is optimal here: take the
 * position minimums first, then the best of the rest.
 */
function bestXI(projections, gwIndex) {
  const pts = (pr) => pr.byEvent[gwIndex]?.xPts ?? 0;
  const byPos = { GKP: [], DEF: [], MID: [], FWD: [] };
  for (const pr of projections) byPos[pr.pos].push(pr);
  for (const list of Object.values(byPos)) list.sort((a, b) => pts(b) - pts(a));

  const xi = [];
  if (byPos.GKP[0]) xi.push(byPos.GKP[0]);
  xi.push(...byPos.DEF.slice(0, 3), ...byPos.MID.slice(0, 2), ...byPos.FWD.slice(0, 1));
  const rest = [...byPos.DEF.slice(3), ...byPos.MID.slice(2), ...byPos.FWD.slice(1)]
    .sort((a, b) => pts(b) - pts(a));
  xi.push(...rest.slice(0, 11 - xi.length));

  const xiSet = new Set(xi);
  const bench = projections.filter((pr) => !xiSet.has(pr));
  const captain = xi.reduce((best, pr) => (!best || pts(pr) > pts(best) ? pr : best), null);
  const xiPoints = xi.reduce((s, pr) => s + pts(pr), 0);
  const captainPoints = captain ? pts(captain) : 0;

  return {
    xi,
    bench,
    captain,
    total: xiPoints + captainPoints,
    xiPoints,
    captainPoints,
    benchPoints: bench.reduce((s, pr) => s + pts(pr), 0),
  };
}

function squadXPts(projections, gameweeks) {
  let total = 0;
  for (let g = 0; g < gameweeks; g++) total += bestXI(projections, g).total;
  return total;
}

// ---------------------------------------------------------------------
// Transfer suggestions
// ---------------------------------------------------------------------

/**
 * Suggests up to `maxMoves` transfers, one at a time: each step finds the
 * single swap that most improves the squad's best-XI expected points over
 * the next few gameweeks, within budget and the 3-per-club limit, then
 * applies it before looking for the next one.
 *
 * Each move is labelled free or -4, with a verdict on whether a hit pays.
 */
export function suggestTransfers(model, squadIds, bank, sellingPrices, freeTransfers, maxMoves = 3) {
  const gameweeks = Math.min(TRANSFER_HORIZON, model.horizon.length);
  if (!gameweeks) return { moves: [], advice: 'No upcoming gameweeks to plan for.' };

  const sum4 = (pr) => pr.byEvent.slice(0, gameweeks).reduce((s, e) => s + e.xPts, 0);
  let squad = squadIds.map((id) => model.projections.get(id)).filter(Boolean);
  let money = bank;
  const prices = new Map(sellingPrices);
  let freeLeft = freeTransfers ? freeTransfers.free : 1;
  const moves = [];

  for (let step = 0; step < maxMoves; step++) {
    const base = squadXPts(squad, gameweeks);
    const inSquad = new Set(squad.map((pr) => pr.player.id));
    const clubCounts = new Map();
    for (const pr of squad) clubCounts.set(pr.player.team, (clubCounts.get(pr.player.team) || 0) + 1);

    let best = null;
    for (const out of squad) {
      const sell = prices.get(out.player.id)?.sell ?? out.player.now_cost;
      const budget = sell + money;

      const candidates = [...model.projections.values()]
        .filter((pr) => pr.pos === out.pos &&
          !inSquad.has(pr.player.id) &&
          pr.tag !== 'Avoid' &&
          pr.player.now_cost <= budget &&
          (clubCounts.get(pr.player.team) || 0) - (pr.player.team === out.player.team ? 1 : 0) < 3)
        .sort((a, b) => sum4(b) - sum4(a))
        .slice(0, CANDIDATES_PER_SLOT);

      for (const cand of candidates) {
        const after = squad.map((pr) => (pr === out ? cand : pr));
        const gain = squadXPts(after, gameweeks) - base;
        if (!best || gain > best.gain) {
          best = { out, in: cand, gain, sell, cost: cand.player.now_cost, bankAfter: budget - cand.player.now_cost };
        }
      }
    }

    if (!best || best.gain <= 0.1) break;

    const isFree = freeLeft > 0;
    const netGain = isFree ? best.gain : best.gain - HIT_COST;
    let verdict;
    if (isFree) {
      verdict = best.gain < SAVE_THRESHOLD ? 'Marginal - fine to save the transfer instead' : 'Free transfer';
    } else {
      verdict = best.gain >= HIT_COST + HIT_MARGIN ? 'Worth the -4' : 'Not worth a -4';
    }
    moves.push({ ...best, isFree, netGain, verdict, gameweeks });

    // Stop suggesting paid moves once one isn't worth it.
    if (!isFree && best.gain < HIT_COST + HIT_MARGIN) break;

    squad = squad.map((pr) => (pr === best.out ? best.in : pr));
    prices.set(best.in.player.id, { sell: best.in.player.now_cost });
    money = best.bankAfter;
    freeLeft = Math.max(0, freeLeft - 1);
  }

  let advice;
  if (!moves.length) {
    advice = 'No transfer improves your expected points - save it.';
  } else if (moves[0].isFree && moves[0].gain < SAVE_THRESHOLD) {
    advice = freeTransfers && freeTransfers.free < freeTransfers.max
      ? 'Best move is marginal. Banking the transfer gives you more flexibility next week.'
      : 'Best move is marginal, but you are at the free transfer cap, so use it or lose it.';
  } else {
    advice = null;
  }

  return { moves, advice, gameweeks };
}

// ---------------------------------------------------------------------
// Chip planner
// ---------------------------------------------------------------------

const CHIP_LABELS = { wildcard: 'Wildcard', freehit: 'Free Hit', bboost: 'Bench Boost', '3xc': 'Triple Captain' };

/**
 * For every chip still available in its current window, the best
 * gameweek to play it within the planning horizon and why.
 */
export function planChips(model, squadIds, bootstrap, history) {
  const nextId = model.nextEventId;
  if (nextId == null) return [];

  const used = (history?.chips || []);
  const squad = squadIds.map((id) => model.projections.get(id)).filter(Boolean);
  const perGw = model.horizon.map((eventId, g) => ({ eventId, g, ...bestXI(squad, g) }));
  const avgTotal = perGw.reduce((s, x) => s + x.total, 0) / (perGw.length || 1);

  const plans = [];
  for (const chip of bootstrap.chips || []) {
    if (nextId < chip.start_event || nextId > chip.stop_event) continue;
    const isUsed = used.some((u) => u.name === chip.name && u.event >= chip.start_event && u.event <= chip.stop_event);
    const label = CHIP_LABELS[chip.name] || chip.name;
    const gwsLeft = chip.stop_event - nextId + 1;
    const windowGws = perGw.filter((x) => x.eventId <= chip.stop_event);
    const expiry = `Must be played by the GW${chip.stop_event} deadline (${gwsLeft} gameweek${gwsLeft === 1 ? '' : 's'} left) - it doesn't carry over.`;

    if (isUsed) {
      plans.push({ chip: chip.name, label, used: true, detail: 'Already used in this half of the season.' });
      continue;
    }
    if (!windowGws.length) continue;

    let best;
    let detail;
    if (chip.name === 'bboost') {
      best = windowGws.reduce((a, b) => (b.benchPoints > a.benchPoints ? b : a));
      detail = `Your bench is expected to score ${best.benchPoints.toFixed(1)} in GW${best.eventId} - the most of any week in the window.`;
    } else if (chip.name === '3xc') {
      best = windowGws.reduce((a, b) => (b.captainPoints > a.captainPoints ? b : a));
      detail = `${best.captain?.player.web_name ?? 'Your captain'} is expected to score ${best.captainPoints.toFixed(1)} in GW${best.eventId}, so the chip adds about that much.`;
    } else if (chip.name === 'freehit') {
      best = windowGws.reduce((a, b) => (b.total < a.total ? b : a));
      const blanks = best.xi.filter((pr) => pr.byEvent[best.g].fixtureCount === 0).length;
      detail = blanks > 0
        ? `GW${best.eventId} is your weakest week (${best.total.toFixed(1)} xPts, ${blanks} starter${blanks === 1 ? '' : 's'} without a fixture).`
        : `GW${best.eventId} is your weakest week (${best.total.toFixed(1)} xPts vs ${avgTotal.toFixed(1)} on average). Free Hit is most valuable in blank gameweeks; there are none in this window, so it's mainly about not wasting it.`;
    } else if (chip.name === 'wildcard') {
      const sells = squad.filter((pr) => pr.tag === 'Avoid');
      best = null;
      detail = sells.length >= 4
        ? `${sells.length} of your players are rated Sell - a Wildcard would fix them all at once without hits.`
        : `Only ${sells.length} of your players are rated Sell, so free transfers can probably handle it. Still worth using before it expires rather than losing it.`;
    } else {
      continue;
    }

    plans.push({ chip: chip.name, label, used: false, bestEventId: best ? best.eventId : null, detail, expiry, gwsLeft });
  }
  return plans;
}

// ---------------------------------------------------------------------
// Mini-league ownership
// ---------------------------------------------------------------------

/**
 * Effective ownership among rivals: average of each player's pick
 * multiplier (0 bench, 1 starter, 2 captain, 3 triple captain). Compares
 * it with yours to find where a big haul would cost or gain you ground.
 *
 * rivalPicks: array of picks responses. myPicks: your picks response.
 */
export function getLeagueOwnership(model, rivalPicks, myPicks) {
  const n = rivalPicks.length;
  if (!n) return null;

  const eo = new Map();
  const captains = new Map();
  for (const picks of rivalPicks) {
    for (const pick of picks.picks) {
      eo.set(pick.element, (eo.get(pick.element) || 0) + (pick.multiplier || 0));
      if (pick.is_captain) captains.set(pick.element, (captains.get(pick.element) || 0) + 1);
    }
  }
  const mine = new Map(myPicks.picks.map((p) => [p.element, p.multiplier || 0]));

  const rows = [];
  for (const id of new Set([...eo.keys(), ...mine.keys()])) {
    const pr = model.projections.get(id);
    if (!pr) continue;
    const leagueEo = (eo.get(id) || 0) / n;
    const myMult = mine.get(id) || 0;
    rows.push({
      projection: pr,
      leagueEo,
      myMult,
      // Positive = you gain ground if they score, negative = you lose ground.
      swing: (myMult - leagueEo) * pr.xPtsNext,
      captainShare: (captains.get(id) || 0) / n,
    });
  }

  return {
    rivals: n,
    threats: rows.filter((r) => r.swing < 0).sort((a, b) => a.swing - b.swing).slice(0, 6),
    edges: rows.filter((r) => r.swing > 0).sort((a, b) => b.swing - a.swing).slice(0, 6),
    captains: rows.filter((r) => r.captainShare > 0).sort((a, b) => b.captainShare - a.captainShare).slice(0, 3),
  };
}

/**
 * Picks the rivals closest to you in the standings (or the top of the
 * table if you're not on the first page).
 */
export function chooseRivals(standings, myEntryId, count = 15) {
  const results = standings?.standings?.results || [];
  const me = results.find((r) => r.entry === myEntryId);
  const others = results.filter((r) => r.entry !== myEntryId);
  if (!me) return others.slice(0, count);
  return others
    .sort((a, b) => Math.abs(a.rank - me.rank) - Math.abs(b.rank - me.rank) || a.rank - b.rank)
    .slice(0, count)
    .sort((a, b) => a.rank - b.rank);
}

// ---------------------------------------------------------------------
// Price changes
// ---------------------------------------------------------------------

/**
 * FPL's own price change data: price_change_percent is progress toward
 * the next change (+100 = rise, -100 = fall), and the first projection
 * is FPL's estimate for tonight.
 */
export function getPriceOutlook(player) {
  const pct = parseFloat(player.price_change_percent);
  if (Number.isNaN(pct)) return null;
  const tonight = parseFloat(player.price_change_projections?.[0]?.projected_percent);
  const locked = !!player.price_change_locked_until;
  const direction = pct >= 0 ? 'rise' : 'fall';
  const expectedTonight = !locked && !Number.isNaN(tonight) && Math.abs(tonight) >= 100;
  return { pct, tonight: Number.isNaN(tonight) ? null : tonight, locked, direction, expectedTonight };
}

export function getPriceWatch(bootstrap, count = 8) {
  const rows = bootstrap.elements
    .map((p) => ({ player: p, outlook: getPriceOutlook(p) }))
    .filter((r) => r.outlook && !r.outlook.locked);
  return {
    calibrating: bootstrap.elements.some((p) => p.price_change_calibrating),
    risers: rows.filter((r) => r.outlook.pct >= 50).sort((a, b) => b.outlook.pct - a.outlook.pct).slice(0, count),
    fallers: rows.filter((r) => r.outlook.pct <= -50).sort((a, b) => a.outlook.pct - b.outlook.pct).slice(0, count),
  };
}
