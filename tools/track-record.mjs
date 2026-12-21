// tools/track-record.mjs
//
// Keeps a public, timestamped record of how accurate the model is.
//
//   1. A few hours before each gameweek deadline it saves the model's
//      expected points for every player, FPL's own estimate (ep_next) and
//      the picks the site was showing, to track-record/gwNN.json.
//   2. Once that gameweek is finished and FPL has confirmed the points, it
//      adds every player's actual points and scores both forecasts.
//   3. It rewrites track-record/README.md with a table of every week.
//
// Runs hourly on GitHub Actions (.github/workflows/track-record.yml), which
// commits any new file. Git's history is the proof each snapshot was saved
// before the deadline. It uses the same model code as the site, so the
// predictions match what visitors saw.
//
// Run by hand:   node tools/track-record.mjs
// Options:       --force-snapshot   save a snapshot now, whatever the time
//                (env) TRACK_RECORD_DIR  write somewhere else, for testing

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = process.env.TRACK_RECORD_DIR || path.join(ROOT, 'track-record');

// FPL sometimes blocks requests from cloud servers, so go through the
// site's own proxy, exactly as the browser does.
const ORIGIN = process.env.PROXY_ORIGIN || 'https://the-differential.netlify.app';
const realFetch = globalThis.fetch;
globalThis.fetch = (url, options) =>
  realFetch(String(url).startsWith('/') ? ORIGIN + url : url, options);

const { loadDashboardData } = await import('../js/fpl-data.js');
const {
  buildModel, getProjection, getTopByPosition, getDifferentials,
  getFixtureSwingPicks, getCaptainOptions,
} = await import('../js/model.js');

// Start saving this long before the deadline, and refresh the snapshot on
// every run until the deadline, so the last run before kick-off wins.
// GitHub often runs "hourly" jobs only every 4-7 hours when it's busy, so
// the window has to be wide enough to always catch a few runs.
const SNAPSHOT_WINDOW_HOURS = 24;
// A player counts towards accuracy if either forecast expected him to
// score at least this much - decided before kick-off, so neither side can
// be flattered by leaving out players afterwards.
const MIN_EXPECTED = 2;
const TOP_N = 20;

const FORCE_SNAPSHOT = process.argv.includes('--force-snapshot');

const round = (n, dp = 2) => Math.round(n * 10 ** dp) / 10 ** dp;
const avg = (list) => (list.length ? list.reduce((s, n) => s + n, 0) / list.length : null);
const fileFor = (gw) => path.join(OUT_DIR, `gw${String(gw).padStart(2, '0')}.json`);

async function proxyJson(apiPath) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`/.netlify/functions/fpl-proxy?path=${encodeURIComponent(apiPath)}`);
    if (res.ok) return res.json();
    if (attempt >= 2) throw new Error(`${apiPath}: HTTP ${res.status}`);
    await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
  }
}

async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

async function writeJson(file, data) {
  await fs.writeFile(file, `${JSON.stringify(data, null, 2)}\n`);
}

// ---------------------------------------------------------------------
// 1. Snapshot before the deadline
// ---------------------------------------------------------------------

function buildSnapshot(bootstrap, model, event) {
  const teams = new Map(bootstrap.teams.map((t) => [t.id, t.short_name]));
  const ids = (list) => list.map((pr) => pr.player.id);

  const players = bootstrap.elements.map((p) => {
    const pr = getProjection(model, p.id);
    return {
      id: p.id,
      name: p.web_name,
      team: teams.get(p.team) || '',
      pos: pr ? pr.pos : null,
      price: p.now_cost / 10,
      owned: parseFloat(p.selected_by_percent) || 0,
      status: p.status,
      fixtures: pr && pr.byEvent[0] ? pr.byEvent[0].fixtureCount : null,
      model: pr ? round(pr.xPtsNext) : 0,
      fpl: round(parseFloat(p.ep_next) || 0),
    };
  });

  return {
    gameweek: event.id,
    deadline: event.deadline_time,
    savedAt: new Date().toISOString(),
    modelVersion: process.env.GITHUB_SHA || 'local',
    notes: 'model = The Differential expected points; fpl = FPL\'s own ep_next. Both for this gameweek only.',
    picks: {
      captainOptions: ids(getCaptainOptions(model, bootstrap.elements.map((p) => p.id), 3)),
      topByPosition: {
        GKP: ids(getTopByPosition(model, 1, 4)),
        DEF: ids(getTopByPosition(model, 2, 4)),
        MID: ids(getTopByPosition(model, 3, 4)),
        FWD: ids(getTopByPosition(model, 4, 4)),
      },
      differentials: getDifferentials(model, 8).map((d) => d.player.id),
      fixtureSwings: getFixtureSwingPicks(model, 3, 1.1, 2, 4).flatMap((s) => ids(s.players)),
    },
    players,
    results: null,
  };
}

// ---------------------------------------------------------------------
// 2. Score once the gameweek is final
// ---------------------------------------------------------------------

function scoreSnapshot(snapshot, live) {
  const actual = new Map(live.elements.map((e) => [e.id, e.stats]));
  const players = snapshot.players
    .filter((p) => actual.has(p.id))
    .map((p) => ({ ...p, points: actual.get(p.id).total_points, minutes: actual.get(p.id).minutes }));
  const byId = new Map(players.map((p) => [p.id, p]));

  const counted = players.filter((p) => p.model >= MIN_EXPECTED || p.fpl >= MIN_EXPECTED);
  const mae = (key) => avg(counted.map((p) => Math.abs(p[key] - p.points)));
  const topAvg = (key) => avg([...counted].sort((a, b) => b[key] - a[key]).slice(0, TOP_N).map((p) => p.points));

  const pickResult = (list) => {
    const found = list.map((id) => byId.get(id)).filter(Boolean);
    return {
      average: found.length ? round(avg(found.map((p) => p.points))) : null,
      players: found.map((p) => ({ id: p.id, name: p.name, expected: p.model, points: p.points })),
    };
  };

  return {
    scoredAt: new Date().toISOString(),
    playersCounted: counted.length,
    averagePoints: round(avg(counted.map((p) => p.points))),
    model: { averageMiss: round(mae('model')), top20Average: round(topAvg('model')) },
    fpl: { averageMiss: round(mae('fpl')), top20Average: round(topAvg('fpl')) },
    picks: {
      captainOptions: pickResult(snapshot.picks.captainOptions),
      topByPosition: pickResult(Object.values(snapshot.picks.topByPosition).flat()),
      differentials: pickResult(snapshot.picks.differentials),
      fixtureSwings: pickResult(snapshot.picks.fixtureSwings),
    },
    actualPoints: Object.fromEntries(players.map((p) => [p.id, p.points])),
  };
}

// ---------------------------------------------------------------------
// 3. Summary page
// ---------------------------------------------------------------------

const fmt = (n) => (n == null ? '–' : n.toFixed(2));

function buildSummary(snapshots) {
  const scored = snapshots.filter((s) => s.results);
  const rows = snapshots.map((s) => {
    const r = s.results;
    if (!r) return `| GW${s.gameweek} | saved ${s.savedAt.slice(0, 16).replace('T', ' ')} UTC | waiting for results | | | | |`;
    const better = r.model.averageMiss < r.fpl.averageMiss ? 'Model' : r.model.averageMiss > r.fpl.averageMiss ? 'FPL' : 'Tie';
    const captain = r.picks.captainOptions.players[0];
    return `| GW${s.gameweek} | ${r.playersCounted} | ${fmt(r.model.averageMiss)} | ${fmt(r.fpl.averageMiss)} | ${better} | ${fmt(r.model.top20Average)} vs ${fmt(r.averagePoints)} | ${captain ? `${captain.name}: ${captain.points}` : '–'} |`;
  });

  // Overall averages, weighting each week by how many players it counted.
  const weighted = (get) => {
    const total = scored.reduce((s, x) => s + x.results.playersCounted, 0);
    return total ? scored.reduce((s, x) => s + get(x.results) * x.results.playersCounted, 0) / total : null;
  };
  const modelMiss = weighted((r) => r.model.averageMiss);
  const fplMiss = weighted((r) => r.fpl.averageMiss);
  const modelWins = scored.filter((s) => s.results.model.averageMiss < s.results.fpl.averageMiss).length;

  const overall = scored.length
    ? `Over **${scored.length} gameweek${scored.length === 1 ? '' : 's'}**, the model's predictions were off by **${fmt(modelMiss)} points** per player on average, against **${fmt(fplMiss)}** for FPL's own estimate. The model was closer in **${modelWins} of ${scored.length}** weeks.`
    : 'No gameweeks have been scored yet. The first results appear once a tracked gameweek has finished.';

  return `# Track record

How accurate is [The Differential](https://the-differential.netlify.app)'s expected points model? Every gameweek, in the 24 hours before the deadline, its predictions for every player are saved here, next to FPL's own estimate. After the gameweek they're compared with the points players actually scored.

Each file's history on GitHub shows it was saved before the deadline. This page is updated automatically.

## So far

${overall}

| Gameweek | Players counted | Model: average miss | FPL: average miss | Closer | Model's top ${TOP_N}: average points vs all counted | Captain pick |
|---|---|---|---|---|---|---|
${rows.join('\n')}

## How it's scored

- **Players counted:** anyone either forecast expected to score at least ${MIN_EXPECTED} points, decided before kick-off. This leaves out the hundreds of squad players who never play, which would make both forecasts look better than they are.
- **Average miss:** the average gap between predicted and actual points. Lower is better.
- **Top ${TOP_N}:** the ${TOP_N} players the model rated highest, and the average points they actually scored, next to the average for everyone counted.
- **One gameweek proves little.** FPL points are noisy, so judge the model over many weeks.

The raw data for each week is in the \`gwNN.json\` files in this folder.
`;
}

// ---------------------------------------------------------------------

async function main() {
  await fs.mkdir(OUT_DIR, { recursive: true });
  const changes = [];

  const { bootstrap, fixtures, liveByEvent } = await loadDashboardData();
  const model = buildModel(bootstrap, fixtures, liveByEvent);

  // 1. Snapshot the next gameweek if its deadline is close.
  const next = bootstrap.events.find((e) => e.id === model.nextEventId);
  if (next) {
    const hoursLeft = (Date.parse(next.deadline_time) - Date.now()) / 3.6e6;
    const file = fileFor(next.id);
    const due = FORCE_SNAPSHOT || (hoursLeft > 0 && hoursLeft <= SNAPSHOT_WINDOW_HOURS);
    const existing = await readJson(file);
    if (due && !(existing && existing.results)) {
      await writeJson(file, buildSnapshot(bootstrap, model, next));
      changes.push(`GW${next.id} predictions ${existing ? 'refreshed' : 'saved'} (${hoursLeft.toFixed(1)}h before deadline)`);
    } else {
      console.log(`GW${next.id}: deadline in ${hoursLeft.toFixed(1)}h, ${due ? 'already scored' : 'not due yet'}`);
    }
  }

  // 2. Score any saved gameweek that has finished.
  const files = (await fs.readdir(OUT_DIR)).filter((f) => /^gw\d+\.json$/.test(f)).sort();
  const snapshots = [];
  for (const f of files) {
    const snapshot = await readJson(path.join(OUT_DIR, f));
    if (!snapshot) continue;
    const event = bootstrap.events.find((e) => e.id === snapshot.gameweek);
    if (!snapshot.results && event && event.finished && event.data_checked) {
      snapshot.results = scoreSnapshot(snapshot, await proxyJson(`event/${event.id}/live/`));
      await writeJson(path.join(OUT_DIR, f), snapshot);
      changes.push(`GW${event.id} results scored`);
    }
    snapshots.push(snapshot);
  }

  // 3. Summary page (rewritten every run; git only sees a change when the
  // content actually differs).
  await fs.writeFile(path.join(OUT_DIR, 'README.md'), buildSummary(snapshots));

  const message = changes.join(', ');
  console.log(message || 'Nothing to do');
  if (process.env.GITHUB_OUTPUT) {
    await fs.appendFile(process.env.GITHUB_OUTPUT, `message=${message || 'update'}\n`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
