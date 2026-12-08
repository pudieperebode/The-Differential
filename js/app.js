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
  isGameweekLive,
} from './fpl-data.js';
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

const STORAGE_KEY_NAME = 'fpl_dashboard_name';
const STORAGE_KEY_TEAM_ID = 'fpl_dashboard_team_id';
const STORAGE_KEY_THEME = 'fpl_dashboard_theme';

let bootstrap, fixtures, model;
let teamsById, playersByName;

applyTheme(localStorage.getItem(STORAGE_KEY_THEME) || 'light');
wireUpThemeToggle();
initSound();

init();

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

async function init() {
  try {
    let liveByEvent;
    ({ bootstrap, fixtures, liveByEvent } = await loadDashboardData());
    // Score every player once; all sections below read from this.
    model = buildModel(bootstrap, fixtures, liveByEvent);
  } catch (err) {
    document.querySelector('.wrap').innerHTML =
      `<p class="empty-text">Couldn't load FPL data right now (${err.message}). Try refreshing.</p>`;
    return;
  }

  teamsById = new Map(bootstrap.teams.map((t) => [t.id, t]));
  playersByName = new Map(bootstrap.elements.map((p) => [`${p.first_name} ${p.second_name}`, p]));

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
  renderMySquad();
  populatePlayerList();
  wireUpLookup();
  wireUpPlayerModal();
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
// ---------------------------------------------------------------------
// Masthead
// ---------------------------------------------------------------------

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

  container.innerHTML = differentials.map((recommendation) => {
    const { player } = recommendation;
    const team = teamsById.get(player.team);
    const reason = recommendation.reasons[0] || '';
    return `
      <div class="rec-item clickable-player" data-player-id="${player.id}">
        <div class="rec-item-header">
          <span class="rec-item-name">${badgeImgHtml(team)}${player.web_name}</span>
          <span class="rec-tag ${tagClassFor(recommendation.tag)}">${recommendation.tag}</span>
        </div>
        <div class="rec-item-reason">${player.selected_by_percent}% owned · ${reason}</div>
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
  const swings = getFixtureSwingPicks(model, 3, 2, 2);

  if (swings.length === 0) {
    container.innerHTML = '<p class="empty-text">No team currently has 3 straight easy gameweeks lined up.</p>';
    return;
  }

  container.innerHTML = swings.map(({ team, players }) => {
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
        <div class="swing-team-header">${badgeImgHtml(team)}${team.name}</div>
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

  for (const pos of positions) {
    const top = getTopByPosition(model, pos.id, 4);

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
    if (teamIdVal) localStorage.setItem(STORAGE_KEY_TEAM_ID, teamIdVal);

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

  let entryInfo, picksData;
  try {
    [entryInfo, picksData] = await Promise.all([
      getEntryInfo(teamId),
      getEntryPicks(teamId, eventId),
    ]);
  } catch (err) {
    container.innerHTML = `
      <div class="setup-card">
        <p class="empty-text">Couldn't load that team (${err.message}). Double-check your Team ID.</p>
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

  container.innerHTML = `
    <div class="squad-header">
      <span style="font-weight:600">${escapeHtml(entryInfo.name)}</span>
      <button class="squad-edit-link" id="squad-edit">Change team</button>
    </div>
    ${captainCalloutHtml}
    <div class="squad-grid">${playerRows}</div>
  `;

  document.getElementById('squad-edit').addEventListener('click', () => {
    renderSquadSetupForm(container, localStorage.getItem(STORAGE_KEY_NAME), localStorage.getItem(STORAGE_KEY_TEAM_ID));
  });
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