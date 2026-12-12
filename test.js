'use strict';
// Unit tests for lib.js logic. Run: npm test
const assert = require('assert');
const lib = require('./lib');

let passed = 0;
function check(name, fn) { fn(); passed++; console.log('ok -', name); }
const near = (a, b) => Math.abs(a - b) < 0.001;

check('normalizeProduct converts cents and percent', () => {
  const d = lib.normalizeProduct({
    asin: 'B012345678', title: 'Test', image: [65, 66, 46, 106, 112, 103],
    usedprice: 10889, newprice: 44963, pricedifference: 34074,
    savingspercent: 7500, dealscore: 123, rootcat: '3006902011',
    lastchange: '2026-12-12T00:00:00Z',
  });
  assert.strictEqual(d.usedPrice, 108.89);
  assert.strictEqual(d.newPrice, 449.63);
  assert.strictEqual(d.discountPct, 75);
  assert.strictEqual(d.category, 'Tools & Home Improvement');
  assert.strictEqual(d.image, 'https://images-na.ssl-images-amazon.com/images/I/AB.jpg');
  assert.strictEqual(d.amazonUrl, 'https://www.amazon.ca/dp/B012345678');
});

check('normalizeEvent maps price_change with old price', () => {
  const e = lib.normalizeEvent({
    id: 42, event_type: 'price_change', asin: 'B012345678', title: 'T', image: null,
    usedprice: 1941, old_usedprice: 2500, newprice: 2099, pricedifference: 158,
    savingspercent: 700, rootcat: 6205511011, created_at: '2026-12-12T14:38:13Z',
  });
  assert.strictEqual(e.eventType, 'price_change');
  assert.strictEqual(e.usedPrice, 19.41);
  assert.strictEqual(e.oldUsedPrice, 25);
  assert.strictEqual(e.category, 'Office Products');
});

check('average / median', () => {
  assert.ok(near(lib.average([10, 20, 30]), 20));
  assert.strictEqual(lib.average([]), null);
  assert.strictEqual(lib.median([3, 1, 2]), 2);
  assert.strictEqual(lib.median([1, 2, 3, 4]), 2.5);
});

check('double-your-money bar', () => {
  assert.strictEqual(lib.isDoubleMoney(50, 100), true);
  assert.strictEqual(lib.isDoubleMoney(50, 99.99), false);
  assert.strictEqual(lib.isDoubleMoney(0, 100), false);
  assert.ok(near(lib.marginRatio(50, 125), 2.5));
});

check('resaleQuery shortens Amazon titles', () => {
  const q = lib.resaleQuery('DEWALT 20V MAX Cordless Drill/Driver Kit, Compact, 1/2-Inch (DCD771C2) [New Version]');
  assert.ok(q.startsWith('DEWALT 20V MAX'), q);
  assert.ok(!q.includes('('), q);
  assert.ok(q.split(' ').length <= 7, q);
});

check('summarizeEbaySold: last, avg3, avg5, flags excluded, FX applied', () => {
  const api = { items: [
    { title: 'A', sold_price: { value: 90, currency: 'USD' }, sold_at: '2026-12-10', flags: [], url: 'u1' },
    { title: 'B', sold_price: { value: 100, currency: 'USD' }, sold_at: '2026-12-11', flags: [], url: 'u2' },
    { title: 'junk lot', sold_price: { value: 999, currency: 'USD' }, sold_at: '2026-12-12', flags: ['lot'], url: 'u3' },
    { title: 'C', sold_price: { value: 80, currency: 'USD' }, sold_at: '2026-12-09', flags: [], url: 'u4' },
    { title: 'D', sold_price: { value: 70, currency: 'USD' }, sold_at: '2026-12-08', flags: [], url: 'u5' },
    { title: 'E', sold_price: { value: 60, currency: 'USD' }, sold_at: '2026-12-07', flags: [], url: 'u6' },
    { title: 'hidden offer', sold_price: { value: 500, currency: 'USD' }, sold_at: '2026-12-12', flags: [], best_offer_price_known: false, url: 'u7' },
  ] };
  const s = lib.summarizeEbaySold(api, 1.4);
  assert.strictEqual(s.count, 5);
  assert.strictEqual(s.lastSold, 100);            // most recent (Dec 11), junk excluded
  assert.ok(near(s.avg3, 90));                    // 100, 90, 80
  assert.ok(near(s.avg5, 80));                    // 100, 90, 80, 70, 60
  assert.ok(near(s.lastSoldCad, 140));
  assert.strictEqual(s.items[0].soldAt, '2026-12-11');
});

check('parseKijijiListings reads JSON-LD asking prices', () => {
  const html = `<html><script type="application/ld+json" data-next-head="">{"@type":"ItemList","itemListElement":[
    {"@type":"ListItem","item":{"@type":"Product","name":"Dewalt drill","url":"https://www.kijiji.ca/v-x/1","offers":{"price":"20.00","priceCurrency":"CAD"}}},
    {"@type":"ListItem","item":{"@type":"Product","name":"Drill kit","url":"https://www.kijiji.ca/v-x/2","offers":{"price":"120.00","priceCurrency":"CAD"}}},
    {"@type":"ListItem","item":{"@type":"Product","name":"No price","url":"https://www.kijiji.ca/v-x/3","offers":{}}}
  ]}</script></html>`;
  const listings = lib.parseKijijiListings(html);
  assert.strictEqual(listings.length, 3);
  const s = lib.summarizeLocal(listings);
  assert.strictEqual(s.count, 2);
  assert.strictEqual(s.medianAsking, 70);
  assert.strictEqual(s.lowAsking, 20);
});

check('link-outs', () => {
  assert.ok(lib.ebaySoldSearchUrl('dewalt drill').includes('LH_Sold=1'));
  assert.ok(lib.kijijiSearchUrl('Dewalt Drill!').includes('/b-buy-sell/alberta/dewalt-drill/k0c10l9003'));
  assert.ok(lib.kijijiSearchUrl('dewalt drill', 'canada').includes('/b-buy-sell/canada/dewalt-drill/k0c10l0'));
  assert.ok(lib.marketplaceSearchUrl('dewalt drill').includes('facebook.com/marketplace/search'));
});


check('isJunkPrice excludes placeholders and too-cheap', () => {
  for (const p of [1, 2, 111, 123, 1234, 12345, 1111, 999, 9999, 2222]) {
    assert.strictEqual(lib.isJunkPrice(p, 300), true, String(p));
  }
  assert.strictEqual(lib.isJunkPrice(5, 300), true);   // suspiciously cheap vs $300 item
  for (const p of [20, 50, 99.99, 150, 250]) {
    assert.strictEqual(lib.isJunkPrice(p, 300), false, String(p));
  }
});

check('filterComps: match, junk, dedupe, outlier trim, avg of 3+', () => {
  const listings = [
    { title: 'DeWalt drill driver', price: 50, source: 'Kijiji', location: 'Calgary, AB', url: 'u1' },
    { title: 'Dewalt cordless drill', price: 70, source: 'TownPost', location: 'Leduc, AB', url: 'u2' },
    { title: 'DEWALT DRILL', price: 60, source: 'Craigslist Calgary', location: 'Calgary, AB', url: 'u3' },
    { title: 'DeWalt drill driver', price: 50, source: 'Used.ca', location: null, url: 'u4' }, // duplicate
    { title: 'DeWalt drill', price: 1, source: 'Kijiji', url: 'u5' },        // junk $1
    { title: 'DeWalt drill', price: 1234, source: 'Kijiji', url: 'u6' },     // placeholder
    { title: 'Makita drill', price: 55, source: 'Kijiji', url: 'u7' },       // wrong brand
    { title: 'DeWalt drill press industrial', price: 900, source: 'Kijiji', url: 'u8' }, // outlier / above new price
    { title: 'Random stuff', price: 40, source: 'Kijiji', url: 'u9' },       // no match
  ];
  const comps = lib.filterComps(listings, 'dewalt drill', 150);
  assert.strictEqual(comps.length, 3);
  const s = lib.summarizeComps(comps, 'alberta');
  assert.strictEqual(s.count, 3);
  assert.ok(near(s.avgAsking, 60));
  assert.strictEqual(s.lowConfidence, false);
  assert.strictEqual(s.scope, 'alberta');
  const thin = lib.summarizeComps(comps.slice(0, 2), 'canada');
  assert.strictEqual(thin.lowConfidence, true);
});

check('parseTownPostListings reads cards', () => {
  const html = `<a class="block h-full" href="/marketplace/leduc/tools/dewalt-drill/123"><div>
    <span title="$25">$25</span><span data-testid="ad-title">DeWALT drill</span>
    <span data-testid="town-name" title="Leduc, AB">Leduc, AB</span></div></a>`;
  const out = lib.parseTownPostListings(html);
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0].price, 25);
  assert.strictEqual(out[0].source, 'TownPost');
  assert.strictEqual(out[0].location, 'Leduc, AB');
  assert.ok(out[0].url.startsWith('https://townpost.ca/marketplace/'));
});

check('parseJsonLdListings reads Craigslist + pairs view links', () => {
  const html = `<script type="application/ld+json" id="ld_searchpage_results">
    {"@type":"ItemList","itemListElement":[{"item":{"@type":"Product","name":"Dewalt drill",
    "offers":{"price":"40.00","priceCurrency":"CAD","availableAtOrFrom":{"address":
    {"addressLocality":"Calgary","addressRegion":"AB"}}}}}]}</script>
    <a href="https://www.craigslist.org/view/d/calgary-dewalt-drill/abc">x</a>`;
  const out = lib.parseJsonLdListings(html, 'Craigslist Calgary');
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0].price, 40);
  assert.strictEqual(out[0].location, 'Calgary, AB');
  assert.ok(out[0].url.includes('/view/d/'));
});

check('parsePoshmarkSold reads sold tiles; Used.ca challenge = empty', () => {
  const html = `<a href="/listing/Nike-Shoes-abc123" data-et-name="listing"><span class="tile-grid-redesign__title">
    Nike Shoes size 9</span><span class="tile-grid-redesign__price-current"> C$45 </span></a>`;
  const out = lib.parsePoshmarkSold(html);
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0].price, 45);
  assert.deepStrictEqual(lib.parseUsedCaListings('<title>Just a moment...</title>'), []);
});

check('v1.1 link-outs', () => {
  assert.ok(lib.townpostSearchUrl('dewalt drill').includes('townpost.ca/buysell?query=dewalt%20drill'));
  assert.ok(lib.usedCaSearchUrl('drill').includes('filter_province=alberta'));
  assert.ok(lib.craigslistSearchUrl('edmonton', 'drill').includes('edmonton.craigslist.org'));
  assert.ok(lib.poshmarkSoldUrl('nike').includes('availability=sold_out'));
  assert.strictEqual(lib.retailSearchUrls('drill').length, 4);
});

check('normalizeEvent keeps new/reactivated/priced types', () => {
  for (const type of ['new', 'reactivated', 'priced']) {
    const e = lib.normalizeEvent({
      id: 7, event_type: type, asin: 'B012345678', title: 'T', image: null,
      usedprice: 1000, newprice: 2000, pricedifference: 1000,
      savingspercent: 5000, rootcat: 6205511011, created_at: '2026-12-12T14:38:13Z',
    });
    assert.strictEqual(e.eventType, type);
  }
});

check('similar fallback: very similar, different brand, specs/size kept', () => {
  assert.strictEqual(lib.similarQuery('snow joe electric snowblower 21'), 'joe electric snowblower 21'); // two-word brand: matcher needs all-but-one type tokens
  assert.strictEqual(lib.similarQuery('foobarbrand cordless drill driver'), 'cordless drill driver');
  assert.strictEqual(lib.similarQuery('dewalt dcd771 cordless drill 20v'), 'cordless drill 20v');
  const listings = [
    { title: 'Toro electric snowblower 21 inch', price: 180, source: 'Kijiji', url: 'u1' },
    { title: 'Greenworks electric snow blower 20 inch', price: 160, source: 'TownPost', url: 'u2' },
    { title: 'Snow Joe electric snowblower 21 inch', price: 150, source: 'Kijiji', url: 'u3' }, // same brand: out
    { title: 'Honda gas snowblower 21 inch', price: 400, source: 'Kijiji', url: 'u4' },        // not electric: out
    { title: 'Electric snow shovel 12 inch', price: 60, source: 'Kijiji', url: 'u5' },          // different product/size: out
    { title: 'Electric leaf blower', price: 50, source: 'Kijiji', url: 'u6' },                  // loosely related: out
    { title: 'Yardworks electric snowblower 13 inch', price: 90, source: 'Kijiji', url: 'u7' }, // size too far: out
  ];
  const comps = lib.filterSimilarComps(listings, 'joe electric snowblower 21', 300, 'snow');
  assert.deepStrictEqual(comps.map(c => c.url).sort(), ['u1', 'u2']);
  // nothing genuinely close -> no comps rather than stretching
  assert.deepStrictEqual(lib.filterSimilarComps(listings.slice(3), 'joe electric snowblower 21', 300, 'snow'), []);
});


check('catalog merge/dedupe/update/prune', () => {
  const cat = new Map();
  const d = (asin, title, price, extra = {}) => ({ asin, title, usedPrice: price,
    newPrice: price * 2, savings: price, discountPct: 50, dealScore: 10,
    category: 'Home & Kitchen', lastChange: '2026-12-12T00:00:00Z', ...extra });
  let r = lib.catalogMerge(cat, [d('A1', 'Shower Head A', 20), d('A2', 'Shower Head B', 30)], 1000);
  assert.deepStrictEqual([r.added, r.updated, r.size], [2, 0, 2]);
  r = lib.catalogMerge(cat, [d('A1', 'Shower Head A', 15)], 2000); // price update, no dupe
  assert.deepStrictEqual([r.added, r.updated, r.size], [0, 1, 2]);
  assert.strictEqual(cat.get('A1').usedPrice, 15);
  assert.strictEqual(cat.get('A1').catalogFirstSeenAt, 1000);
  // live event fields are stripped when merged
  lib.catalogMerge(cat, [d('A3', 'Live Thing', 10, { eventType: 'new', eventId: 9 })], 2000);
  assert.strictEqual(cat.get('A3').eventType, undefined);
  // prune by age, then by size cap (oldest first)
  assert.strictEqual(lib.catalogPrune(cat, 2000 + 8 * 24 * 3600 * 1000), 3);
  lib.catalogMerge(cat, [d('B1', 'x item', 5), d('B2', 'y item', 6), d('B3', 'z item', 7)], 5000);
  lib.catalogMerge(cat, [d('B2', 'y item', 6)], 6000);
  lib.catalogPrune(cat, 6000, 7 * 24 * 3600 * 1000, 2);
  assert.strictEqual(cat.size, 2);
  assert.ok(cat.has('B2'));
});

check('catalog search: terms, exclude, categories, numeric, sort, stale', () => {
  const cat = new Map();
  const d = (asin, title, price, category, pct) => ({ asin, title, usedPrice: price,
    newPrice: 100, savings: 100 - price, discountPct: pct, dealScore: price,
    category, lastChange: '2026-12-12T00:00:00Z' });
  lib.catalogMerge(cat, [
    d('S1', 'Delta Shower Head', 20, 'Home & Kitchen', 80),
    d('S2', 'Moen Shower Head Filter', 40, 'Home & Kitchen', 60),
    d('S3', 'Delta Faucet', 10, 'Tools & Home Improvement', 90),
    d('S4', 'Shower Head Toy', 5, 'Toys & Games', 95),
  ], 10000);
  const all = lib.catalogSearch(cat, { search: 'shower head', sort: '1' }, 10000);
  assert.deepStrictEqual(all.map(x => x.asin), ['S4', 'S1', 'S2']); // discount desc
  assert.ok(all.every(x => x.fromCatalog));
  assert.deepStrictEqual(
    lib.catalogSearch(cat, { search: 'shower head -filter', sort: '3' }, 10000).map(x => x.asin),
    ['S4', 'S1']);
  // multiple categories: only those two categories show
  assert.deepStrictEqual(
    lib.catalogSearch(cat, { search: 'shower head', categories: ['Home & Kitchen', 'Toys & Games'], sort: '3' }, 10000).map(x => x.asin),
    ['S4', 'S1', 'S2']);
  assert.deepStrictEqual(
    lib.catalogSearch(cat, { search: 'shower head', categories: ['Home & Kitchen'], sort: '3' }, 10000).map(x => x.asin),
    ['S1', 'S2']);
  assert.deepStrictEqual(
    lib.catalogSearch(cat, { search: 'shower head', minSavings: 70, maxUsed: 25, sort: '3' }, 10000).map(x => x.asin),
    ['S4', 'S1']);
  // stale entries are not served as current
  assert.strictEqual(lib.catalogSearch(cat, { search: 'shower' }, 10000 + 8 * 24 * 3600 * 1000).length, 0);
});

check('mergeDealLists: fresh wins, catalog fills beyond the page', () => {
  const fresh = [{ asin: 'F1', title: 'Shower Head Fresh', usedPrice: 50, discountPct: 50, dealScore: 5, savings: 50, lastChange: '2026-12-12T01:00:00Z' }];
  const catMatches = [
    { asin: 'F1', title: 'Shower Head Stale Copy', usedPrice: 99, discountPct: 10, dealScore: 5, savings: 10, fromCatalog: true, lastChange: '2026-12-11T01:00:00Z' },
    { asin: 'C1', title: 'Shower Head Catalog Only', usedPrice: 20, discountPct: 80, dealScore: 5, savings: 80, fromCatalog: true, lastChange: '2026-12-12T02:00:00Z' },
  ];
  const merged = lib.mergeDealLists(fresh, catMatches, '4', 300);
  assert.deepStrictEqual(merged.map(x => x.asin), ['C1', 'F1']); // recent sort
  assert.strictEqual(merged.find(x => x.asin === 'F1').usedPrice, 50); // fresh wins
});

console.log(`\nAll ${passed} tests passed.`);
