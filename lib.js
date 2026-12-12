'use strict';
// Pure logic for the deal sniper: normalization, resale math, parsing.
// No I/O here so everything can be unit-tested.

const CATEGORIES_CA = {
  'Automotive': 6948389011,
  'Baby': 3561346011,
  'Beauty': 6205124011,
  'Clothing & Accessories': 21204935011,
  'Electronics': 667823011,
  'Health & Personal Care': 6205177011,
  'Home & Kitchen': 2206275011,
  'Industrial & Scientific': 11076213011,
  'Jewelry': 6205496011,
  'Luggage & Bags': 6205505011,
  'Musical Instruments': 6916844011,
  'Office Products': 6205511011,
  'Patio, Lawn & Garden': 6205499011,
  'Pet Supplies': 6205514011,
  'Shoes & Handbags': 8604916011,
  'Sports & Outdoors': 2242989011,
  'Tools & Home Improvement': 3006902011,
  'Toys & Games': 6205517011,
  'Video Games': 3198031,
  'Watches': 2235620011,
  'Vinyl': 916514,
  'Other': 1,
};
const CATEGORY_BY_ROOTCAT = {};
for (const [name, id] of Object.entries(CATEGORIES_CA)) CATEGORY_BY_ROOTCAT[String(id)] = name;

function imageUrl(image) {
  if (!image) return null;
  if (typeof image === 'string') {
    return image.startsWith('http') ? image
      : `https://images-na.ssl-images-amazon.com/images/I/${image}`;
  }
  if (Array.isArray(image) && image.length) {
    const name = String.fromCharCode.apply(null, image);
    return `https://images-na.ssl-images-amazon.com/images/I/${name}`;
  }
  return null;
}

const cents = v => (typeof v === 'number' && isFinite(v) ? Math.round(v) / 100 : null);

// DealForager product row -> our deal shape. Prices are integer cents,
// savingspercent is percent*100 (7500 = 75% off).
function normalizeProduct(p) {
  if (!p || !p.asin) return null;
  return {
    asin: p.asin,
    title: p.title || '(no title)',
    image: imageUrl(p.image),
    usedPrice: cents(p.usedprice),
    newPrice: cents(p.newprice),
    savings: cents(p.pricedifference),
    discountPct: typeof p.savingspercent === 'number' ? Math.floor(p.savingspercent / 100) : null,
    dealScore: p.dealscore ?? null,
    rootcat: p.rootcat != null ? String(p.rootcat) : null,
    category: CATEGORY_BY_ROOTCAT[String(p.rootcat)] || 'Other',
    lastChange: p.lastchange || null,
    updatedAt: p.updated_at || null,
    amazonUrl: `https://www.amazon.ca/dp/${p.asin}`,
    // raw cursor fields for DealForager pagination
    _cursor: {
      a: p.asin,
      p: p.pricedifference != null ? String(p.pricedifference) : '',
      s: p.savingspercent != null ? String(p.savingspercent) : '',
      d: p.dealscore != null ? String(p.dealscore) : '',
      u: p.usedprice != null ? String(p.usedprice) : '',
      l: p.lastchange || '',
    },
  };
}

function normalizeEvent(e) {
  if (!e || !e.asin) return null;
  const deal = normalizeProduct({
    asin: e.asin, title: e.title, image: e.image, usedprice: e.usedprice,
    newprice: e.newprice, pricedifference: e.pricedifference,
    savingspercent: e.savingspercent, dealscore: e.dealscore,
    rootcat: e.rootcat, lastchange: e.created_at, updated_at: e.created_at,
  });
  deal.eventId = e.id;
  deal.eventType = e.event_type || e.event || 'new'; // new | reactivated | price_change
  deal.oldUsedPrice = cents(e.old_usedprice);
  deal.eventAt = e.created_at || null;
  delete deal._cursor;
  return deal;
}

function average(nums) {
  const xs = nums.filter(n => typeof n === 'number' && isFinite(n));
  if (!xs.length) return null;
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

function median(nums) {
  const xs = nums.filter(n => typeof n === 'number' && isFinite(n)).slice().sort((a, b) => a - b);
  if (!xs.length) return null;
  const mid = Math.floor(xs.length / 2);
  return xs.length % 2 ? xs[mid] : (xs[mid - 1] + xs[mid]) / 2;
}

// Justin's bar: resale at least double the buy price.
function isDoubleMoney(buyPrice, resalePrice) {
  return typeof buyPrice === 'number' && buyPrice > 0 &&
    typeof resalePrice === 'number' && resalePrice >= buyPrice * 2;
}
function marginRatio(buyPrice, resalePrice) {
  if (!(buyPrice > 0) || typeof resalePrice !== 'number') return null;
  return resalePrice / buyPrice;
}

// Shorten a long Amazon title into a resale search query: keep the front
// (brand + model usually live there), drop bracketed junk and filler.
const FILLER = new Set(['with', 'for', 'and', 'the', 'inch', 'inches', 'pack', 'set',
  'new', 'version', 'compatible', 'replacement', 'upgraded', 'premium', 'professional']);
function resaleQuery(title, maxWords = 7) {
  if (!title) return '';
  let t = String(title)
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/["“”]/g, ' ')
    .replace(/[,|/\\:;]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const words = t.split(' ');
  const kept = [];
  for (const w of words) {
    if (kept.length >= maxWords) break;
    const lw = w.toLowerCase().replace(/[^a-z0-9.-]/g, '');
    if (!lw) continue;
    // Always keep the first two words (brand/model); skip filler after that.
    if (kept.length >= 2 && FILLER.has(lw)) continue;
    kept.push(w.replace(/[^A-Za-z0-9.\-]/g, ''));
  }
  return kept.filter(Boolean).join(' ');
}

// SoldComps.io response -> headline last sold + avg3 + avg5 + item list.
// Plain sold prices only: fees/shipping are ignored on purpose.
function summarizeEbaySold(apiJson, fxRate) {
  const items = (apiJson && Array.isArray(apiJson.items) ? apiJson.items : [])
    .filter(it => it && it.sold_price && typeof it.sold_price.value === 'number')
    .filter(it => !Array.isArray(it.flags) || it.flags.length === 0)
    .filter(it => it.best_offer_price_known !== false)
    .map(it => ({
      title: it.title || '',
      price: it.sold_price.value,
      currency: it.sold_price.currency || 'USD',
      soldAt: it.sold_at || null,
      condition: it.condition || null,
      url: it.url || null,
    }))
    .sort((a, b) => String(b.soldAt || '').localeCompare(String(a.soldAt || '')));
  const prices = items.map(i => i.price);
  const conv = v => (v == null ? null : (fxRate ? v * fxRate : null));
  const last = prices.length ? prices[0] : null;
  const avg3 = average(prices.slice(0, 3));
  const avg5 = average(prices.slice(0, 5));
  return {
    count: items.length,
    currency: items.length ? items[0].currency : 'USD',
    lastSold: last,
    avg3, avg5,
    lastSoldCad: conv(last),
    avg3Cad: conv(avg3),
    avg5Cad: conv(avg5),
    fxRate: fxRate || null,
    items: items.slice(0, 10).map(i => ({
      ...i, priceCad: conv(i.price),
    })),
  };
}

// Kijiji search page HTML -> asking-price listings from its JSON-LD block.
// These are ASKING prices, not confirmed sold prices.
function parseKijijiListings(html) {
  if (!html) return [];
  const blocks = html.match(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g) || [];
  const out = [];
  for (const block of blocks) {
    const inner = block.replace(/<script[^>]*>/, '').replace(/<\/script>/, '');
    let json;
    try { json = JSON.parse(inner); } catch { continue; }
    const elements = json && Array.isArray(json.itemListElement) ? json.itemListElement : [];
    for (const el of elements) {
      const item = el && el.item ? el.item : el;
      if (!item || !item.name) continue;
      const price = item.offers && item.offers.price != null
        ? parseFloat(item.offers.price) : null;
      out.push({
        title: String(item.name).trim(),
        price: isFinite(price) ? price : null,
        currency: (item.offers && item.offers.priceCurrency) || 'CAD',
        url: item.url || null,
        image: typeof item.image === 'string' ? item.image : null,
      });
    }
  }
  return out;
}

function summarizeLocal(listings) {
  const priced = listings.filter(l => typeof l.price === 'number' && l.price > 0);
  const prices = priced.map(l => l.price);
  return {
    count: priced.length,
    medianAsking: median(prices),
    avgAsking: average(prices),
    lowAsking: prices.length ? Math.min(...prices) : null,
    highAsking: prices.length ? Math.max(...prices) : null,
    items: priced.slice(0, 10),
  };
}

function ebaySoldSearchUrl(query) {
  return 'https://www.ebay.ca/sch/i.html?_nkw=' + encodeURIComponent(query) +
    '&LH_Sold=1&LH_Complete=1&_sop=13';
}
function kijijiSearchUrl(query, scope = 'alberta') {
  const slug = query.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  // Buy & sell category c10. Alberta location l9003; Canada-wide l0.
  return scope === 'canada'
    ? `https://www.kijiji.ca/b-buy-sell/canada/${slug}/k0c10l0`
    : `https://www.kijiji.ca/b-buy-sell/alberta/${slug}/k0c10l9003`;
}
function marketplaceSearchUrl(query) {
  return 'https://www.facebook.com/marketplace/search/?query=' + encodeURIComponent(query);
}

// ---------- v1.1: local comp matching ----------

// Placeholder / "make me an offer" asking prices Justin wants excluded:
// $1, repeated digits (111, 1111, 9999), ascending runs (123, 1234, 12345),
// and prices suspiciously cheap next to the item's reference price.
function isJunkPrice(price, refPrice) {
  if (typeof price !== 'number' || !isFinite(price) || price <= 2) return true;
  const whole = Math.round(price);
  if (Math.abs(price - whole) < 0.005 && whole >= 100) {
    const s = String(whole);
    if (/^(\d)\1+$/.test(s)) return true;               // 111, 9999, 2222…
    if ('0123456789'.includes(s) && s.length >= 3) return true; // 123, 1234, 12345
    if (/^1234(5|0)?$/.test(s)) return true;
  }
  if (typeof refPrice === 'number' && refPrice > 40 && price < refPrice * 0.04) return true;
  return false;
}

const STOP = new Set(['with', 'for', 'and', 'the', 'inch', 'inches', 'pack', 'set',
  'new', 'version', 'compatible', 'replacement', 'upgraded', 'premium', 'professional',
  'kit', 'combo', 'plus', 'pro', 'max', 'ultra', 'series', 'edition', 'model']);
function tokens(str) {
  return String(str || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ')
    .filter(t => t.length >= 2 && !STOP.has(t));
}
// A listing counts as a comp when it shares the brand (first query token)
// plus at least one more meaningful token, or shares a model-like token
// (letters+digits, e.g. dcd771) plus one more token.
function matchScore(queryTokens, listingTitle) {
  const lt = new Set(tokens(listingTitle));
  let score = 0;
  for (const t of queryTokens) if (lt.has(t)) score++;
  const brandHit = queryTokens.length && lt.has(queryTokens[0]);
  const modelHit = queryTokens.some(t => /[a-z]/.test(t) && /\d/.test(t) && lt.has(t));
  const ok = score >= 2 && (brandHit || modelHit);
  return { score, ok };
}

function dedupeListings(listings) {
  const seen = new Set();
  const out = [];
  for (const l of listings) {
    const key = tokens(l.title).join(' ') + '|' + Math.round(l.price || 0);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(l);
  }
  return out;
}

// Raw listings from all sources -> clean comps: junk prices out, weak
// matches out, duplicates out, wild outliers trimmed against the median.
function filterComps(listings, query, refPrice) {
  const qt = tokens(query);
  let comps = (listings || [])
    .filter(l => l && typeof l.price === 'number' && !isJunkPrice(l.price, refPrice))
    // Used asking well above the new price is a different item / fantasy.
    .filter(l => !(typeof refPrice === 'number' && refPrice > 0 && l.price > refPrice * 1.25))
    .map(l => ({ ...l, _score: matchScore(qt, l.title) }))
    .filter(l => l._score.ok)
    .sort((a, b) => b._score.score - a._score.score);
  comps = dedupeListings(comps);
  if (comps.length >= 4) {
    const med = median(comps.map(c => c.price));
    if (med) comps = comps.filter(c => c.price >= med * 0.25 && c.price <= med * 3);
  }
  return comps.slice(0, 12).map(({ _score, ...rest }) => rest);
}

function summarizeComps(comps, scope) {
  const prices = comps.map(c => c.price);
  return {
    scope, // 'alberta' | 'canada'
    count: comps.length,
    avgAsking: average(prices),
    medianAsking: median(prices),
    lowAsking: prices.length ? Math.min(...prices) : null,
    highAsking: prices.length ? Math.max(...prices) : null,
    lowConfidence: comps.length < 3,
    items: comps.slice(0, 10),
  };
}

// ---------- v1.1: source parsers (all asking prices unless noted) ----------

function decodeHtml(s) {
  return String(s || '')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ').trim();
}
function cityFromKijijiUrl(url, suffix = ', AB') {
  const m = String(url || '').match(/kijiji\.ca\/v-[^/]+\/([^/]+)\//);
  return m ? m[1].replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase()) + suffix : null;
}
// Generic JSON-LD ItemList parser (Kijiji + Craigslist share this shape).
function parseJsonLdListings(html, source, opts = {}) {
  if (!html) return [];
  const blocks = html.match(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g) || [];
  const out = [];
  for (const block of blocks) {
    const inner = block.replace(/<script[^>]*>/, '').replace(/<\/script>/, '');
    let json;
    try { json = JSON.parse(inner); } catch { continue; }
    const elements = json && Array.isArray(json.itemListElement) ? json.itemListElement : [];
    for (const el of elements) {
      const item = el && el.item ? el.item : el;
      if (!item || !item.name) continue;
      const offers = Array.isArray(item.offers) ? item.offers[0] : item.offers;
      const price = offers && offers.price != null ? parseFloat(offers.price) : null;
      const addr = offers && offers.availableAtOrFrom && offers.availableAtOrFrom.address;
      out.push({
        title: decodeHtml(item.name),
        price: isFinite(price) ? price : null,
        url: item.url || null,
        source,
        location: (addr && addr.addressLocality)
          ? `${addr.addressLocality}, ${addr.addressRegion || 'AB'}`
          : (source === 'Kijiji' ? cityFromKijijiUrl(item.url, opts.locSuffix ?? ', AB') : null),
      });
    }
  }
  // Craigslist JSON-LD omits listing URLs; pair with /view/d/ anchors in order.
  if (source && source.startsWith('Craigslist')) {
    const links = [...String(html).matchAll(/href="(https:\/\/www\.craigslist\.org\/view\/d\/[^"]+)"/g)]
      .map(m => m[1]);
    out.forEach((l, i) => { if (!l.url && links[i]) l.url = links[i]; });
  }
  return out;
}

// TownPost buy & sell cards (Alberta): /marketplace/<town>/<cat>/<slug>/<id>
function parseTownPostListings(html) {
  if (!html) return [];
  const out = [];
  const cardRe = /href="(\/marketplace\/[^"]+)"[\s\S]{0,1200}?data-testid="ad-title">([^<]+)<[\s\S]{0,600}?data-testid="town-name"[^>]*>([^<]+)</g;
  let m;
  while ((m = cardRe.exec(html)) !== null) {
    const chunk = m[0];
    const priceM = chunk.match(/title="\$([\d,]+(?:\.\d{1,2})?)"/) || chunk.match(/>\$([\d,]+(?:\.\d{1,2})?)</);
    out.push({
      title: decodeHtml(m[2]),
      price: priceM ? parseFloat(priceM[1].replace(/,/g, '')) : null,
      url: 'https://townpost.ca' + m[1],
      source: 'TownPost',
      location: decodeHtml(m[3]) || null,
    });
  }
  return dedupeListings(out.filter(l => l.title));
}

// Used.ca: best-effort. The site sits behind Cloudflare from many IPs, so
// this often gets a challenge page and simply contributes nothing.
function parseUsedCaListings(html) {
  const ld = parseJsonLdListings(html, 'Used.ca');
  if (ld.length) return ld;
  if (!html || /just a moment/i.test(html.slice(0, 2000))) return [];
  const out = [];
  const re = /href="(https?:\/\/(?:www\.)?used\.ca\/[^"]*\/\d+[^"]*)"[^>]*>([^<]{4,120})<[\s\S]{0,800}?\$([\d,]+(?:\.\d{2})?)/g;
  let m;
  while ((m = re.exec(html)) !== null && out.length < 30) {
    out.push({
      title: decodeHtml(m[2]), price: parseFloat(m[3].replace(/,/g, '')),
      url: m[1], source: 'Used.ca', location: null,
    });
  }
  return out;
}

// Poshmark Canada sold-filtered search tiles (hover-only reality check).
function parsePoshmarkSold(html) {
  if (!html) return [];
  const out = [];
  const re = /href="(\/listing\/[^"]+)"[\s\S]{0,4000}?tile-grid-redesign__title">\s*([^<]+?)\s*<\/span>[\s\S]{0,1200}?tile-grid-redesign__price-current">\s*C\$([\d,]+)/g;
  let m;
  while ((m = re.exec(html)) !== null && out.length < 24) {
    out.push({
      title: decodeHtml(m[2]),
      price: parseFloat(m[3].replace(/,/g, '')),
      url: 'https://poshmark.ca' + m[1].split('"')[0],
      source: 'Poshmark sold',
      location: 'Canada (shipped)',
    });
  }
  return dedupeListings(out);
}

// Retail new-price attempt from JSON-LD product data (Princess Auto today;
// Canadian Tire / Home Depot / Walmart.ca block scrapers — link-outs only).
function parseRetailListings(html, source) {
  return parseJsonLdListings(html, source)
    .filter(l => typeof l.price === 'number' && l.price > 0);
}

function townpostSearchUrl(query) {
  return 'https://townpost.ca/buysell?query=' + encodeURIComponent(query);
}
function usedCaSearchUrl(query, scope = 'alberta') {
  const base = 'https://www.used.ca/bc/all-categories/search?search_type=advanced';
  return scope === 'canada'
    ? `${base}&keywords=${encodeURIComponent(query)}`
    : `${base}&filter_province=alberta&keywords=${encodeURIComponent(query)}`;
}
function craigslistSearchUrl(city, query) {
  return `https://${city}.craigslist.org/search/sss?query=${encodeURIComponent(query)}`;
}
function poshmarkSoldUrl(query) {
  return 'https://poshmark.ca/search?query=' + encodeURIComponent(query) + '&availability=sold_out';
}
function retailSearchUrls(query) {
  const q = encodeURIComponent(query);
  return [
    { name: 'Canadian Tire', url: `https://www.canadiantire.ca/en/search-results.html?q=${q}` },
    { name: 'Home Depot', url: `https://www.homedepot.ca/search?q=${q}` },
    { name: 'Walmart.ca', url: `https://www.walmart.ca/search?q=${q}` },
    { name: 'Princess Auto', url: `https://www.princessauto.com/en/search?Ntt=${q}` },
  ];
}

module.exports = {
  CATEGORIES_CA, CATEGORY_BY_ROOTCAT, imageUrl, normalizeProduct, normalizeEvent,
  average, median, isDoubleMoney, marginRatio, resaleQuery,
  summarizeEbaySold, parseKijijiListings, summarizeLocal,
  ebaySoldSearchUrl, kijijiSearchUrl, marketplaceSearchUrl,
  isJunkPrice, tokens, matchScore, dedupeListings, filterComps, summarizeComps,
  decodeHtml, parseJsonLdListings, parseTownPostListings, parseUsedCaListings,
  parsePoshmarkSold, parseRetailListings,
  townpostSearchUrl, usedCaSearchUrl, craigslistSearchUrl, poshmarkSoldUrl,
  retailSearchUrls,
};
