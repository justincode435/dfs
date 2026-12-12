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
function kijijiSearchUrl(query) {
  const slug = query.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  // Red Deer buy & sell: category c10, location l1700136
  return `https://www.kijiji.ca/b-buy-sell/red-deer/${slug}/k0c10l1700136`;
}
function marketplaceSearchUrl(query) {
  return 'https://www.facebook.com/marketplace/search/?query=' + encodeURIComponent(query);
}

module.exports = {
  CATEGORIES_CA, CATEGORY_BY_ROOTCAT, imageUrl, normalizeProduct, normalizeEvent,
  average, median, isDoubleMoney, marginRatio, resaleQuery,
  summarizeEbaySold, parseKijijiListings, summarizeLocal,
  ebaySoldSearchUrl, kijijiSearchUrl, marketplaceSearchUrl,
};
