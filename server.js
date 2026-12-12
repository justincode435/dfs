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
  if (cache.size > 1000) cache.delete(cache.keys().next().value);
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

// Live events: poll upstream at most every 5s (v1.1; was 15s), and only
// while someone has the page open (a client asked recently). Buffer the
// last 500 events. On upstream error/block, back off exponentially to 60s.
const live = { events: [], latestId: 0, lastPoll: 0, lastClientAsk: 0, polling: false, error: null, backoffMs: 5000 };
async function pollLive() {
  if (live.polling) return;
  if (Date.now() - live.lastPoll < live.backoffMs) return;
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
    live.backoffMs = 5000;
  } catch (err) {
    live.error = String(err.message || err);
    live.backoffMs = Math.min(live.backoffMs * 2, 60000);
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

// ---------- Local resale (automatic, multi-source asking prices) ----------
// Sources combined into one average: Kijiji (Alberta), TownPost (Alberta),
// Used.ca (best-effort; Cloudflare often blocks), Craigslist Calgary +
// Edmonton. Alberta first; if fewer than 3 reliable comps, expand to
// Canada (Kijiji + Used.ca Canada-wide). Facebook Marketplace: link-out.
// Requests are paced per source and jobs run through a small queue so the
// sources are never hammered; results cache for 1 hour.
const sleep = ms => new Promise(r => setTimeout(r, ms));
const sourceChains = new Map();
function paced(source, minGapMs, fn) {
  const prev = sourceChains.get(source) || Promise.resolve();
  const run = prev.then(async () => {
    const last = paced.lastAt[source] || 0;
    const wait = last + minGapMs - Date.now();
    if (wait > 0) await sleep(wait);
    paced.lastAt[source] = Date.now();
    return fn();
  });
  sourceChains.set(source, run.catch(() => {}));
  return run;
}
paced.lastAt = {};

async function fetchText(url, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      headers: { 'user-agent': UA, 'accept-language': 'en-CA,en;q=0.9', accept: 'text/html' },
      signal: ctrl.signal, redirect: 'follow',
    });
    if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
    return await r.text();
  } finally { clearTimeout(timer); }
}
// One source fetch; failure = contributes nothing (never breaks the card).
async function sourceListings(source, gapMs, url, parse) {
  try {
    const html = await paced(source, gapMs, () => fetchText(url));
    return { source, ok: true, listings: parse(html) };
  } catch (err) {
    return { source, ok: false, error: String(err.message || err), listings: [] };
  }
}

function localLinks(query) {
  return {
    kijiji: lib.kijijiSearchUrl(query, 'alberta'),
    townpost: lib.townpostSearchUrl(query),
    usedca: lib.usedCaSearchUrl(query, 'alberta'),
    craigslistCalgary: lib.craigslistSearchUrl('calgary', query),
    craigslistEdmonton: lib.craigslistSearchUrl('edmonton', query),
    marketplace: lib.marketplaceSearchUrl(query),
  };
}

async function fetchLocalComps(title, query, refPrice) {
  const brand = (lib.tokens(title)[0] || query.split(' ')[0] || '').trim();
  const status = [];
  const all = [];
  const collect = results => {
    for (const s of results) {
      status.push({ source: s.source, ok: s.ok, found: s.listings.length, error: s.error || null });
      all.push(...s.listings);
    }
    return lib.filterComps(all, query, refPrice);
  };
  // 1) Alberta, full query, all sources.
  let comps = collect(await Promise.all([
    sourceListings('Kijiji', 900, lib.kijijiSearchUrl(query, 'alberta'),
      h => lib.parseJsonLdListings(h, 'Kijiji')),
    sourceListings('TownPost', 900, lib.townpostSearchUrl(query),
      h => lib.parseTownPostListings(h)),
    sourceListings('Used.ca', 1500, lib.usedCaSearchUrl(query, 'alberta'),
      h => lib.parseUsedCaListings(h)),
    sourceListings('Craigslist Calgary', 1200, lib.craigslistSearchUrl('calgary', query),
      h => lib.parseJsonLdListings(h, 'Craigslist Calgary')),
    sourceListings('Craigslist Edmonton', 1200, lib.craigslistSearchUrl('edmonton', query),
      h => lib.parseJsonLdListings(h, 'Craigslist Edmonton')),
  ]));
  let scope = 'alberta';
  // 2) Alberta thin: broader brand search (match filter still requires
  //    brand + another meaningful token from the deal title).
  if (comps.length < 3 && brand && brand.toLowerCase() !== query.toLowerCase()) {
    comps = collect(await Promise.all([
      sourceListings('Kijiji', 900, lib.kijijiSearchUrl(brand, 'alberta'),
        h => lib.parseJsonLdListings(h, 'Kijiji')),
      sourceListings('TownPost', 900, lib.townpostSearchUrl(brand),
        h => lib.parseTownPostListings(h)),
      sourceListings('Craigslist Calgary', 1200, lib.craigslistSearchUrl('calgary', brand),
        h => lib.parseJsonLdListings(h, 'Craigslist Calgary')),
      sourceListings('Craigslist Edmonton', 1200, lib.craigslistSearchUrl('edmonton', brand),
        h => lib.parseJsonLdListings(h, 'Craigslist Edmonton')),
    ]));
  }
  // 3) Still thin: expand to Canada.
  if (comps.length < 3) {
    const before = comps.length;
    comps = collect(await Promise.all([
      sourceListings('Kijiji (Canada)', 900, lib.kijijiSearchUrl(query, 'canada'),
        h => lib.parseJsonLdListings(h, 'Kijiji', { locSuffix: '' })),
      sourceListings('Kijiji (Canada)', 900, lib.kijijiSearchUrl(brand, 'canada'),
        h => lib.parseJsonLdListings(h, 'Kijiji', { locSuffix: '' })),
      sourceListings('Used.ca (Canada)', 1500, lib.usedCaSearchUrl(query, 'canada'),
        h => lib.parseUsedCaListings(h)),
    ]));
    if (comps.length > before) scope = 'canada';
  }
  return { comps, scope, status };
}

// Small job queue: at most 2 local checks at once server-side.
const localQueue = { running: 0, waiting: [] };
function runLocalJob(fn) {
  return new Promise((resolve, reject) => {
    const job = async () => {
      localQueue.running++;
      try { resolve(await fn()); } catch (e) { reject(e); }
      localQueue.running--;
      const next = localQueue.waiting.shift();
      if (next) next();
    };
    if (localQueue.running < 2) job();
    else if (localQueue.waiting.length < 300) localQueue.waiting.push(job);
    else reject(new Error('local check queue full'));
  });
}
const localInFlight = new Map();
async function getLocalResale(title, refPrice) {
  const query = lib.resaleQuery(title, 5);
  const links = localLinks(query);
  const key = 'local:' + query.toLowerCase();
  const hit = cacheGet(key);
  if (hit) return hit;
  if (localInFlight.has(key)) return localInFlight.get(key);
  const promise = runLocalJob(async () => {
    const { comps, scope, status } = await fetchLocalComps(title, query, refPrice);
    const result = {
      query, links, scope, sources: status,
      note: 'Local asking prices (not confirmed sold), Alberta first, Canada if Alberta is thin.',
      ...lib.summarizeComps(comps, scope),
    };
    cacheSet(key, result, 60 * 60 * 1000);
    return result;
  }).catch(err => ({
    query, links, scope: 'alberta', count: 0, items: [], lowConfidence: true,
    error: `Local lookup failed (${err.message}). Use the source links instead.`,
  })).finally(() => localInFlight.delete(key));
  localInFlight.set(key, promise);
  return promise;
}

// ---------- Retail ceiling + Poshmark sold (hover-only extras) ----------
// Canadian Tire / Home Depot / Walmart.ca block scrapers (verified
// 2026-12-12: 403 / bot-check / timeout), Princess Auto search is
// JS-rendered. So: search link-outs for all four, plus a best-effort
// Princess Auto numeric parse. Warning only when a real retail price is
// found well under Amazon's new price. Poshmark Canada sold-filtered
// prices are a hover-only reality check, never in the local average.
async function getExtraResale(title, amazonNewPrice) {
  const query = lib.resaleQuery(title, 5);
  const key = 'extra:' + query.toLowerCase();
  const hit = cacheGet(key);
  if (hit) return hit;
  const retailLinks = lib.retailSearchUrls(query);
  const [pa, posh] = await Promise.all([
    sourceListings('Princess Auto', 1500, retailLinks[3].url,
      h => lib.parseRetailListings(h, 'Princess Auto')),
    sourceListings('Poshmark', 2000, lib.poshmarkSoldUrl(query),
      h => lib.parsePoshmarkSold(h)),
  ]);
  const retailComps = lib.filterComps(pa.listings, query, amazonNewPrice);
  const retailBest = retailComps.length
    ? retailComps.reduce((a, b) => (a.price < b.price ? a : b)) : null;
  const poshComps = lib.filterComps(posh.listings, query, amazonNewPrice);
  const result = {
    query,
    retail: {
      links: retailLinks,
      best: retailBest,
      warning: !!(retailBest && amazonNewPrice && retailBest.price < amazonNewPrice * 0.8),
      note: 'Canadian retail new-price check. Most retailers block automatic price reads, so use the search links to confirm.',
    },
    poshmark: {
      link: lib.poshmarkSoldUrl(query),
      ok: posh.ok,
      count: poshComps.length,
      avgSold: lib.average(poshComps.map(c => c.price)),
      items: poshComps.slice(0, 6),
      note: 'Poshmark Canada sold-filtered prices (shipped, not local). Reality check only.',
    },
  };
  cacheSet(key, result, 6 * 60 * 60 * 1000);
  return result;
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
        version: '1.1',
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
      const ref = parseFloat(url.searchParams.get('ref') || '');
      return sendJson(res, 200, await getLocalResale(title, isFinite(ref) ? ref : null));
    }
    if (p === '/api/resale/extra') {
      const title = url.searchParams.get('title') || '';
      if (!title) return sendJson(res, 400, { error: 'title required' });
      const ref = parseFloat(url.searchParams.get('ref') || '');
      return sendJson(res, 200, await getExtraResale(title, isFinite(ref) ? ref : null));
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
