'use strict';
// Justin's personal Canadian deal sniper.
// Zero-dependency Node server. Personal use only: it reads DealForager's
// public Canada feed at a cached, reasonable rate and never republishes it
// beyond this password-protected page.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const lib = require('./lib');

const PORT = process.env.PORT || 3000;
const APP_PASSWORD = process.env.APP_PASSWORD || '';
const SOLDCOMPS_API_KEY = process.env.SOLDCOMPS_API_KEY || '';
const DEALFORAGER_BASE = (process.env.DEALFORAGER_BASE || 'https://dealforager.com').replace(/\/$/, '');
const DOMAIN_CA = '6'; // DealForager marketplace id for Canada (amazon.ca, CA$)
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36';

if (!APP_PASSWORD) {
  console.warn('WARNING: APP_PASSWORD is not set. The site is OPEN to anyone with the link. Set APP_PASSWORD in Render before sharing the URL.');
}
if (!SOLDCOMPS_API_KEY) {
  console.warn('NOTE: SOLDCOMPS_API_KEY is not set. eBay sold prices will show a link-out instead of numbers.');
}

// ---------- tiny cache ----------
const cache = new Map();
function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expires) { cache.delete(key); return null; }
  return hit.value;
}
function cacheSet(key, value, ttlMs) {
  cache.set(key, { value, expires: Date.now() + ttlMs });
  if (cache.size > 500) cache.delete(cache.keys().next().value);
}

async function fetchJson(url, opts = {}, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { ...opts, signal: ctrl.signal });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* leave null */ }
    return { status: r.status, json, text };
  } finally { clearTimeout(timer); }
}

// ---------- DealForager feed ----------
const PRODUCT_PARAMS = ['search', 'sort', 'minSavings', 'minDifference',
  'minUsed', 'maxUsed', 'minNew', 'maxNew', 'a', 'p', 's', 'd', 'u', 'l'];

async function getDeals(query) {
  const params = new URLSearchParams({ domain: DOMAIN_CA });
  for (const k of PRODUCT_PARAMS) {
    const v = query.get(k);
    if (v != null && v !== '') params.set(k, v.slice(0, 200));
  }
  const key = 'deals:' + params.toString();
  const hit = cacheGet(key);
  if (hit) return hit;
  const { status, json } = await fetchJson(`${DEALFORAGER_BASE}/api/products?${params}`, {
    headers: { 'user-agent': UA, accept: 'application/json' },
  });
  if (status !== 200 || !Array.isArray(json)) {
    throw new Error(`DealForager products request failed (HTTP ${status})`);
  }
  const deals = json.map(lib.normalizeProduct).filter(Boolean);
  const result = { deals, fetchedAt: new Date().toISOString(), count: deals.length };
  cacheSet(key, result, 60 * 1000);
  return result;
}

// Live events: poll upstream at most every 15s, and only while someone has
// the page open (a client asked recently). Buffer the last 500 events.
const live = { events: [], latestId: 0, lastPoll: 0, lastClientAsk: 0, polling: false, error: null };
async function pollLive() {
  if (live.polling) return;
  if (Date.now() - live.lastPoll < 15000) return;
  if (Date.now() - live.lastClientAsk > 2 * 60 * 1000 && live.latestId !== 0) return;
  live.polling = true;
  live.lastPoll = Date.now();
  try {
    const { status, json } = await fetchJson(
      `${DEALFORAGER_BASE}/api/livefeed?domain=${DOMAIN_CA}&after=${live.latestId}`,
      { headers: { 'user-agent': UA, accept: 'application/json' } });
    if (status !== 200 || !json || !Array.isArray(json.events)) {
      throw new Error(`livefeed HTTP ${status}`);
    }
    const fresh = json.events.map(lib.normalizeEvent).filter(Boolean);
    const seen = new Set(live.events.map(e => e.eventId));
    for (const e of fresh) if (!seen.has(e.eventId)) live.events.push(e);
    live.events = live.events.slice(-500);
    if (json.latest_id) live.latestId = json.latest_id;
    live.error = null;
  } catch (err) {
    live.error = String(err.message || err);
  } finally { live.polling = false; }
}
async function getLive(after) {
  live.lastClientAsk = Date.now();
  await pollLive();
  const events = after > 0
    ? live.events.filter(e => e.eventId > after)
    : live.events.slice(-50);
  return { events, latestId: live.latestId, error: live.error, fetchedAt: new Date().toISOString() };
}

// ---------- FX (USD -> CAD) for eBay sold prices ----------
async function getFxRate() {
  const hit = cacheGet('fx:usd-cad');
  if (hit) return hit;
  try {
    const { status, json } = await fetchJson('https://api.frankfurter.app/latest?from=USD&to=CAD', {}, 8000);
    const rate = json && json.rates && json.rates.CAD;
    if (status === 200 && typeof rate === 'number') {
      cacheSet('fx:usd-cad', rate, 12 * 60 * 60 * 1000);
      return rate;
    }
  } catch { /* fall through */ }
  return null;
}

// ---------- eBay sold (SoldComps.io, free key) ----------
async function getEbayResale(title) {
  const query = lib.resaleQuery(title, 7);
  const link = lib.ebaySoldSearchUrl(query);
  if (!SOLDCOMPS_API_KEY) {
    return { configured: false, query, link, message: 'eBay sold lookup is not configured yet. Add a free SoldComps.io key as SOLDCOMPS_API_KEY in Render.' };
  }
  const key = 'ebay:' + query.toLowerCase();
  const hit = cacheGet(key);
  if (hit) return hit;
  const url = 'https://www.soldcomps.io/v1/sold?' + new URLSearchParams({
    q: query, limit: '10', days: '90',
  });
  const { status, json } = await fetchJson(url, {
    headers: { authorization: `Bearer ${SOLDCOMPS_API_KEY}`, accept: 'application/json' },
  }, 30000);
  if (status !== 200 || !json) {
    const code = json && json.error && json.error.code;
    return { configured: true, query, link, error: `eBay sold lookup failed (HTTP ${status}${code ? ', ' + code : ''}). Try the eBay link instead.` };
  }
  const fx = await getFxRate();
  const summary = lib.summarizeEbaySold(json, fx);
  const result = {
    configured: true, query, link, source: 'SoldComps.io',
    creditsRemaining: json.credits ? json.credits.remaining : null,
    ...summary,
  };
  cacheSet(key, result, 6 * 60 * 60 * 1000);
  return result;
}

// ---------- Local resale (Kijiji Red Deer asking prices) ----------
async function getLocalResale(title) {
  const query = lib.resaleQuery(title, 5);
  const links = { kijiji: lib.kijijiSearchUrl(query), marketplace: lib.marketplaceSearchUrl(query) };
  const key = 'local:' + query.toLowerCase();
  const hit = cacheGet(key);
  if (hit) return hit;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    let html;
    try {
      const r = await fetch(links.kijiji, {
        headers: { 'user-agent': UA, 'accept-language': 'en-CA,en;q=0.9' },
        signal: ctrl.signal,
      });
      if (r.status !== 200) throw new Error(`Kijiji HTTP ${r.status}`);
      html = await r.text();
    } finally { clearTimeout(timer); }
    const listings = lib.parseKijijiListings(html);
    const result = {
      query, links, source: 'Kijiji Red Deer (asking prices, not confirmed sold)',
      ...lib.summarizeLocal(listings),
    };
    cacheSet(key, result, 60 * 60 * 1000);
    return result;
  } catch (err) {
    return { query, links, error: `Local lookup failed (${err.message}). Use the Kijiji / Marketplace links instead.`, count: 0, items: [] };
  }
}

// ---------- auth ----------
const sessions = new Set();
function isAuthed(req) {
  if (!APP_PASSWORD) return true;
  const cookie = req.headers.cookie || '';
  const m = cookie.match(/(?:^|;\s*)ds_session=([a-f0-9]+)/);
  return !!(m && sessions.has(m[1]));
}
function passwordOk(given) {
  if (!APP_PASSWORD) return true;
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(APP_PASSWORD);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---------- http ----------
const PUBLIC_DIR = path.join(__dirname, 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.ico': 'image/x-icon' };

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-robots-tag': 'noindex, nofollow',
  });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 10000) req.destroy(); });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;

    if (p === '/api/health') return sendJson(res, 200, { ok: true });

    if (p === '/login' && req.method === 'POST') {
      const body = new URLSearchParams(await readBody(req));
      if (passwordOk(body.get('password'))) {
        const token = crypto.randomBytes(24).toString('hex');
        sessions.add(token);
        res.writeHead(302, {
          location: '/',
          'set-cookie': `ds_session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${60 * 60 * 24 * 30}`,
        });
        return res.end();
      }
      res.writeHead(302, { location: '/?login=failed' });
      return res.end();
    }

    if (!isAuthed(req)) {
      if (p.startsWith('/api/')) return sendJson(res, 401, { error: 'login required' });
      return serveFile(res, 'login.html');
    }

    if (p === '/api/config') {
      return sendJson(res, 200, {
        ebayConfigured: !!SOLDCOMPS_API_KEY,
        passwordSet: !!APP_PASSWORD,
        categories: Object.keys(lib.CATEGORIES_CA),
      });
    }
    if (p === '/api/deals') return sendJson(res, 200, await getDeals(url.searchParams));
    if (p === '/api/live') {
      const after = parseInt(url.searchParams.get('after') || '0', 10) || 0;
      return sendJson(res, 200, await getLive(after));
    }
    if (p === '/api/resale/ebay') {
      const title = url.searchParams.get('title') || '';
      if (!title) return sendJson(res, 400, { error: 'title required' });
      return sendJson(res, 200, await getEbayResale(title));
    }
    if (p === '/api/resale/local') {
      const title = url.searchParams.get('title') || '';
      if (!title) return sendJson(res, 400, { error: 'title required' });
      return sendJson(res, 200, await getLocalResale(title));
    }
    if (p.startsWith('/api/')) return sendJson(res, 404, { error: 'not found' });

    const file = p === '/' ? 'index.html' : p.slice(1);
    if (!/^[a-zA-Z0-9._-]+$/.test(file)) { res.writeHead(404); return res.end('not found'); }
    return serveFile(res, file);
  } catch (err) {
    console.error(err);
    return sendJson(res, 502, { error: String(err.message || err) });
  }
});

function serveFile(res, file) {
  const full = path.join(PUBLIC_DIR, file);
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('not found'); }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] || 'application/octet-stream',
      'cache-control': 'no-cache',
      'x-robots-tag': 'noindex, nofollow',
    });
    res.end(data);
  });
}

if (require.main === module) {
  server.listen(PORT, () => console.log(`Deal sniper listening on port ${PORT}`));
}
module.exports = { server };
