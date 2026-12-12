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
  assert.ok(lib.kijijiSearchUrl('Dewalt Drill!').includes('/b-buy-sell/red-deer/dewalt-drill/k0c10l1700136'));
  assert.ok(lib.marketplaceSearchUrl('dewalt drill').includes('facebook.com/marketplace/search'));
});

console.log(`\nAll ${passed} tests passed.`);
