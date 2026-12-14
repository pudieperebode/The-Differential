// netlify/functions/fpl-proxy.js
//
// The official FPL API (fantasy.premierleague.com/api/...) does not send
// CORS headers, so a browser fetch() call to it directly will be blocked.
// This function runs on Netlify's servers (not in the browser), fetches
// the real FPL data, and hands it back to your front-end with CORS allowed.
//
// Deployed automatically when you push this repo to Netlify (no extra
// setup needed beyond the file being in netlify/functions/).
//
// Usage from the browser:
//   fetch('/.netlify/functions/fpl-proxy?path=bootstrap-static/')
//   fetch('/.netlify/functions/fpl-proxy?path=fixtures/')
//   fetch('/.netlify/functions/fpl-proxy?path=element-summary/4/')
//   fetch('/.netlify/functions/fpl-proxy?path=team/set-piece-notes/')

const FPL_BASE_URL = 'https://fantasy.premierleague.com/api/';

// Only these path prefixes are allowed through the proxy. This keeps the
// function from being abused as an open proxy to arbitrary URLs.
const ALLOWED_PREFIXES = [
  'bootstrap-static',
  'fixtures',
  'element-summary',
  'team/set-piece-notes',
  'entry',
  'event/',
  'leagues-classic/',
];

// How long Netlify keeps a copy of each kind of answer, in seconds. While a
// copy is fresh, visitors get it straight from Netlify's cache: this
// function doesn't run, so it doesn't count towards the monthly limit, and
// FPL isn't asked again. Live data gets short times so scores and prices
// stay current; data that rarely changes gets longer ones.
const CACHE_SECONDS = [
  { prefix: 'fixtures', seconds: 60 },             // includes live scores
  { prefix: 'event/', seconds: 60 },               // live gameweek points
  { prefix: 'entry', seconds: 60 },                // someone's own team - see transfers quickly
  { prefix: 'leagues-classic/', seconds: 120 },    // mini-league standings
  { prefix: 'bootstrap-static', seconds: 300 },    // players, prices, injury news
  { prefix: 'element-summary', seconds: 300 },     // one player's history
  { prefix: 'team/set-piece-notes', seconds: 3600 },
];

function cacheHeaders(path) {
  const rule = CACHE_SECONDS.find((r) => path.startsWith(r.prefix));
  const seconds = rule ? rule.seconds : 60;
  return {
    // Browsers always check back with Netlify, so a refresh shows the
    // latest copy (e.g. your squad straight after a transfer).
    'Cache-Control': 'public, max-age=0, must-revalidate',
    // Netlify's cache: "durable" shares one copy across all of Netlify's
    // locations worldwide. Once a copy expires, the next visitor still gets
    // it instantly while a fresh one is fetched in the background
    // (stale-while-revalidate), so nobody waits on FPL.
    'Netlify-CDN-Cache-Control': `public, durable, s-maxage=${seconds}, stale-while-revalidate=${seconds * 2}`,
  };
}

// Errors are never cached, so a brief FPL hiccup isn't kept and repeated.
const NO_STORE = { 'Cache-Control': 'no-store', 'Netlify-CDN-Cache-Control': 'no-store' };

exports.handler = async (event) => {
  const path = event.queryStringParameters && event.queryStringParameters.path;

  if (!path) {
    return {
      statusCode: 400,
      headers: NO_STORE,
      body: JSON.stringify({ error: 'Missing "path" query parameter.' }),
    };
  }

  const isAllowed = ALLOWED_PREFIXES.some((prefix) => path.startsWith(prefix));
  if (!isAllowed) {
    return {
      statusCode: 403,
      headers: NO_STORE,
      body: JSON.stringify({ error: 'That FPL API path is not allowed through this proxy.' }),
    };
  }

  try {
    const response = await fetch(FPL_BASE_URL + path);

    if (!response.ok) {
      return {
        statusCode: response.status,
        headers: NO_STORE,
        body: JSON.stringify({ error: `FPL API responded with status ${response.status}` }),
      };
    }

    const data = await response.json();

    return {
      statusCode: 200,
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        ...cacheHeaders(path),
      },
      body: JSON.stringify(data),
    };
  } catch (err) {
    return {
      statusCode: 502,
      headers: NO_STORE,
      body: JSON.stringify({ error: 'Failed to reach the FPL API.', details: err.message }),
    };
  }
};