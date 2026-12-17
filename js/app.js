// js/app.js
//
// Renders the dashboard. Pulls data via fpl-data.js and writes it into
// the DOM. Kept deliberately framework-free, matching a vanilla-JS +
// Bootstrap-comfortable skill set - no build step required.

import {
  loadDashboardData,
  getSetPieceTakersFromPlayerData,
  getElementSummary,
  getHistoryAgainstOpponent,
  getLeagueTable,
  getEntryInfo,
  getEntryPicks,
  getEntryHistory,
  getEntryTransfers,
  getLeagueStandings,
  isGameweekLive,
} from './fpl-data.js';
import {
  formatPrice,
  getSellingPrices,
  estimateFreeTransfers,
  suggestTransfers,
  planChips,
  getLeagueOwnership,
  chooseRivals,
  getPriceOutlook,
  getPriceWatch,
} from './squad-tools.js';
import {
  buildModel,
  getProjection,
  getTopByPosition,
  getDifferentials,
  getFixtureSwingPicks,
  getCaptainOptions,
  getCleanSheetOutlook,
  getNextGameweekVerdict,
} from './model.js';
import { initSound } from './sound.js';
import { openSharePreview } from './share.js';

const STORAGE_KEY_NAME = 'fpl_dashboard_name';
const STORAGE_KEY_TEAM_ID = 'fpl_dashboard_team_id';
const STORAGE_KEY_THEME = 'fpl_dashboard_theme';
const STORAGE_KEY_LEAGUE = 'fpl_dashboard_league_id';

const PAGES = ['dashboard', 'table', 'guide'];
let currentPage = null;

let bootstrap, fixtures, model;

// The latest picks for each shareable section, ready to turn into an image.
const shareCards = {};
let teamsById, playersByName;

// (Startup runs at the very bottom of this file, once every setting and
// function above it has been defined.)

// Escapes text before it goes into innerHTML, for anything a person typed
// (their saved name, an FPL team name) rather than trusted API fields.
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ---------------------------------------------------------------------
// Pages (Dashboard / Table & Prices / How It Works)
// ---------------------------------------------------------------------
//
// All three "pages" live in index.html and are shown one at a time based
// on the URL hash (#dashboard, #table, #guide). Switching is instant -
// the FPL data is loaded once - and the back button, bookmarks and
// shared links all work.

function showPage(scrollToTop) {
  const requested = window.location.hash.replace('#', '');
  const page = PAGES.includes(requested) ? requested : 'dashboard';
  if (page === currentPage) return;

  // Slide in from the right when moving right along the menu, from the
  // left when going back. The first page shown just fades in.
  const direction = currentPage === null ? 'none'
    : PAGES.indexOf(page) > PAGES.indexOf(currentPage) ? 'forward' : 'back';
  currentPage = page;

  document.querySelectorAll('.page').forEach((el) => {
    const isTarget = el.dataset.page === page;
    el.hidden = !isTarget;
    if (isTarget) {
      el.dataset.enter = direction;
      // Restart the entrance animation even if this page was shown before.
      el.classList.remove('is-entering');
      void el.offsetWidth;
      el.classList.add('is-entering');
    }
  });
  document.querySelectorAll('.page-nav-link').forEach((link) => {
    if (link.dataset.page === page) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
  if (scrollToTop) window.scrollTo(0, 0);
}

function wireUpPages() {
  window.addEventListener('hashchange', () => showPage(true));
  showPage(false);
}

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
}

function wireUpThemeToggle() {
  const toggleBtn = document.getElementById('theme-toggle');
  toggleBtn.addEventListener('click', () => {
    const current = localStorage.getItem(STORAGE_KEY_THEME) || 'light';
    const next = current === 'dark' ? 'light' : 'dark';
    localStorage.setItem(STORAGE_KEY_THEME, next);
    applyTheme(next);
  });
}

// ---------------------------------------------------------------------
// Loading screen
// ---------------------------------------------------------------------

function setLoaderStatus(text) {
  const el = document.getElementById('app-loader-status');
  if (el) el.textContent = text;
}

function hideLoader() {
  const loader = document.getElementById('app-loader');
  if (!loader) return;
  loader.classList.add('is-done');
  document.body.classList.remove('is-loading');
  // Remove it once the fade has finished (or straight away if there's no
  // transition, e.g. reduced motion).
  const remove = () => loader.remove();
  loader.addEventListener('transitionend', remove, { once: true });
  setTimeout(remove, 600);
}

// Lets the browser paint the latest loader status before heavy work.
function nextFrame() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function init() {
  try {
    let liveByEvent;
    ({ bootstrap, fixtures, liveByEvent } = await loadDashboardData(setLoaderStatus));
    setLoaderStatus('Working out expected points…');
    await nextFrame();
    // Score every player once; all sections below read from this.
    model = buildModel(bootstrap, fixtures, liveByEvent);
  } catch (err) {
    document.getElementById('gw-label').textContent = 'Couldn\'t load gameweek';
    document.querySelector('.wrap').innerHTML = `
      <div class="load-error">
        <p class="load-error-title">Couldn't load FPL data right now</p>
        <p class="load-error-detail">FPL's servers or your connection had a hiccup (${escapeHtml(err.message)}). This is usually brief, especially around deadlines.</p>
        <button class="lookup-button" id="load-retry" type="button">Try again</button>
      </div>
    `;
    document.getElementById('load-retry').addEventListener('click', () => window.location.reload());
    hideLoader();
    return;
  }

  teamsById = new Map(bootstrap.teams.map((t) => [t.id, t]));
  playersByName = new Map(bootstrap.elements.map((p) => [`${p.first_name} ${p.second_name}`, p]));

  try {
    renderMasthead();
    renderGreeting();
    renderFixtureTicker();
    renderLeagueTable();
    wireUpTableFilters();
    renderDifferentials();
    renderSetPieceTakers();
    renderCleanSheetWatch();
    renderRecommendations();
    renderFixtureSwingPicks();
    renderPriceWatch(); // re-rendered with your squad highlighted once it loads
    renderMySquad();
    if (localStorage.getItem(STORAGE_KEY_TEAM_ID)) trackEvent('returning-user', 'Returning user (team already saved)');
    populatePlayerList();
    wireUpLookup();
    wireUpPlayerModal();
    wireUpShareButtons();
  } finally {
    // Always reveal the page, even if one section failed to render.
    hideLoader();
  }
}

// ---------------------------------------------------------------------
// Share images
// ---------------------------------------------------------------------

const SHARE_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12M7 8l5-5 5 5M5 14v5a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-5"/></svg>';

// Stores a section's picks for its Share button and shows the button.
// The chip planner's button is drawn with its card, so it skips the reveal.
function setShareCard(key, card, revealButton = true) {
  const gw = model.nextEventId;
  shareCards[key] = {
    kicker: gw ? `Gameweek ${gw}` : 'The Differential',
    filename: `the-differential${gw ? `-gw${gw}` : ''}-${key}.png`,
    ...card,
  };
  if (!revealButton) return;
  const button = document.querySelector(`.share-button[data-share="${key}"]`);
  if (button) button.hidden = false;
}

// ---------------------------------------------------------------------
// Usage counts (GoatCounter events)
// ---------------------------------------------------------------------
//
// Counts that something happened - a team ID saved, a Share button tapped -
// and nothing else: the team ID and name never leave the browser.
// GoatCounter's script loads in the background, so wait a little for it;
// if it never arrives (e.g. an ad blocker), the count is just skipped.

function trackEvent(name, title) {
  let tries = 0;
  const attempt = () => {
    const gc = window.goatcounter;
    if (gc && typeof gc.count === 'function') {
      try {
        gc.count({ path: name, title, event: true });
      } catch {
        /* counting must never break the page */
      }
      return;
    }
    if (++tries < 20) setTimeout(attempt, 500);
  };
  attempt();
}

function wireUpShareButtons() {
  document.addEventListener('click', (event) => {
    const button = event.target.closest('.share-button');
    if (!button) return;
    const card = shareCards[button.dataset.share];
    if (!card) return;
    trackEvent(`share-${button.dataset.share}`, `Share image: ${card.title}`);
    openSharePreview(card, button);
  });
}

// ---------------------------------------------------------------------
// Greeting
// ---------------------------------------------------------------------

function renderGreeting() {
  const name = localStorage.getItem(STORAGE_KEY_NAME);
  const el = document.getElementById('masthead-greeting');
  if (!name) {
    el.textContent = '';
    return;
  }

  const hour = new Date().getHours();
  const timeOfDay = hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : 'evening';
  el.textContent = `Good ${timeOfDay}, ${name}`;
}

// ---------------------------------------------------------------------
// League table
// ---------------------------------------------------------------------

let currentTableFilter = 'all';

function renderLeagueTable() {
  const tbody = document.getElementById('league-table-body');
  tbody.innerHTML = '';

  const table = getLeagueTable(bootstrap, fixtures, currentTableFilter);

  table.forEach((row, index) => {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td class="num">${index + 1}</td>
      <td style="display:flex;align-items:center;gap:8px">${badgeImgHtml(row.team)}${row.team.name}</td>
      <td class="num">${row.played}</td>
      <td class="num">${row.won}</td>
      <td class="num">${row.drawn}</td>
      <td class="num">${row.lost}</td>
      <td class="num">${row.goalDifference > 0 ? '+' : ''}${row.goalDifference}</td>
      <td class="num">${row.points}</td>
    `;
    tbody.appendChild(tr);
  });

  const liveBadge = document.getElementById('table-live-badge');
  if (isGameweekLive(bootstrap, fixtures)) {
    liveBadge.innerHTML = '<span class="table-live-badge"><span class="live-dot"></span>LIVE</span>';
  } else {
    liveBadge.innerHTML = '';
  }
}

function wireUpTableFilters() {
  document.querySelectorAll('.filter-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
      currentTableFilter = btn.dataset.filter;
      document.querySelectorAll('.filter-pill').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      renderLeagueTable();
    });
  });
}

// ---------------------------------------------------------------------
// Club badges
// ---------------------------------------------------------------------

// Community-standard badge URL pattern (uses each team's "code" field
// from bootstrap-static). This isn't officially documented by FPL, so
// every badge has an onerror fallback that just hides the image instead
// of showing a broken-image icon if a particular badge fails to load.
function badgeUrl(team) {
  return `https://resources.premierleague.com/premierleague/badges/70/t${team.code}.png`;
}

function badgeImgHtml(team, sizeClass = 'club-badge') {
  if (!team) return '';
  return `<img src="${badgeUrl(team)}" alt="${team.name}" class="${sizeClass}" onerror="this.style.display='none'" />`;
}

// ---------------------------------------------------------------------
// Masthead
// ---------------------------------------------------------------------

function renderMasthead() {
  const currentEvent = bootstrap.events.find((e) => e.is_current) ||
    bootstrap.events.find((e) => e.is_next);
  const nextEvent = bootstrap.events.find((e) => e.is_next) || currentEvent;

  if (currentEvent) {
    document.getElementById('gw-number').textContent = currentEvent.id;
    document.getElementById('gw-label').textContent = currentEvent.finished
      ? 'Gameweek finished'
      : 'Gameweek in progress';
  }

  if (nextEvent) {
    const deadline = new Date(nextEvent.deadline_time);
    document.getElementById('deadline-date').textContent = deadline.toLocaleString(undefined, {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    });
    startCountdown(deadline);
  }
}

function startCountdown(deadline) {
  const el = document.getElementById('deadline-countdown');

  function tick() {
    const diff = deadline.getTime() - Date.now();
    if (diff <= 0) {
      el.textContent = 'Deadline passed';
      clearInterval(intervalId);
      return;
    }
    const days = Math.floor(diff / 86400000);
    const hours = Math.floor((diff % 86400000) / 3600000);
    const minutes = Math.floor((diff % 3600000) / 60000);
    const seconds = Math.floor((diff % 60000) / 1000);
    el.textContent = `${days}d ${String(hours).padStart(2, '0')}h ${String(minutes).padStart(2, '0')}m ${String(seconds).padStart(2, '0')}s`;
  }

  tick();
  const intervalId = setInterval(tick, 1000);
}

// ---------------------------------------------------------------------
// Fixture difficulty ticker
// ---------------------------------------------------------------------

// One column per gameweek (not per fixture), so double gameweeks show two
// stacked chips and blank gameweeks show an empty "—" slot.
function renderFixtureTicker() {
  const container = document.getElementById('ticker-container');
  container.innerHTML = '';

  if (!model.horizon.length) {
    container.innerHTML = '<p class="empty-text">No upcoming gameweeks.</p>';
    return;
  }

  const headerRow = document.createElement('div');
  headerRow.className = 'ticker-row ticker-header';
  headerRow.innerHTML = `<div class="ticker-team"></div><div class="ticker-fixtures">${
    model.horizon.map((e) => `<div class="ticker-gw">GW${e}</div>`).join('')
  }</div>`;
  container.appendChild(headerRow);

  const sortedTeams = [...bootstrap.teams].sort((a, b) => a.name.localeCompare(b.name));

  for (const team of sortedTeams) {
    const byEvent = model.fixtureMap.get(team.id);

    const row = document.createElement('div');
    row.className = 'ticker-row';

    const nameEl = document.createElement('div');
    nameEl.className = 'ticker-team';
    nameEl.innerHTML = `${badgeImgHtml(team)}<span>${team.name}</span>`;
    row.appendChild(nameEl);

    const chipsEl = document.createElement('div');
    chipsEl.className = 'ticker-fixtures';

    for (const eventId of model.horizon) {
      const list = byEvent.get(eventId);
      const cell = document.createElement('div');
      cell.className = 'ticker-cell';

      if (list.length === 0) {
        cell.innerHTML = '<div class="fdr-chip fdr-blank" title="Blank gameweek">—</div>';
      } else {
        cell.innerHTML = list.map((fx) => {
          const opponent = teamsById.get(fx.opponentId);
          const label = (opponent ? opponent.short_name : '?') + (fx.isHome ? '' : ' (a)');
          return `<div class="fdr-chip fdr-${fx.difficulty}">${label}</div>`;
        }).join('');
        if (list.length > 1) cell.classList.add('is-double');
      }
      chipsEl.appendChild(cell);
    }

    row.appendChild(chipsEl);
    container.appendChild(row);
  }
}

// ---------------------------------------------------------------------
// Differentials
// ---------------------------------------------------------------------

function renderDifferentials() {
  const container = document.getElementById('differentials-container');
  const differentials = getDifferentials(model, 8);

  if (differentials.length === 0) {
    container.innerHTML = '<p class="empty-text">No differentials with strong enough underlying stats yet — check back as the season builds up sample size.</p>';
    return;
  }

  const positionLabel = { GKP: 'GKP', DEF: 'DEF', MID: 'MID', FWD: 'FWD' };

  setShareCard('differentials', {
    title: 'Differentials Watch',
    subtitle: 'Under 10% owned, backed by the numbers',
    groups: [{
      rows: differentials.slice(0, 5).map(({ player, pos, evidence }) => ({
        name: player.web_name,
        pill: `${player.selected_by_percent}% owned`,
        sub: `${teamsById.get(player.team)?.short_name ?? ''} · ${pos} · ${formatPrice(player.now_cost)} · ${evidence.xPtsHorizon.toFixed(1)} xPts next ${evidence.horizonGws}`,
        note: evidence.signal,
        noteType: evidence.signalType,
      })),
    }],
  });

  container.innerHTML = differentials.map((pick) => {
    const { player, evidence } = pick;
    const team = teamsById.get(player.team);
    return `
      <div class="rec-item clickable-player" data-player-id="${player.id}">
        <div class="rec-item-header">
          <span class="rec-item-name">${badgeImgHtml(team)}${player.web_name}</span>
          <span class="diff-owned">${player.selected_by_percent}% owned</span>
        </div>
        <div class="diff-stats">
          <span>${positionLabel[pick.pos]} · ${formatPrice(player.now_cost)}</span>
          <span>Started <span class="num">${evidence.starts}/${evidence.games}</span></span>
          <span>xGI/90 <span class="num">${evidence.xgi90.toFixed(2)}</span></span>
          <span><span class="num">${evidence.xPtsHorizon.toFixed(1)}</span> xPts next ${evidence.horizonGws}</span>
        </div>
        <div class="diff-signal diff-signal-${evidence.signalType}">${evidence.signal}</div>
      </div>
    `;
  }).join('');
}

// ---------------------------------------------------------------------
// Set-piece takers
// ---------------------------------------------------------------------

function renderSetPieceTakers() {
  const container = document.getElementById('takers-container');
  container.innerHTML = '';

  const takersByTeam = getSetPieceTakersFromPlayerData(bootstrap);
  const sortedTeams = [...bootstrap.teams].sort((a, b) => a.name.localeCompare(b.name));

  for (const team of sortedTeams) {
    const takers = takersByTeam.get(team.id);
    if (!takers.penalties.length && !takers.freeKicks.length && !takers.corners.length) continue;

    const block = document.createElement('div');
    block.className = 'takers-team';

    const roles = [
      ['Penalties', takers.penalties],
      ['Free kicks', takers.freeKicks],
      ['Corners', takers.corners],
    ];

    const roleLines = roles
      .filter(([, list]) => list.length > 0)
      .map(([label, list]) => `
        <div class="takers-role">
          <span class="takers-role-label">${label}</span>
          <span>${list.slice(0, 2).map((t) => t.player.web_name).join(', ')}</span>
        </div>
      `)
      .join('');

    block.innerHTML = `<div class="takers-team-name">${badgeImgHtml(team)}${team.name}</div>${roleLines}`;
    container.appendChild(block);
  }
}

// ---------------------------------------------------------------------
// Clean sheet watch
// ---------------------------------------------------------------------

function renderCleanSheetWatch() {
  const container = document.getElementById('clean-sheet-container');
  container.innerHTML = '';

  const sortedTeams = [...bootstrap.teams].sort((a, b) => a.name.localeCompare(b.name));

  for (const team of sortedTeams) {
    const result = getCleanSheetOutlook(model, team.id);
    if (!result) continue;

    const card = document.createElement('div');
    card.className = 'verdict-card';

    const tagClass = result.verdict === 'Good chance' ? 'verdict-good'
      : result.verdict === 'Unlikely' ? 'verdict-risk'
      : 'verdict-pending';

    const detail = result.fixtures.length
      ? result.fixtures.map((fx) => {
        const opponent = teamsById.get(fx.opponentId);
        return `<span class="num">${Math.round(fx.pCleanSheet * 100)}%</span> vs ${opponent ? opponent.name : '?'} (${fx.isHome ? 'home' : 'away'}) — expected to concede <span class="num">${fx.goalsAgainst.toFixed(2)}</span>.`;
      }).join(' ') + (result.fixtures.length > 1 ? ' Double gameweek.' : '')
      : `No fixture in GW ${result.eventId}.`;

    card.innerHTML = `
      <div class="verdict-header">
        <span class="verdict-subject-row">${badgeImgHtml(team, 'club-badge-lg')}<span class="verdict-subject">${team.name}</span></span>
        <span class="verdict-tag ${tagClass}">${result.verdict}</span>
      </div>
      <div class="verdict-detail">${detail}</div>
    `;
    container.appendChild(card);
  }
}

// ---------------------------------------------------------------------
// Player vs opponent lookup
// ---------------------------------------------------------------------

function populatePlayerList() {
  const datalist = document.getElementById('player-list');
  datalist.innerHTML = '';

  for (const name of playersByName.keys()) {
    const option = document.createElement('option');
    option.value = name;
    datalist.appendChild(option);
  }
}

function wireUpLookup() {
  document.getElementById('lookup-button').addEventListener('click', handleLookup);
  document.getElementById('player-search').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') handleLookup();
  });
}

async function handleLookup() {
  const name = document.getElementById('player-search').value.trim();
  const container = document.getElementById('verdict-container');
  const player = playersByName.get(name);

  if (!player) {
    container.innerHTML = '<p class="empty-text">Pick a player from the suggestions list.</p>';
    return;
  }

  container.innerHTML = '<p class="loading-text">Checking history…</p>';

  let summary;
  try {
    summary = await getElementSummary(player.id);
  } catch (err) {
    container.innerHTML = `<p class="empty-text">Couldn't load that player's history (${err.message}).</p>`;
    return;
  }

  const result = getNextGameweekVerdict(model, player.id);
  const projection = result.projection;
  const nextGw = projection && projection.byEvent[0];

  const tagClass = result.verdict === 'Strong pick' ? 'verdict-mid'
    : result.verdict === 'Reasonable pick' ? 'verdict-good'
    : result.verdict === 'Risky pick' ? 'verdict-risk'
    : 'verdict-pending';

  const parts = [];
  if (nextGw && nextGw.fixtureCount > 0) {
    const opponents = nextGw.fixtures.map(({ fx }) => {
      const o = teamsById.get(fx.opponentId);
      return `${o ? o.name : '?'} (${fx.isHome ? 'home' : 'away'})`;
    }).join(' and ');
    parts.push(`GW ${nextGw.eventId} vs ${opponents}: <span class="num">${projection.xPtsNext.toFixed(1)}</span> expected points (FPL's own estimate: <span class="num">${escapeHtml(player.ep_next ?? '—')}</span>).`);
    if (result.percentile != null) {
      parts.push(`That's better than ${Math.round(result.percentile * 100)}% of regular ${projection.pos === 'GKP' ? 'goalkeepers' : projection.pos === 'DEF' ? 'defenders' : projection.pos === 'MID' ? 'midfielders' : 'forwards'} this gameweek.`);
    }
    if (projection.isFlagged) parts.push(escapeHtml(projection.reasons[0]));

    // Head-to-head is shown for interest only - one or two matches is too
    // small a sample to move the verdict.
    const firstOpponentId = nextGw.fixtures[0].fx.opponentId;
    const h2h = getHistoryAgainstOpponent(summary, firstOpponentId);
    if (h2h.matchCount > 0) {
      const t = h2h.totals;
      parts.push(`<span class="muted">For interest: <span class="num">${t.goals}</span>G <span class="num">${t.assists}</span>A in <span class="num">${t.minutes}</span> mins vs them this season (too small a sample to count).</span>`);
    }
  }
  const detail = parts.join(' ') || 'No upcoming fixture to assess.';

  const playerTeam = teamsById.get(player.team);

  container.innerHTML = `
    <div class="verdict-card">
      <div class="verdict-header">
        <span class="verdict-subject-row">${badgeImgHtml(playerTeam, 'club-badge-lg')}<span class="verdict-subject">${player.web_name}</span></span>
        <span class="verdict-tag ${tagClass}">${result.verdict}</span>
      </div>
      <div class="verdict-detail">${detail}</div>
    </div>
  `;
}

// ---------------------------------------------------------------------
// Fixture swing picks
// ---------------------------------------------------------------------

function renderFixtureSwingPicks() {
  const container = document.getElementById('fixture-swing-container');
  const swings = getFixtureSwingPicks(model, 3, 1.1, 2, 4);

  if (swings.length === 0) {
    container.innerHTML = '<p class="empty-text">No team has a run at least 10% easier than usual over the next 3 gameweeks.</p>';
    return;
  }

  setShareCard('swing', {
    title: 'Fixture Swing Picks',
    subtitle: 'Kindest runs over the next 3 gameweeks, judged on expected goals',
    groups: swings.map(({ team, players, ease }) => ({
      heading: team.name,
      headingRight: `${Math.round((ease - 1) * 100)}% easier`,
      rows: players.map((rec) => ({
        name: rec.player.web_name,
        pill: rec.tag,
        pillStyle: rec.tag,
        note: rec.reasons.find((r) => r.includes('xPts')) || '',
      })),
    })),
  });

  container.innerHTML = swings.map(({ team, players, ease }) => {
    const playerRows = players.map((recommendation) => `
      <div class="rec-item clickable-player" data-player-id="${recommendation.player.id}">
        <div class="rec-item-header">
          <span class="rec-item-name">${recommendation.player.web_name}</span>
          <span class="rec-tag ${tagClassFor(recommendation.tag)}">${recommendation.tag}</span>
        </div>
        <div class="rec-item-reason">${recommendation.reasons.find((r) => r.includes('xPts')) || ''}</div>
      </div>
    `).join('');

    return `
      <div class="swing-team-block">
        <div class="swing-team-header">${badgeImgHtml(team)}${team.name}<span class="swing-avg" title="How much kinder the next 3 gameweeks are than facing average opponents">${Math.round((ease - 1) * 100)}% easier</span></div>
        ${playerRows}
      </div>
    `;
  }).join('');
}

// ---------------------------------------------------------------------
// Player recommendations
// ---------------------------------------------------------------------

function tagClassFor(tag) {
  return tag === 'Get' ? 'tag-get' : tag === 'Monitor' ? 'tag-monitor' : 'tag-avoid';
}

function renderRecommendations() {
  const container = document.getElementById('recommendations-container');
  container.innerHTML = '';

  const positions = [
    { id: 1, label: 'Goalkeepers' },
    { id: 2, label: 'Defenders' },
    { id: 3, label: 'Midfielders' },
    { id: 4, label: 'Forwards' },
  ];

  const topPicks = [];
  for (const pos of positions) {
    const top = getTopByPosition(model, pos.id, 4);
    if (top[0]) topPicks.push({ rec: top[0], label: pos.label.replace(/s$/, '') });

    const block = document.createElement('div');
    block.className = 'rec-position-block';

    const itemsHtml = top.map((recommendation) => {
      const { player } = recommendation;
      const team = teamsById.get(player.team);
      const topReason = recommendation.reasons[0] || '';
      return `
        <div class="rec-item clickable-player" data-player-id="${player.id}">
          <div class="rec-item-header">
            <span class="rec-item-name">${badgeImgHtml(team)}${player.web_name}</span>
            <span class="rec-tag ${tagClassFor(recommendation.tag)}">${recommendation.tag}</span>
          </div>
          ${topReason ? `<div class="rec-item-reason">${topReason}</div>` : ''}
        </div>
      `;
    }).join('') || '<p class="empty-text">No qualifying players yet.</p>';

    block.innerHTML = `<div class="rec-position-label">${pos.label}</div>${itemsHtml}`;
    container.appendChild(block);
  }

  setShareCard('targets', {
    title: 'Players to Target',
    subtitle: `Top pick in each position, on expected points over the next ${model.horizon.length} gameweeks`,
    groups: [{
      rows: topPicks.map(({ rec, label }) => ({
        name: rec.player.web_name,
        pill: rec.tag,
        pillStyle: rec.tag,
        sub: `${label} · ${teamsById.get(rec.player.team)?.short_name ?? ''} · ${formatPrice(rec.player.now_cost)}`,
        note: rec.reasons[0] || '',
      })),
    }],
  });
}

// ---------------------------------------------------------------------
// My Squad (pulls the user's real FPL team, read-only, via their Team ID)
// ---------------------------------------------------------------------

function getCurrentEventId() {
  const currentEvent = bootstrap.events.find((e) => e.is_current) ||
    bootstrap.events.find((e) => e.is_next);
  return currentEvent ? currentEvent.id : null;
}

function renderMySquad() {
  const container = document.getElementById('my-squad-container');
  const name = localStorage.getItem(STORAGE_KEY_NAME);
  const teamId = localStorage.getItem(STORAGE_KEY_TEAM_ID);

  // Rivals need your squad; until it loads, explain where to add it.
  const rivals = document.getElementById('rivals-container');
  if (rivals) {
    rivals.innerHTML = '<p class="empty-text">Add your FPL Team ID under My Squad on the <a href="#dashboard">Dashboard</a> to compare yourself with your mini-league rivals.</p>';
  }

  if (!name || !teamId) {
    renderSquadSetupForm(container, name, teamId);
    return;
  }

  loadAndRenderSquad(container, teamId);
}

function renderSquadSetupForm(container, existingName, existingTeamId) {
  container.innerHTML = `
    <div class="setup-card">
      <p class="setup-hint">Enter your name for a personal greeting, and your FPL Team ID to pull in your actual squad (read-only — no login needed). Your Team ID is the number in your FPL team URL, e.g. fantasy.premierleague.com/entry/<strong>1234567</strong>/event/1.</p>
      <div class="setup-row">
        <input type="text" id="setup-name" class="lookup-input" placeholder="Your name" value="${escapeHtml(existingName)}" />
        <input type="text" id="setup-team-id" class="lookup-input" placeholder="Your FPL Team ID" value="${escapeHtml(existingTeamId)}" />
        <button class="lookup-button" id="setup-save">Save</button>
      </div>
    </div>
  `;

  document.getElementById('setup-save').addEventListener('click', () => {
    const nameVal = document.getElementById('setup-name').value.trim();
    const teamIdVal = document.getElementById('setup-team-id').value.trim();

    if (nameVal) localStorage.setItem(STORAGE_KEY_NAME, nameVal);
    if (teamIdVal) {
      localStorage.setItem(STORAGE_KEY_TEAM_ID, teamIdVal);
      trackEvent('team-id-entered', 'Team ID entered');
    }

    renderGreeting();
    renderMySquad();
  });
}

async function loadAndRenderSquad(container, teamId) {
  container.innerHTML = '<p class="loading-text">Loading your squad…</p>';

  const eventId = getCurrentEventId();
  if (!eventId) {
    container.innerHTML = '<p class="empty-text">Could not determine the current gameweek.</p>';
    return;
  }

  let entryInfo, picksData, history, transfers;
  try {
    if (!/^\d+$/.test(teamId)) throw new Error('Team ID should be a number');
    [entryInfo, picksData] = await Promise.all([
      getEntryInfo(teamId),
      getEntryPicks(teamId, eventId),
    ]);
    // Needed for selling prices, free transfers and chips. If these fail,
    // the squad still shows - those tools just fall back to estimates.
    [history, transfers] = await Promise.all([
      getEntryHistory(teamId).catch(() => null),
      getEntryTransfers(teamId).catch(() => null),
    ]);
    // On a Free Hit week, the picks are the temporary team. The squad you
    // plan transfers for is the one you return to: the previous week's.
    if (picksData.active_chip === 'freehit' && eventId > 1) {
      const realPicks = await getEntryPicks(teamId, eventId - 1).catch(() => null);
      if (realPicks) picksData = { ...realPicks, freeHitActive: true };
    }
  } catch (err) {
    container.innerHTML = `
      <div class="setup-card">
        <p class="empty-text">Couldn't load that team (${escapeHtml(err.message)}). Double-check your Team ID.</p>
        <button class="lookup-button" id="squad-retry">Try a different Team ID</button>
      </div>
    `;
    document.getElementById('squad-retry').addEventListener('click', () => {
      localStorage.removeItem(STORAGE_KEY_TEAM_ID);
      renderMySquad();
    });
    return;
  }

  const elementTypeNames = { 1: 'GKP', 2: 'DEF', 3: 'MID', 4: 'FWD' };
  const squadTagLabel = { Get: 'Keep', Monitor: 'Monitor', Avoid: 'Sell' };

  // Captaincy is a one-gameweek decision, so rank the starting XI by
  // next-GW expected points only (a double gameweek counts both games).
  const starterIds = picksData.picks.filter((pick) => pick.position <= 11).map((pick) => pick.element);
  const captainCandidates = getCaptainOptions(model, starterIds, 3);

  const playerRows = picksData.picks.map((pick) => {
    const rec = getProjection(model, pick.element);
    if (!rec) return '';
    const { player } = rec;
    const team = teamsById.get(player.team);
    const isBench = pick.position > 11;
    const captainTag = pick.is_captain ? '<span class="squad-captain-badge">C</span>'
      : pick.is_vice_captain ? '<span class="squad-captain-badge">VC</span>' : '';

    const squadTag = `<span class="rec-tag ${tagClassFor(rec.tag)}">${squadTagLabel[rec.tag]}</span>`;

    return `
      <div class="squad-player clickable-player${isBench ? ' is-bench' : ''}" data-player-id="${player.id}">
        <span class="squad-position-label">${elementTypeNames[player.element_type]}</span>
        ${badgeImgHtml(team)}
        <span class="squad-player-name">${player.web_name}</span>
        ${captainTag}
        <span class="squad-xpts num" title="Expected points next gameweek">${rec.xPtsNext.toFixed(1)}</span>
        ${squadTag}
      </div>
    `;
  }).join('');

  const captainRowsHtml = captainCandidates.map((rec, i) => {
    const { player } = rec;
    const team = teamsById.get(player.team);
    const next = rec.byEvent[0];
    const opponents = next ? next.fixtures.map(({ fx }) => {
      const o = teamsById.get(fx.opponentId);
      return `${o ? o.short_name : '?'}${fx.isHome ? ' (h)' : ' (a)'}`;
    }).join(' + ') : '';
    const extra = next && next.fixtureCount > 1 ? ' · double gameweek' : '';
    return `
      <div class="captain-option-row">
        <span class="captain-option-rank">${i + 1}</span>
        ${badgeImgHtml(team)}
        <span class="captain-option-name">${player.web_name}</span>
        <span class="captain-option-reason">${rec.xPtsNext.toFixed(1)} xPts vs ${opponents}${extra}</span>
      </div>
    `;
  }).join('');

  const captainCalloutHtml = captainCandidates.length
    ? `<div class="captain-callout"><div class="captain-callout-label">Captain options for GW ${model.nextEventId} — ranked by expected points, but the call is yours</div>${captainRowsHtml}</div>`
    : '';

  const squadIds = picksData.picks.map((pick) => pick.element);
  const bank = picksData.entry_history ? picksData.entry_history.bank : (entryInfo.last_deadline_bank ?? 0);
  const sellingPrices = getSellingPrices(squadIds, bootstrap, transfers, history && history.chips);
  const freeTransfers = estimateFreeTransfers(history, entryInfo, bootstrap);

  const freeHitNote = picksData.freeHitActive
    ? '<p class="squad-note">You played Free Hit last gameweek, so this shows the squad you return to.</p>'
    : '';

  container.innerHTML = `
    <div class="squad-header">
      <span style="font-weight:600">${escapeHtml(entryInfo.name)}</span>
      <span class="squad-meta">Bank <span class="num">${formatPrice(bank)}</span>${freeTransfers ? ` · <span class="num">${freeTransfers.free}</span> free transfer${freeTransfers.free === 1 ? '' : 's'}` : ''}</span>
      <button class="squad-edit-link" id="squad-edit">Change team</button>
    </div>
    ${freeHitNote}
    ${captainCalloutHtml}
    ${renderTransferCard(squadIds, bank, sellingPrices, freeTransfers, transfers)}
    ${renderChipCard(squadIds, history, entryInfo.name)}
    <div class="squad-grid">${playerRows}</div>
  `;

  document.getElementById('squad-edit').addEventListener('click', () => {
    renderSquadSetupForm(container, localStorage.getItem(STORAGE_KEY_NAME), localStorage.getItem(STORAGE_KEY_TEAM_ID));
  });

  setUpRivals(entryInfo, picksData, eventId);
  renderPriceWatch(new Set(squadIds));
}

// ---------------------------------------------------------------------
// Transfer suggestions
// ---------------------------------------------------------------------

function renderTransferCard(squadIds, bank, sellingPrices, freeTransfers, transfers) {
  const result = suggestTransfers(model, squadIds, bank, sellingPrices, freeTransfers, 3);

  const rows = result.moves.map((mv) => {
    const priceOut = getPriceOutlook(mv.in.player);
    const riseNote = priceOut && priceOut.direction === 'rise' && priceOut.expectedTonight
      ? ' <span class="price-flag price-rise">rising tonight</span>' : '';
    const verdictClass = mv.isFree ? (mv.gain < 1.5 ? 'tag-monitor' : 'tag-get')
      : mv.verdict === 'Worth the -4' ? 'tag-get' : 'tag-avoid';
    return `
      <div class="transfer-row">
        <div class="transfer-swap">
          <span class="transfer-out clickable-player" data-player-id="${mv.out.player.id}">${mv.out.player.web_name}</span>
          <span class="transfer-arrow">→</span>
          <span class="transfer-in clickable-player" data-player-id="${mv.in.player.id}">${badgeImgHtml(teamsById.get(mv.in.player.team))}${mv.in.player.web_name}</span>${riseNote}
          <span class="rec-tag ${verdictClass}">${mv.isFree ? (mv.gain < 1.5 ? 'Marginal' : 'Free') : mv.verdict}</span>
        </div>
        <div class="transfer-detail">
          <span class="num">+${mv.gain.toFixed(1)}</span> xPts over ${mv.gameweeks} GWs${mv.isFree ? '' : ` (<span class="num">${mv.netGain >= 0 ? '+' : ''}${mv.netGain.toFixed(1)}</span> after the hit)`}
          · sell ${formatPrice(mv.sell)}, buy ${formatPrice(mv.cost)}, bank after ${formatPrice(mv.bankAfter)}
        </div>
      </div>
    `;
  }).join('');

  const caveat = transfers
    ? 'Selling prices are worked out from your transfer history.'
    : 'Selling prices are estimates (transfer history unavailable).';

  return `
    <div class="tool-card">
      <div class="tool-card-label">Transfer suggestions</div>
      ${result.advice ? `<p class="tool-advice">${result.advice}</p>` : ''}
      ${rows}
      <p class="tool-footnote">Each move is scored on how much it lifts your best XI plus captain over the next ${result.gameweeks || 4} gameweeks, so bench-only upgrades score low. Made one at a time, in order. Based on your squad at the last deadline. ${caveat}</p>
    </div>
  `;
}

// ---------------------------------------------------------------------
// Chip planner
// ---------------------------------------------------------------------

function renderChipCard(squadIds, history, teamName) {
  if (!history) return '';
  const plans = planChips(model, squadIds, bootstrap, history);
  if (!plans.length) return '';

  const available = plans.filter((p) => !p.used);
  const used = plans.filter((p) => p.used);
  const expiry = available[0] ? available[0].expiry : '';

  if (available.length) {
    setShareCard('chips', {
      title: 'My chip plan',
      subtitle: teamName ? `${teamName} · ${expiry}` : expiry,
      groups: [{
        rows: available.map((p) => ({
          name: p.label,
          pill: p.bestEventId ? `Best: GW${p.bestEventId}` : '',
          note: p.detail,
          noteLines: 3,
        })),
      }],
    }, false);
  }
  const shareButton = available.length
    ? `<button class="share-button" type="button" data-share="chips" aria-label="Share my chip plan as an image">${SHARE_ICON}Share</button>`
    : '';

  const rows = available.map((p) => `
    <div class="chip-row">
      <span class="chip-name">${p.label}</span>
      ${p.bestEventId ? `<span class="chip-gw">Best: GW${p.bestEventId}</span>` : ''}
      <div class="chip-detail">${escapeHtml(p.detail)}</div>
    </div>
  `).join('');

  return `
    <div class="tool-card">
      <div class="tool-card-head"><div class="tool-card-label">Chip planner</div>${shareButton}</div>
      ${available.length ? `<p class="tool-advice">${expiry}</p>${rows}` : '<p class="tool-advice">All chips for this half of the season are used.</p>'}
      ${used.length ? `<p class="tool-footnote">Already used: ${used.map((p) => p.label).join(', ')}.</p>` : ''}
      <p class="tool-footnote">Based on your current squad's expected points for the next ${model.horizon.length} gameweeks. Transfers you make will change the picture.</p>
    </div>
  `;
}

// ---------------------------------------------------------------------
// Mini-league rivals (lives on the Table & Prices page, but needs the
// squad loaded on the Dashboard first)
// ---------------------------------------------------------------------

function setUpRivals(entryInfo, myPicks, eventId) {
  const container = document.getElementById('rivals-container');
  if (!container) return;
  const leagues = (entryInfo.leagues?.classic || []).filter((l) => l.league_type === 'x');
  if (!leagues.length) {
    container.innerHTML = '<p class="empty-text">You\'re not in any private mini-leagues yet.</p>';
    return;
  }

  const saved = localStorage.getItem(STORAGE_KEY_LEAGUE);
  const selectedId = leagues.some((l) => String(l.id) === saved) ? saved : '';

  container.innerHTML = `
    <div class="tool-card">
      <div class="setup-row">
        <select id="league-select" class="lookup-input">
          <option value="">Pick one of your leagues…</option>
          ${leagues.map((l) => `<option value="${l.id}"${String(l.id) === selectedId ? ' selected' : ''}>${escapeHtml(l.name)} (you're ${l.entry_rank ?? '?'} of ${l.rank_count ?? '?'})</option>`).join('')}
        </select>
      </div>
      <div id="rivals-body"></div>
    </div>
  `;

  const select = document.getElementById('league-select');
  select.addEventListener('change', () => {
    localStorage.setItem(STORAGE_KEY_LEAGUE, select.value);
    if (select.value) loadRivals(Number(select.value), entryInfo.id, myPicks, eventId);
    else document.getElementById('rivals-body').innerHTML = '';
  });
  if (selectedId) loadRivals(Number(selectedId), entryInfo.id, myPicks, eventId);
}

async function mapWithLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]).catch(() => null);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

async function loadRivals(leagueId, myEntryId, myPicks, eventId) {
  const body = document.getElementById('rivals-body');
  body.innerHTML = '<p class="loading-text">Loading rivals\' teams…</p>';

  let standings;
  try {
    standings = await getLeagueStandings(leagueId);
  } catch (err) {
    body.innerHTML = `<p class="empty-text">Couldn't load that league (${escapeHtml(err.message)}).</p>`;
    return;
  }

  const rivals = chooseRivals(standings, myEntryId, 15);
  const rivalPicks = (await mapWithLimit(rivals, 5, (r) => getEntryPicks(r.entry, eventId))).filter(Boolean);
  if (document.getElementById('league-select')?.value !== String(leagueId)) return; // switched league meanwhile

  const ownership = getLeagueOwnership(model, rivalPicks, myPicks);
  if (!ownership) {
    body.innerHTML = '<p class="empty-text">No rivals\' teams could be loaded.</p>';
    return;
  }

  const row = (r) => {
    const p = r.projection.player;
    return `
      <div class="rival-row clickable-player" data-player-id="${p.id}">
        ${badgeImgHtml(teamsById.get(p.team))}
        <span class="rival-name">${p.web_name}</span>
        <span class="rival-eo">League EO <span class="num">${Math.round(r.leagueEo * 100)}%</span> · yours <span class="num">${Math.round(r.myMult * 100)}%</span></span>
        <span class="rival-swing num ${r.swing < 0 ? 'is-neg' : 'is-pos'}">${r.swing > 0 ? '+' : ''}${r.swing.toFixed(1)}</span>
      </div>
    `;
  };

  const captainLine = ownership.captains.length
    ? `<p class="tool-advice">Rivals' captains: ${ownership.captains.map((c) => `${c.projection.player.web_name} <span class="num">${Math.round(c.captainShare * 100)}%</span>`).join(', ')}</p>`
    : '';

  body.innerHTML = `
    <p class="tool-footnote">Compared with the ${ownership.rivals} rivals closest to you in ${escapeHtml(standings.league?.name || 'this league')}, using their teams from the last deadline. EO (effective ownership) counts a captain twice.</p>
    ${captainLine}
    <div class="rival-columns">
      <div>
        <div class="rival-col-label">Threats — they own, you don't (enough)</div>
        ${ownership.threats.map(row).join('') || '<p class="empty-text">None.</p>'}
      </div>
      <div>
        <div class="rival-col-label">Your edges — you own more than them</div>
        ${ownership.edges.map(row).join('') || '<p class="empty-text">None.</p>'}
      </div>
    </div>
    <p class="tool-footnote">The number on the right is roughly how many points you'd gain (+) or lose (−) on these rivals next gameweek if the player scores their expected points. A threat you can't cover is a reason to consider them, not a must-buy.</p>
  `;
}

// ---------------------------------------------------------------------
// Price changes
// ---------------------------------------------------------------------

function renderPriceWatch(mySquadIds = new Set()) {
  const container = document.getElementById('price-watch-container');
  if (!container) return;
  const watch = getPriceWatch(bootstrap, 8);

  const row = ({ player, outlook }) => {
    const owned = mySquadIds.has(player.id);
    const team = teamsById.get(player.team);
    const tonight = outlook.expectedTonight
      ? `<span class="price-flag ${outlook.direction === 'rise' ? 'price-rise' : 'price-fall'}">expected tonight</span>` : '';
    return `
      <div class="rec-item clickable-player${owned ? ' is-owned' : ''}" data-player-id="${player.id}">
        <div class="rec-item-header">
          <span class="rec-item-name">${badgeImgHtml(team)}${player.web_name}${owned ? ' <span class="squad-captain-badge" title="This player is in your FPL squad">In your squad</span>' : ''}</span>
          ${tonight}
        </div>
        <div class="rec-item-reason">${formatPrice(player.now_cost)} · <span class="num">${Math.abs(outlook.pct).toFixed(0)}%</span> of the way to a ${outlook.direction}</div>
      </div>
    `;
  };

  const ownedFallers = watch.fallers.filter((r) => mySquadIds.has(r.player.id));
  const warning = ownedFallers.length
    ? `<p class="tool-advice">${ownedFallers.map((r) => r.player.web_name).join(', ')} ${ownedFallers.length === 1 ? 'is' : 'are'} close to a price drop. If you were selling anyway, doing it before tonight's update saves £0.1m.</p>`
    : '';

  container.innerHTML = `
    ${watch.calibrating ? '<p class="tool-advice">FPL is recalibrating price changes right now, so projections may be off.</p>' : ''}
    ${warning}
    <div class="price-columns">
      <div class="rec-position-block"><div class="rec-position-label">Rising</div>${watch.risers.map(row).join('') || '<p class="empty-text">No one close to a rise.</p>'}</div>
      <div class="rec-position-block"><div class="rec-position-label">Falling</div>${watch.fallers.map(row).join('') || '<p class="empty-text">No one close to a fall.</p>'}</div>
    </div>
  `;
}

// ---------------------------------------------------------------------
// Player detail modal (click any player card/row to open)
// ---------------------------------------------------------------------

function wireUpPlayerModal() {
  const overlay = document.getElementById('player-modal-overlay');

  document.addEventListener('click', (e) => {
    const target = e.target.closest('[data-player-id]');
    if (target) {
      openPlayerModal(parseInt(target.dataset.playerId, 10));
    }
  });

  document.getElementById('modal-close').addEventListener('click', closePlayerModal);
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closePlayerModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closePlayerModal();
  });
}

function closePlayerModal() {
  document.getElementById('player-modal-overlay').classList.remove('open');
}

async function openPlayerModal(playerId) {
  const player = bootstrap.elements.find((p) => p.id === playerId);
  if (!player) return;

  const overlay = document.getElementById('player-modal-overlay');
  const body = document.getElementById('modal-body');
  const team = teamsById.get(player.team);
  const rec = getProjection(model, playerId);
  if (!rec) return;

  const priceStr = `£${(player.now_cost / 10).toFixed(1)}m`;
  const setPieceRoles = [];
  if (player.penalties_order === 1) setPieceRoles.push('Penalties');
  if (player.direct_freekicks_order === 1) setPieceRoles.push('Free kicks');
  if (player.corners_and_indirect_freekicks_order === 1) setPieceRoles.push('Corners');

  const isGoalkeeper = player.element_type === 1;
  const thirdStatLabel = isGoalkeeper ? 'Saves' : 'Goals';
  const thirdStatValue = isGoalkeeper ? player.saves : player.goals_scored;
  const fourthStatLabel = isGoalkeeper ? 'Clean Sheets' : 'Assists';
  const fourthStatValue = isGoalkeeper ? player.clean_sheets : player.assists;

  body.innerHTML = `
    <div class="modal-header">
      ${badgeImgHtml(team, 'club-badge-lg')}
      <div>
        <div class="modal-player-name">${player.web_name}</div>
        <div class="modal-player-team">${team.name}</div>
      </div>
    </div>

    <div class="modal-stat-grid">
      <div class="modal-stat"><div class="modal-stat-label">Price</div><div class="modal-stat-value">${priceStr}</div></div>
      <div class="modal-stat"><div class="modal-stat-label">Owned</div><div class="modal-stat-value">${player.selected_by_percent}%</div></div>
      <div class="modal-stat"><div class="modal-stat-label">${thirdStatLabel}</div><div class="modal-stat-value">${thirdStatValue}</div></div>
      <div class="modal-stat"><div class="modal-stat-label">${fourthStatLabel}</div><div class="modal-stat-value">${fourthStatValue}</div></div>
      <div class="modal-stat"><div class="modal-stat-label">Form</div><div class="modal-stat-value">${player.form}</div></div>
      <div class="modal-stat"><div class="modal-stat-label">${isGoalkeeper ? 'Saves /90' : 'xGI /90'}</div><div class="modal-stat-value">${isGoalkeeper ? (player.saves && player.minutes ? (player.saves / (player.minutes / 90)).toFixed(2) : '—') : (player.expected_goal_involvements_per_90 ?? '—')}</div></div>
    </div>

    <div class="modal-section-title">Expected points</div>
    <div class="modal-stat-grid">
      <div class="modal-stat"><div class="modal-stat-label">Next GW</div><div class="modal-stat-value">${rec.xPtsNext.toFixed(1)}</div></div>
      <div class="modal-stat"><div class="modal-stat-label">Next ${model.horizon.length} GWs</div><div class="modal-stat-value">${rec.xPtsHorizon.toFixed(1)}</div></div>
      <div class="modal-stat"><div class="modal-stat-label">FPL's estimate</div><div class="modal-stat-value">${escapeHtml(player.ep_next ?? '—')}</div></div>
    </div>
    <div class="xpts-by-gw">${rec.byEvent.map((e) => `<span class="xpts-gw${e.fixtureCount === 0 ? ' is-blank' : e.fixtureCount > 1 ? ' is-double' : ''}">GW${e.eventId} <span class="num">${e.xPts.toFixed(1)}</span></span>`).join('')}</div>

    <div class="modal-section-title">Recommendation</div>
    <span class="rec-tag ${tagClassFor(rec.tag)}">${rec.tag}</span>
    <ul class="modal-reasons">
      ${rec.reasons.map((r) => `<li>${r}</li>`).join('') || '<li>No standout factors either way.</li>'}
    </ul>

    ${setPieceRoles.length ? `<div class="modal-section-title">Set pieces</div><p style="margin:0;font-size:0.85rem">${setPieceRoles.join(', ')}</p>` : ''}

    <div class="modal-section-title">Vs next opponent</div>
    <p id="modal-opponent-detail" class="loading-text" style="padding:0">Loading…</p>
  `;

  overlay.classList.add('open');

  // Opponent history needs an extra fetch (element-summary), so it loads
  // in after the rest of the modal is already visible.
  const nextFx = rec.byEvent[0] && rec.byEvent[0].fixtures[0];
  if (!nextFx) {
    const detailEl = document.getElementById('modal-opponent-detail');
    detailEl.textContent = 'No fixture next gameweek.';
    detailEl.className = 'verdict-detail';
    return;
  }

  try {
    const summary = await getElementSummary(playerId);
    const opponent = teamsById.get(nextFx.fx.opponentId);
    const opponentName = opponent ? opponent.name : 'their next opponent';
    const h2h = getHistoryAgainstOpponent(summary, nextFx.fx.opponentId);
    const detailEl = document.getElementById('modal-opponent-detail');
    if (!detailEl) return; // modal may have been closed already

    if (h2h.matchCount > 0) {
      const t = h2h.totals;
      detailEl.textContent = `Vs ${opponentName} this season: ${t.goals} goals, ${t.assists} assists in ${t.minutes} mins across ${h2h.matchCount} match${h2h.matchCount === 1 ? '' : 'es'}. Shown for interest - too small a sample to affect the recommendation.`;
    } else {
      detailEl.textContent = `Hasn't faced ${opponentName} yet this season.`;
    }
    detailEl.className = 'verdict-detail';
  } catch (err) {
    const detailEl = document.getElementById('modal-opponent-detail');
    if (detailEl) detailEl.textContent = 'Could not load opponent history.';
  }
}

// ---------------------------------------------------------------------
// Startup - kept at the end so every setting and function above exists
// before anything runs.
// ---------------------------------------------------------------------

applyTheme(localStorage.getItem(STORAGE_KEY_THEME) || 'light');
wireUpThemeToggle();
wireUpPages();
initSound();

init();
