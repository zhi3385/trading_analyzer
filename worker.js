// worker.js — Cloudflare Worker proxy for Yahoo Finance
//
// Notes:
// - caches.default is a no-op on *.workers.dev, so auth is memoized in module
//   scope (lives as long as the isolate) instead of the Cache API.
// - Only endpoints that actually need a crumb get one. v8/finance/chart does not.
// - When Yahoo returns 429 we back off for a while instead of hammering it.

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const YAHOO_HOST = 'https://query1.finance.yahoo.com';
const YAHOO_COOKIE_URL = 'https://fc.yahoo.com';
const YAHOO_CRUMB_URL = 'https://query1.finance.yahoo.com/v1/test/getcrumb';

const AUTH_TTL_MS = 30 * 60 * 1000;   // crumbs stay valid for a long time
const COOLDOWN_MS = 2 * 60 * 1000;    // back-off after a 429 from Yahoo

// Paths that need cookie + crumb. Everything else (e.g. v8/finance/chart) goes direct.
const CRUMB_PATHS = [
  /^\/v7\/finance\/options\//,
  /^\/v7\/finance\/quote/,
  /^\/v10\/finance\/quoteSummary\//,
];

// Edge cache TTL (seconds) per endpoint family.
function cacheTtlFor(path) {
  if (path.startsWith('/v8/finance/chart/')) return 300;
  if (path.startsWith('/v7/finance/options/')) return 60;
  return 30;
}

// ---- module-scope state (per isolate) ----
let auth = null;            // { cookie, crumb, ts }
let authPromise = null;     // in-flight refresh, shared by concurrent requests
let cooldownUntil = 0;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

class RateLimited extends Error {
  constructor(retryAfterSec) {
    super('Yahoo rate limit (429)');
    this.retryAfter = retryAfterSec;
  }
}

function json(obj, status, extra = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS, ...extra },
  });
}

function enterCooldown() {
  cooldownUntil = Date.now() + COOLDOWN_MS;
}

function extractCookies(res) {
  // getSetCookie() returns each Set-Cookie separately; keep only "name=value".
  const list = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : (res.headers.get('set-cookie') || '').split(/,(?=\s*[A-Za-z0-9_]+=)/);
  return list
    .map((c) => c.split(';')[0].trim())
    .filter(Boolean)
    .join('; ');
}

async function refreshAuth() {
  const cookieRes = await fetch(YAHOO_COOKIE_URL, {
    headers: { 'User-Agent': UA },
    redirect: 'manual',
  });
  if (cookieRes.status === 429) throw new RateLimited(COOLDOWN_MS / 1000);
  const cookie = extractCookies(cookieRes);
  if (!cookie) throw new Error('Failed to get Yahoo cookie');

  const crumbRes = await fetch(YAHOO_CRUMB_URL, {
    headers: { 'User-Agent': UA, Cookie: cookie, Accept: 'text/plain' },
  });
  if (crumbRes.status === 429) throw new RateLimited(COOLDOWN_MS / 1000);
  if (!crumbRes.ok) throw new Error('Crumb fetch failed: ' + crumbRes.status);

  const crumb = (await crumbRes.text()).trim();
  if (!crumb || crumb.includes('<') || crumb.length > 64) {
    throw new Error('Invalid crumb response');
  }
  return { cookie, crumb, ts: Date.now() };
}

async function getAuth(force = false) {
  if (!force && auth && Date.now() - auth.ts < AUTH_TTL_MS) return auth;
  // Deduplicate: concurrent requests share a single refresh.
  if (!authPromise) {
    authPromise = refreshAuth()
      .then((a) => (auth = a))
      .finally(() => (authPromise = null));
  }
  return authPromise;
}

async function callYahoo(path, params, needsCrumb, ttl, forceAuth = false) {
  const headers = { 'User-Agent': UA, Accept: 'application/json' };
  const qs = new URLSearchParams(params);
  qs.delete('crumb');

  if (needsCrumb) {
    const a = await getAuth(forceAuth);
    headers.Cookie = a.cookie;
    qs.set('crumb', a.crumb); // URLSearchParams handles encoding
  }

  const query = qs.toString();
  const url = `${YAHOO_HOST}${path}${query ? '?' + query : ''}`;

  return fetch(url, {
    headers,
    // Edge-cache successful responses only; never cache errors/429s.
    cf: needsCrumb
      ? undefined // crumb in URL makes cache keys unstable; rely on Cache-Control below
      : { cacheTtlByStatus: { '200-299': ttl, '400-599': 0 }, cacheEverything: true },
  });
}

export default {
  async fetch(request) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: { ...CORS, 'Access-Control-Max-Age': '86400' } });
    }
    if (request.method !== 'GET') return json({ error: 'Method not allowed' }, 405);

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/{2,}/g, '/');
    if (path === '/' || !/^\/v\d+\/finance\//.test(path)) {
      return json({ error: 'Usage: /v8/finance/chart/TICKER or /v7/finance/options/TICKER' }, 400);
    }

    const remaining = cooldownUntil - Date.now();
    if (remaining > 0) {
      const secs = Math.ceil(remaining / 1000);
      return json(
        { error: 'Rate limited', message: `Yahoo returned 429; cooling down for ${secs}s` },
        429,
        { 'Retry-After': String(secs) },
      );
    }

    const needsCrumb = CRUMB_PATHS.some((re) => re.test(path));
    const ttl = cacheTtlFor(path);

    try {
      let res = await callYahoo(path, url.searchParams, needsCrumb, ttl);

      // Stale/invalid crumb → refresh once and retry.
      if (needsCrumb && (res.status === 401 || res.status === 403)) {
        res = await callYahoo(path, url.searchParams, needsCrumb, ttl, true);
      }

      if (res.status === 429) {
        enterCooldown();
        return json(
          { error: 'Rate limited', message: 'Yahoo returned 429 (rate limit)' },
          429,
          { 'Retry-After': String(COOLDOWN_MS / 1000) },
        );
      }

      const body = await res.text();
      return new Response(body, {
        status: res.status,
        headers: {
          'Content-Type': 'application/json',
          ...CORS,
          'Cache-Control': res.ok ? `public, max-age=${ttl}` : 'no-store',
        },
      });
    } catch (err) {
      if (err instanceof RateLimited) {
        enterCooldown();
        return json(
          { error: 'Rate limited', message: 'Yahoo returned 429 on crumb request' },
          429,
          { 'Retry-After': String(err.retryAfter) },
        );
      }
      return json({ error: 'Worker error', message: err.message }, 502);
    }
  },
};
