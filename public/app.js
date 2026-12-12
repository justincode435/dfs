'use strict';
const $ = id => document.getElementById(id);
const money = v => v == null ? '—' : '$' + Number(v).toLocaleString('en-CA', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };

const state = {
  deals: [],          // all loaded deals (grid)
  liveDeals: [],
  resale: new Map(),  // asin -> {ebay, local, localStatus, extra}
  lastEventId: 0,
  liveSeen: new Set(),
  alertCount: 0,
  firstLivePoll: true,
  config: {},
  catalog: null,
  displayLimit: 100,
};
function resaleOf(asin) {
  if (!state.resale.has(asin)) state.resale.set(asin, {});
  return state.resale.get(asin);
}
function localAvg(deal) {
  const r = state.resale.get(deal.asin);
  return r && r.local && r.local.avgAsking != null ? r.local.avgAsking : null;
}
function localProfit(deal) {
  const avg = localAvg(deal);
  return avg != null && deal.usedPrice != null ? avg - deal.usedPrice : null;
}

function filters() {
  return {
    search: $('search').value.trim(),
    categories: [...document.querySelectorAll('.categoryCheck:checked')].map(el => el.value),
    sort: $('sort').value,
    minSavings: $('minSavings').value,
    minDifference: $('minDifference').value,
    minUsed: $('minUsed').value,
    maxUsed: $('maxUsed').value,
    minProfit: $('minProfit').value,
    maxProfit: $('maxProfit').value,
    watchlist: $('watchlist').value,
    blocklist: $('blocklist').value,
    onlyWatch: $('onlyWatch').checked,
    alertMinProfit: $('alertMinProfit').value,
    eventTypes: [...document.querySelectorAll('.eventType:checked')].map(el => el.value),
  };
}
function keywords(str) {
  return str.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
}
function matchesClientFilters(deal, f) {
  const title = deal.title.toLowerCase();
  // Event-type filter: live hits carry an eventType; main-list deals don't
  // (DealForager's product feed has none), so they always pass this check.
  if (deal.eventType && f.eventTypes && !f.eventTypes.includes(deal.eventType)) return false;
  // Search text also gates live hits client-side (main list is server-searched).
  if (deal.eventType && f.search) {
    for (const term of f.search.toLowerCase().split(/\s+/).filter(Boolean)) {
      if (term.startsWith('-')) { if (title.includes(term.slice(1))) return false; }
      else if (!title.includes(term)) return false;
    }
  }
  if (f.categories && f.categories.length && !f.categories.includes(deal.category)) return false;
  if (keywords(f.blocklist).some(k => title.includes(k))) return false;
  const watch = keywords(f.watchlist);
  if (f.onlyWatch && watch.length && !watch.some(k => title.includes(k))) return false;
  if (f.minSavings && (deal.discountPct ?? 0) < Number(f.minSavings)) return false;
  if (f.minDifference && (deal.savings ?? 0) < Number(f.minDifference)) return false;
  if (f.minUsed && (deal.usedPrice ?? 0) < Number(f.minUsed)) return false;
  if (f.maxUsed && (deal.usedPrice ?? Infinity) > Number(f.maxUsed)) return false;
  // Local profit range: unchecked deals stay visible while checking so the
  // feed doesn't empty; once checked, out-of-range (or no comps) hides.
  if (f.minProfit !== '' || f.maxProfit !== '') {
    const r = state.resale.get(deal.asin);
    if (r && r.localStatus === 'done') {
      const profit = localProfit(deal);
      if (profit == null) return false;
      if (f.minProfit !== '' && profit < Number(f.minProfit)) return false;
      if (f.maxProfit !== '' && profit > Number(f.maxProfit)) return false;
    }
  }
  return true;
}
function isWatchHit(deal, f) {
  const watch = keywords(f.watchlist);
  return watch.length > 0 && watch.some(k => deal.title.toLowerCase().includes(k));
}

async function api(path) {
  const r = await fetch(path);
  if (r.status === 401) { location.reload(); throw new Error('login required'); }
  const json = await r.json();
  if (!r.ok) throw new Error(json.error || ('HTTP ' + r.status));
  return json;
}

function serverParams(f, cursor) {
  const p = new URLSearchParams();
  if (f.search) p.set('search', f.search);
  if (f.categories && f.categories.length) p.set('categories', f.categories.join(','));
  // DealForager sorts: 0 rating, 1 discount%, 2 $diff, 3 price low, 4 recent.
  // price-desc, profit and margin are done client-side on top of rating order.
  p.set('sort', ['0', '1', '2', '3', '4'].includes(f.sort) ? f.sort : '0');
  if (f.minSavings) p.set('minSavings', f.minSavings);
  if (f.minDifference) p.set('minDifference', f.minDifference);
  if (f.minUsed) p.set('minUsed', f.minUsed);
  if (f.maxUsed) p.set('maxUsed', f.maxUsed);
  if (cursor) for (const [k, v] of Object.entries(cursor)) if (v) p.set(k, v);
  return p;
}

let loadSeq = 0;
async function loadDeals(append = false) {
  const seq = ++loadSeq;
  const f = filters();
  $('statusText').textContent = 'loading deals…';
  try {
    const cursor = append && state.deals.length ? state.deals[state.deals.length - 1]._cursor : null;
    const data = await api('/api/deals?' + serverParams(f, cursor));
    if (seq !== loadSeq) return; // a newer filter reload superseded this one
    const fresh = data.deals.filter(d => !state.deals.some(x => x.asin === d.asin));
    state.deals = append ? state.deals.concat(fresh) : data.deals;
    if (!append) state.displayLimit = 100;
    if (data.catalog) state.catalog = data.catalog;
    $('loadMore').classList.toggle('hidden', data.deals.length < 20);
    $('statusText').textContent = 'updated ' + new Date(data.fetchedAt).toLocaleTimeString();
    render();
    renderLiveHits();
    pruneLocalQueue();
    queueLocalChecks(renderedDeals()); // only rendered, filter-passing deals get checked
  } catch (err) {
    $('statusText').textContent = 'deal feed error: ' + err.message;
  }
}

function visibleDeals() {
  const f = filters();
  let list = state.deals.filter(d => matchesClientFilters(d, f));
  if (f.sort === 'price-desc') list = list.slice().sort((a, b) => (b.usedPrice ?? 0) - (a.usedPrice ?? 0));
  if (f.sort === 'profit') {
    list = list.slice().sort((a, b) => (localProfit(b) ?? -Infinity) - (localProfit(a) ?? -Infinity));
  }
  if (f.sort === 'margin') {
    const ratio = d => {
      const r = state.resale.get(d.asin);
      if (!r || !d.usedPrice) return -1;
      const vals = [r.ebay && r.ebay.lastSoldCad, localAvg(d)].filter(v => v != null);
      return vals.length ? Math.max(...vals) / d.usedPrice : -1;
    };
    list = list.slice().sort((a, b) => ratio(b) - ratio(a));
  }
  return list;
}

function x2Badge(buy, resale) {
  if (buy == null || resale == null || !(buy > 0)) return '';
  const ratio = resale / buy;
  return ratio >= 2
    ? `<span class="x2" title="Resale is ${ratio.toFixed(2)}x the buy price">2x ✓ ${ratio.toFixed(1)}x</span>`
    : `<span class="notx2" title="Resale is ${ratio.toFixed(2)}x the buy price — under your double-your-money bar">${ratio.toFixed(1)}x</span>`;
}

function ebayBox(deal, ebay) {
  if (!ebay) return `<div class="resaleBox"><div class="label"><span>eBay last sold</span></div><button class="checkBtn" data-check="${esc(deal.asin)}">Check eBay sold</button><div class="small">Manual on purpose, to save your free monthly checks.</div></div>`;
  if (!ebay.configured) {
    return `<div class="resaleBox"><div class="label"><span>eBay last sold</span></div>
      <div class="small">No sold-data key set yet.</div>
      <a href="${esc(ebay.link)}" target="_blank" rel="noopener">Check eBay sold ↗</a></div>`;
  }
  if (ebay.error) {
    return `<div class="resaleBox"><div class="label"><span>eBay last sold</span></div>
      <div class="small">${esc(ebay.error)}</div>
      <a href="${esc(ebay.link)}" target="_blank" rel="noopener">Check eBay sold ↗</a></div>`;
  }
  if (!ebay.count) {
    return `<div class="resaleBox"><div class="label"><span>eBay last sold</span></div>
      <div class="small">No recent sold matches for “${esc(ebay.query)}”.</div>
      <a href="${esc(ebay.link)}" target="_blank" rel="noopener">Search eBay sold ↗</a></div>`;
  }
  const headlineCad = ebay.lastSoldCad;
  const rows = ebay.items.map(i =>
    `<tr><td>${esc(i.soldAt || '')}</td><td>${money(i.priceCad ?? i.price)}${i.priceCad == null ? ' ' + esc(i.currency) : ''}</td></tr>`).join('');
  const tip = `<span class="tip" tabindex="0">${money(headlineCad ?? ebay.lastSold)}${headlineCad == null ? ' ' + esc(ebay.currency) : ''}
    <span class="tipBody">
      <strong>eBay sold</strong> for “${esc(ebay.query)}”<br>
      Last sold: <strong>${money(headlineCad ?? ebay.lastSold)}</strong><br>
      Avg of last 3: <strong>${money(ebay.avg3Cad ?? ebay.avg3)}</strong><br>
      Avg of last 5: <strong>${money(ebay.avg5Cad ?? ebay.avg5)}</strong>
      <table>${rows}</table>
      <span class="small">Plain sold prices, fees/shipping ignored.${ebay.fxRate ? ` Converted at 1 USD = ${ebay.fxRate.toFixed(4)} CAD.` : ''} Source: SoldComps.io</span>
    </span></span>`;
  return `<div class="resaleBox">
    <div class="label"><span>eBay last sold</span>${x2Badge(deal.usedPrice, headlineCad)}</div>
    <div class="big">${tip}</div>
    <div class="small">avg3 ${money(ebay.avg3Cad ?? ebay.avg3)} · avg5 ${money(ebay.avg5Cad ?? ebay.avg5)} · ${ebay.count} sale${ebay.count === 1 ? '' : 's'} · hover for detail</div>
    <a href="${esc(ebay.link)}" target="_blank" rel="noopener">eBay sold search ↗</a>
  </div>`;
}

function localLinksHtml(local) {
  if (!local || !local.links) return '';
  const L = local.links;
  return `<div class="srcWrap"><button type="button" class="srcToggle" aria-expanded="false">Sources ▸</button>
  <div class="srcLinks hidden">
    <a href="${esc(L.kijiji)}" target="_blank" rel="noopener">Kijiji ↗</a>
    <a href="${esc(L.townpost)}" target="_blank" rel="noopener">TownPost ↗</a>
    <a href="${esc(L.usedca)}" target="_blank" rel="noopener">Used.ca ↗</a>
    <a href="${esc(L.craigslistCalgary)}" target="_blank" rel="noopener">Craigslist Calgary ↗</a>
    <a href="${esc(L.craigslistEdmonton)}" target="_blank" rel="noopener">Craigslist Edmonton ↗</a>
    ${L.craigslistLethbridge ? `<a href="${esc(L.craigslistLethbridge)}" target="_blank" rel="noopener">Craigslist Lethbridge ↗</a>` : ''}
    ${L.craigslistRedDeer ? `<a href="${esc(L.craigslistRedDeer)}" target="_blank" rel="noopener">Craigslist Red Deer ↗</a>` : ''}
    <a href="${esc(L.marketplace)}" target="_blank" rel="noopener">Marketplace ↗</a>
  </div></div>`;
}

function localBox(deal, r) {
  const local = r && r.local;
  if (!r || r.localStatus === 'queued' || r.localStatus === 'checking') {
    return `<div class="resaleBox"><div class="label"><span>Local resale (auto)</span></div>
      <div class="small checking">Checking local listings…</div></div>`;
  }
  if (!local || local.error || !local.count) {
    return `<div class="resaleBox"><div class="label"><span>Local resale (auto)</span></div>
      <div class="small">${esc((local && local.error) || `No reliable local listings for “${local ? local.query : ''}” in Alberta or Canada.`)}</div>
      ${localLinksHtml(local)}</div>`;
  }
  const profit = localProfit(deal);
  const scopeLabel = local.scope === 'canada' ? 'Canada-wide (Alberta was thin)' : 'Alberta';
  const rows = local.items.map(i =>
    `<tr><td>${i.url ? `<a href="${esc(i.url)}" target="_blank" rel="noopener">${esc(i.title.slice(0, 40))}</a>` : esc(i.title.slice(0, 40))}<br><span class="small">${esc(i.source)}${i.location ? ' · ' + esc(i.location) : ''}</span></td><td>${money(i.price)}</td></tr>`).join('');
  const simTag = local.similar ? ' <span class="similarTag">SIMILAR product</span>' : '';
  const tip = `<span class="tip" tabindex="0" data-extra="${esc(deal.asin)}">${money(local.avgAsking)}
    <span class="tipBody"><strong>${local.similar ? 'Similar-product asking prices (not the exact item)' : 'Local asking prices'}</strong> for “${esc(local.similar ? (local.similarQuery || local.query) : local.query)}” (${scopeLabel})
      <table>${rows}</table>
      <span class="small">${local.similar ? 'No exact local comps found — these are the same kind of product from other brands. ' : ''}Average of ${local.count} comparable listing${local.count === 1 ? '' : 's'}${local.lowConfidence ? ' — low confidence, fewer than 3 found' : ''}. Asking prices, not confirmed sold; local sales often close below asking. Junk/placeholder prices excluded.</span>
      <span class="extraInfo" data-extra-info="${esc(deal.asin)}"><span class="small">Hover/tap loads retail ceiling + Poshmark sold…</span></span>
    </span></span>`;
  return `<div class="resaleBox">
    <div class="label"><span>Local asking avg · ${scopeLabel === 'Alberta' ? 'AB' : 'Canada'}${simTag}</span>${x2Badge(deal.usedPrice, local.avgAsking)}</div>
    <div class="big">${tip}</div>
    <div class="small">avg of ${local.count} · ${money(local.lowAsking)}–${money(local.highAsking)}${local.lowConfidence ? ' · ⚠ low confidence' : ''} · asking, not sold</div>
    ${profit != null ? `<div class="profit ${profit >= 0 ? 'pos' : 'neg'}">est. local profit${local.similar ? ' (similar)' : ''} ${money(profit)}</div>` : ''}
    ${localLinksHtml(local)}
  </div>`;
}

function cardHtml(deal) {
  const r = state.resale.get(deal.asin);
  const when = deal.eventAt || deal.lastChange;
  const tag = deal.eventType
    ? `<span class="eventTag ${esc(deal.eventType)}">${deal.eventType === 'price_change' ? 'price drop' : deal.eventType === 'priced' ? 'newly priced' : esc(deal.eventType)}</span>` : '';
  const avg = localAvg(deal);
  const profit = localProfit(deal);
  const liveSummary = deal.eventType
    ? `<div class="liveSummary">${money(deal.usedPrice)} Warehouse${deal.discountPct != null ? ` · ${deal.discountPct}% off on Amazon` : ''} · ${
        avg != null
          ? `local resale avg ${money(avg)}${r && r.local && r.local.similar ? ' (similar product)' : ''}${profit != null ? ` · est. profit ${money(profit)}${deal.usedPrice ? ` (${(avg / deal.usedPrice).toFixed(1)}x)` : ''}` : ''}`
          : 'local resale still checking…'}</div>`
    : '';
  return `<article class="card ${deal.eventType ? 'live-new' : ''}" data-asin="${esc(deal.asin)}">
    <div class="top">
      ${deal.image ? `<img class="thumb" src="${esc(deal.image)}" alt="" loading="lazy" onerror="this.style.display='none'">` : ''}
      <div>
        <div class="cat">${esc(deal.category)} ${tag}</div>
        <div class="title"><a href="${esc(deal.amazonUrl)}" target="_blank" rel="noopener">${esc(deal.title)}</a></div>
        <div class="when">${when ? 'changed ' + new Date(when).toLocaleString() : ''}${deal.oldUsedPrice != null && deal.eventType === 'price_change' ? ` · was ${money(deal.oldUsedPrice)}` : ''}</div>
      </div>
    </div>
    <div class="prices">
      <span class="used">${money(deal.usedPrice)}</span>
      ${deal.newPrice ? `<span class="newp">${money(deal.newPrice)} new</span>` : ''}
      ${deal.discountPct != null ? `<span class="off">${deal.discountPct}% off</span>` : ''}
      ${deal.savings ? `<span class="save">save ${money(deal.savings)}</span>` : ''}
    </div>
    ${liveSummary}
    <div class="resaleRow">
      ${ebayBox(deal, r && r.ebay)}
      ${localBox(deal, r)}
    </div>
  </article>`;
}

function renderedDeals() { return visibleDeals().slice(0, state.displayLimit); }
function updateCatalogInfo() {
  const el = $('catalogInfo');
  if (!el) return;
  const c = state.catalog;
  el.textContent = c
    ? `· catalog ${c.size.toLocaleString('en-CA')} items${c.building ? ' (building in background)' : ''}`
    : '';
}
function render() {
  const list = visibleDeals();
  const shown = list.slice(0, state.displayLimit);
  $('grid').innerHTML = shown.map(cardHtml).join('');
  $('emptyMsg').classList.toggle('hidden', list.length > 0);
  $('loadMore').classList.toggle('hidden', shown.length >= list.length && state.deals.length < 20);
  $('loadMore').textContent = shown.length < list.length
    ? `Show more deals (${shown.length} of ${list.length} matching shown)` : 'Load more deals';
  $('resultInfo').textContent = `${list.length} matching deals · showing ${shown.length} · ${state.deals.length} loaded`;
  updateCatalogInfo();
  updateLocalProgress();
  bindCardButtons($('grid'));
}
// Re-render after local prices fill in: full render only when sorting or
// filtering by profit (debounced, scroll preserved); otherwise patch the
// single card in place so hover/scroll aren't disturbed.
const renderSoon = debounce(() => {
  const y = window.scrollY;
  render();
  renderLiveHits();
  window.scrollTo(0, y);
}, 700);
function refreshDealCard(asin) {
  const f = filters();
  if (f.sort === 'profit' || f.sort === 'margin' || f.minProfit !== '' || f.maxProfit !== '') {
    renderSoon();
    return;
  }
  document.querySelectorAll(`.card[data-asin="${asin}"]`).forEach(node => {
    const deal = state.deals.find(d => d.asin === asin) ||
      state.liveDeals.find(d => d.asin === asin);
    if (!deal) return;
    const tmp = document.createElement('div');
    tmp.innerHTML = cardHtml(deal);
    node.replaceWith(tmp.firstElementChild);
  });
  bindCardButtons($('grid'));
  bindCardButtons($('liveHits'));
}
function bindCardButtons(root) {
  if (!root) return;
  root.querySelectorAll('.srcToggle').forEach(btn => {
    btn.onclick = () => {
      const links = btn.parentElement.querySelector('.srcLinks');
      const open = links.classList.toggle('hidden') === false;
      btn.setAttribute('aria-expanded', String(open));
      btn.textContent = open ? 'Sources ▾' : 'Sources ▸';
    };
  });
  root.querySelectorAll('[data-check]').forEach(btn => {
    btn.onclick = () => {
      const deal = state.deals.find(d => d.asin === btn.dataset.check) ||
        state.liveDeals.find(d => d.asin === btn.dataset.check);
      if (deal) checkEbay(deal, btn);
    };
  });
  // Tap toggles the hover tooltip on touch screens; hover/tap also lazily
  // loads the retail-ceiling + Poshmark extra info into the tooltip.
  root.querySelectorAll('.tip').forEach(tip => {
    tip.onclick = e => {
      if (e.target.closest('a')) return;
      e.stopPropagation();
      tip.classList.toggle('open');
      if (tip.dataset.extra) loadExtra(tip.dataset.extra);
    };
    tip.onmouseenter = () => { if (tip.dataset.extra) loadExtra(tip.dataset.extra); };
  });
}

async function checkEbay(deal, btn) {
  if (btn) { btn.disabled = true; btn.textContent = 'Checking eBay sold…'; }
  const ebay = await api('/api/resale/ebay?title=' + encodeURIComponent(deal.title))
    .catch(e => ({ configured: true, error: e.message, link: '#', query: '' }));
  resaleOf(deal.asin).ebay = ebay;
  refreshDealCard(deal.asin);
}

// ---------- automatic local checks (client queue, visible first) ----------
const localQueue = [];
let localRunning = 0;
function queueLocalChecks(deals, front = false) {
  const fresh = [];
  for (const deal of deals) {
    // Cap the backlog: only the first ~60 filter-passing deals queue;
    // the rest queue as earlier checks finish (never the whole catalog).
    if (!front && localQueue.length + localRunning + fresh.length >= 60) break;
    const r = resaleOf(deal.asin);
    if (r.localStatus) continue;
    r.localStatus = 'queued';
    fresh.push(deal);
  }
  if (front) localQueue.unshift(...fresh); else localQueue.push(...fresh);
  updateLocalProgress();
  pumpLocalQueue();
}
// v1.2: drop queued (not yet running) checks for deals the current filters
// no longer show, so filter changes don't leave a backlog of stale checks.
function pruneLocalQueue() {
  const f = filters();
  const keepAsins = new Set([
    ...renderedDeals().map(d => d.asin),
    ...displayedLiveHits(f).map(d => d.asin),
  ]);
  for (let i = localQueue.length - 1; i >= 0; i--) {
    const deal = localQueue[i];
    if (!keepAsins.has(deal.asin)) {
      localQueue.splice(i, 1);
      const r = resaleOf(deal.asin);
      if (r.localStatus === 'queued') delete r.localStatus;
      delete deal._alertPending;
    }
  }
  updateLocalProgress();
}
function updateLocalProgress() {
  const el = $('localProgress');
  if (!el) return;
  const f = filters();
  const asins = new Set([
    ...renderedDeals().map(d => d.asin),
    ...displayedLiveHits(f).map(d => d.asin),
  ]);
  if (!asins.size) { el.textContent = ''; return; }
  let done = 0;
  for (const asin of asins) {
    const r = state.resale.get(asin);
    if (r && r.localStatus === 'done') done++;
  }
  el.textContent = `· local resale checked ${done} of ${asins.size}`;
}
function pumpLocalQueue() {
  while (localRunning < 4 && localQueue.length) {
    const deal = localQueue.shift();
    const r = resaleOf(deal.asin);
    if (r.localStatus === 'done') continue;
    r.localStatus = 'checking';
    localRunning++;
    const ref = deal.newPrice || deal.usedPrice || '';
    api(`/api/resale/local?title=${encodeURIComponent(deal.title)}&ref=${ref}`)
      .then(local => { r.local = local; })
      .catch(e => { r.local = { error: e.message, count: 0, items: [], links: null, query: '' }; })
      .finally(() => {
        r.localStatus = 'done';
        localRunning--;
        refreshDealCard(deal.asin);
        updateLocalProgress();
        for (const live of state.liveDeals) {
          if (live.asin === deal.asin && live._alertPending) {
            delete live._alertPending;
            maybeAlert(live);
          }
        }
        queueLocalChecks(renderedDeals());
        pumpLocalQueue();
      });
  }
}

// ---------- retail ceiling + Poshmark (lazy, hover/tap) ----------
async function loadExtra(asin) {
  const r = resaleOf(asin);
  if (r.extra || r.extraLoading) { if (r.extra) fillExtra(asin); return; }
  const deal = state.deals.find(d => d.asin === asin) ||
    state.liveDeals.find(d => d.asin === asin);
  if (!deal) return;
  r.extraLoading = true;
  try {
    r.extra = await api(`/api/resale/extra?title=${encodeURIComponent(deal.title)}&ref=${deal.newPrice || ''}`);
  } catch (e) {
    r.extra = { error: e.message };
  }
  r.extraLoading = false;
  fillExtra(asin);
}
function fillExtra(asin) {
  const r = state.resale.get(asin);
  const deal = state.deals.find(d => d.asin === asin) ||
    state.liveDeals.find(d => d.asin === asin);
  if (!r || !r.extra || !deal) return;
  let html;
  if (r.extra.error) {
    html = `<span class="small">Retail/Poshmark check failed (${esc(r.extra.error)}).</span>`;
  } else {
    const { retail, poshmark } = r.extra;
    const retailLinks = retail.links.map(l =>
      `<a href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.name)} ↗</a>`).join(' · ');
    const retailLine = retail.best
      ? `Retail new found: <strong>${money(retail.best.price)}</strong> at ${esc(retail.best.source)}${retail.warning ? ` — ⚠ well under Amazon's ${money(deal.newPrice)} “new” price, discount may be inflated` : ''}.`
      : `Retail ceiling: check new price at ${retailLinks} (most retailers block automatic price reads).`;
    const poshLine = poshmark.count
      ? `Poshmark Canada sold: avg <strong>${money(poshmark.avgSold)}</strong> of ${poshmark.count} (<a href="${esc(poshmark.link)}" target="_blank" rel="noopener">sold search ↗</a>, shipped, not local).`
      : `Poshmark Canada sold: no matches (<a href="${esc(poshmark.link)}" target="_blank" rel="noopener">sold search ↗</a>).`;
    html = `<span class="small">${retailLine}<br>${poshLine}</span>`;
  }
  document.querySelectorAll(`[data-extra-info="${asin}"]`).forEach(el => { el.innerHTML = html; });
}

// ---------- live feed + alerts ----------
const VOLUME_KEY = 'dealSniperVolume';
function alertVolume() {
  const v = Number($('volume').value);
  return isFinite(v) ? Math.min(100, Math.max(0, v)) : 16;
}
function beep() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const o = ctx.createOscillator(); const g = ctx.createGain();
    o.frequency.value = 880;
    g.gain.value = (alertVolume() / 100) * 0.5;
    o.connect(g); g.connect(ctx.destination);
    o.start(); o.stop(ctx.currentTime + 0.18);
  } catch { /* no audio */ }
}
function notificationBody(deal) {
  const avg = localAvg(deal);
  const profit = localProfit(deal);
  const lines = [
    deal.title.slice(0, 110),
    `Warehouse ${money(deal.usedPrice)}${deal.discountPct != null ? ` · ${deal.discountPct}% off on Amazon` : ''}${deal.newPrice ? ` (new ${money(deal.newPrice)})` : ''}`,
    avg != null
      ? `Local resale avg ${money(avg)}${(state.resale.get(deal.asin) || {}).local?.similar ? ' (similar product)' : ''}${profit != null ? ` · est. profit ${money(profit)}${deal.usedPrice ? ` (${(avg / deal.usedPrice).toFixed(1)}x)` : ''}` : ''}`
      : 'Local resale still checking…',
  ];
  return lines.join('\n');
}
// Separate alert threshold: beep/notification/badge only when automatic
// local profit clears the typed amount. Empty = alert on filters as before.
function alertThreshold() {
  const v = $('alertMinProfit').value;
  return v === '' || v == null ? null : Number(v);
}
function maybeAlert(deal) {
  if (!$('alertsOn').checked) return;
  // v1.2: no beep/popup/badge until the local price check has completed,
  // even with no profit threshold set. The Live hit card itself already
  // appeared immediately; only the alert waits.
  const r = state.resale.get(deal.asin);
  if (!r || r.localStatus !== 'done') {
    deal._alertPending = true;
    queueLocalChecks([deal], true);
    return;
  }
  if (!matchesClientFilters(deal, filters())) return; // filtered out meanwhile
  const threshold = alertThreshold();
  if (threshold == null || isNaN(threshold)) { alertDeal(deal); return; }
  const profit = localProfit(deal);
  if (profit != null && profit >= threshold) alertDeal(deal);
}
function alertDeal(deal) {
  state.alertCount++;
  const badge = $('alertBadge');
  badge.textContent = state.alertCount;
  badge.classList.remove('hidden');
  document.title = `(${state.alertCount}) Deal Sniper — Canada Warehouse`;
  if ($('soundOn').checked) beep();
  if ($('notifyToggle').checked && 'Notification' in window && Notification.permission === 'granted') {
    new Notification('Deal sniper hit: ' + money(deal.usedPrice) +
      (deal.discountPct != null ? ` (${deal.discountPct}% off)` : ''), {
      body: notificationBody(deal), tag: deal.asin,
    });
  }
}
function displayedLiveHits(f = filters()) {
  return state.liveDeals.filter(d => matchesClientFilters(d, f));
}
function renderLiveHits() {
  const shown = displayedLiveHits();
  const wrap = $('liveHitsWrap');
  wrap.classList.toggle('hidden', shown.length === 0);
  $('liveHits').innerHTML = shown.map(cardHtml).join('');
  bindCardButtons($('liveHits'));
  updateLocalProgress();
}
async function pollLive() {
  try {
    const data = await api('/api/live?after=' + state.lastEventId);
    $('liveDot').classList.add('on');
    if (data.catalog) { state.catalog = data.catalog; updateCatalogInfo(); }
    if (data.latestId) state.lastEventId = data.latestId;
    const f = filters();
    const fresh = data.events.filter(e => !state.liveSeen.has(e.eventId));
    fresh.forEach(e => state.liveSeen.add(e.eventId));
    if (!state.firstLivePoll) {
      // Store every candidate hit; display/alerts apply current filters.
      // That way loosening a filter (e.g. unchecking categories) brings
      // back hits that arrived while they were filtered out.
      const candidates = fresh.filter(e =>
        e.eventType === 'new' || e.eventType === 'reactivated' || e.eventType === 'priced' ||
        (e.eventType === 'price_change' && e.oldUsedPrice != null && e.usedPrice < e.oldUsedPrice));
      if (candidates.length) {
        state.liveDeals = candidates.concat(state.liveDeals).slice(0, 48);
        const hits = candidates.filter(e =>
          matchesClientFilters(e, f) &&
          (!keywords(f.watchlist).length || isWatchHit(e, f) || !f.onlyWatch));
        // If a watchlist is set, only watchlist hits alert; otherwise any filter match does.
        const alertHits = keywords(f.watchlist).length ? hits.filter(e => isWatchHit(e, f)) : hits;
        renderLiveHits();
        if (alertHits.length) {
          queueLocalChecks(alertHits, true);
          alertHits.forEach(maybeAlert);
        }
      }
    }
    state.firstLivePoll = false;
  } catch {
    $('liveDot').classList.remove('on');
  }
}

// ---------- categories dropdown + notifications controls (v1.3) ----------
// Button label mirrors the ticked categories: none ticked = all.
function updateCategoryLabel() {
  const btn = $('categoryBtn');
  if (!btn) return;
  const n = document.querySelectorAll('.categoryCheck:checked').length;
  btn.textContent = n ? `Categories (${n}) ▾` : 'Categories: All ▾';
}
// The "Pop-up notifications" checkbox is the one on/off control. The
// permission button only shows while the browser hasn't decided yet;
// once granted it disappears (it used to sit there saying
// "Notifications on ✓" doing nothing), and if blocked a plain note
// explains where to fix it.
function syncNotifyControls() {
  const btn = $('notifyBtn'), blocked = $('notifyBlocked');
  if (!btn || !blocked) return;
  if (!('Notification' in window)) {
    btn.classList.add('hidden');
    blocked.textContent = 'Notifications not supported in this browser';
    blocked.classList.remove('hidden');
    return;
  }
  btn.classList.toggle('hidden', Notification.permission !== 'default');
  blocked.classList.toggle('hidden', Notification.permission !== 'denied');
}

// ---------- presets ----------
const PRESET_KEY = 'dealSniperPresets';
function loadPresets() {
  try { return JSON.parse(localStorage.getItem(PRESET_KEY) || '{}'); } catch { return {}; }
}
function refreshPresetSelect() {
  const names = Object.keys(loadPresets());
  $('presetSelect').innerHTML = '<option value="">Saved presets…</option>' +
    names.map(n => `<option>${esc(n)}</option>`).join('');
}
function applyFilters(f) {
  $('search').value = f.search || '';
  const cats = Array.isArray(f.categories) ? f.categories
    : (f.category ? [f.category] : []); // migrate old single-category presets
  document.querySelectorAll('.categoryCheck').forEach(el => {
    el.checked = cats.includes(el.value);
  });
  updateCategoryLabel();
  $('sort').value = f.sort || '4'; $('minSavings').value = f.minSavings || '';
  $('minDifference').value = f.minDifference || ''; $('minUsed').value = f.minUsed || '';
  $('maxUsed').value = f.maxUsed || ''; $('minProfit').value = f.minProfit || '';
  $('maxProfit').value = f.maxProfit || ''; $('watchlist').value = f.watchlist || '';
  $('blocklist').value = f.blocklist || ''; $('onlyWatch').checked = !!f.onlyWatch;
  $('alertMinProfit').value = f.alertMinProfit || '';
  if (Array.isArray(f.eventTypes)) {
    document.querySelectorAll('.eventType').forEach(el => {
      el.checked = f.eventTypes.includes(el.value);
    });
  }
}

// ---------- wiring ----------
async function init() {
  try {
    state.config = await api('/api/config');
    if (state.config.catalog) state.catalog = state.config.catalog;
    const checks = $('categoryChecks');
    for (const c of state.config.categories || []) {
      const label = document.createElement('label');
      const box = document.createElement('input');
      box.type = 'checkbox'; box.className = 'categoryCheck'; box.value = c;
      label.appendChild(box);
      label.appendChild(document.createTextNode(' ' + c));
      checks.appendChild(label);
    }
    updateCategoryLabel();
    const warnings = [];
    if (!state.config.passwordSet) warnings.push('⚠ APP_PASSWORD is not set on the server — anyone with this link can open it. Set it in Render → Environment.');
    if (!state.config.ebayConfigured) warnings.push('eBay sold numbers need a free SoldComps.io key: set SOLDCOMPS_API_KEY in Render → Environment (see README). Until then the eBay box links out to eBay sold search.');
    if (warnings.length) { $('warnBanner').textContent = warnings.join(' '); $('warnBanner').classList.remove('hidden'); }
  } catch { /* config optional */ }

  refreshPresetSelect();

  // Every filter auto-applies as you type — no Search button.
  // v1.2 filter spec: any adjustment (1) instantly removes non-matching
  // deals already on screen, main list AND Live hits, and (2) keeps
  // pulling fresh matching deals — numeric filters and search re-query
  // the server (debounced), and the live feed keeps flowing through the
  // same filters. Local checks queue only for deals passing the filters.
  const applyClientFiltersNow = () => {
    render();
    renderLiveHits();
    pruneLocalQueue();
    queueLocalChecks(renderedDeals());
    queueLocalChecks(displayedLiveHits(), true);
  };
  const renderDebounced = debounce(applyClientFiltersNow, 250);
  const reloadDebounced = debounce(() => loadDeals(false), 450);
  $('search').addEventListener('input', () => { applyClientFiltersNow(); reloadDebounced(); });
  // Numeric server filters: instant on-screen filter + debounced re-pull
  // of a fresh matching page (v1.2 bug fix — v1.1 only narrowed the
  // already-loaded deals).
  for (const id of ['minSavings', 'minDifference', 'minUsed', 'maxUsed']) {
    $(id).addEventListener('input', () => { applyClientFiltersNow(); reloadDebounced(); });
  }
  for (const id of ['minProfit', 'maxProfit', 'watchlist', 'blocklist']) {
    $(id).addEventListener('input', renderDebounced);
  }
  $('onlyWatch').addEventListener('change', applyClientFiltersNow);
  document.querySelectorAll('.categoryCheck').forEach(el =>
    el.addEventListener('change', () => {
      updateCategoryLabel();
      applyClientFiltersNow(); reloadDebounced();
    }));
  $('categoryAll').addEventListener('click', () => {
    document.querySelectorAll('.categoryCheck').forEach(el => { el.checked = false; });
    updateCategoryLabel();
    applyClientFiltersNow(); reloadDebounced();
  });
  // Categories dropdown panel: opens/closes from the button, stays open
  // while ticking, closes on outside click or Escape.
  const catBtn = $('categoryBtn'), catPanel = $('categoryPanel');
  const setCategoryOpen = open => {
    catPanel.classList.toggle('hidden', !open);
    catBtn.setAttribute('aria-expanded', String(open));
  };
  catBtn.addEventListener('click', e => {
    e.stopPropagation();
    setCategoryOpen(catPanel.classList.contains('hidden'));
  });
  catPanel.addEventListener('click', e => e.stopPropagation());
  document.addEventListener('click', e => {
    if (!$('categoryWrap').contains(e.target)) setCategoryOpen(false);
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') setCategoryOpen(false);
  });
  document.querySelectorAll('.eventType').forEach(el =>
    el.addEventListener('change', applyClientFiltersNow));
  $('sort').addEventListener('change', () => {
    if (['0', '1', '2', '3', '4'].includes($('sort').value)) reloadDebounced();
    else renderDebounced();
  });

  const showMore = () => {
    if (visibleDeals().length > state.displayLimit) {
      state.displayLimit += 100;
      render();
      queueLocalChecks(renderedDeals());
    } else loadDeals(true);
  };
  $('loadMore').addEventListener('click', showMore);
  // Progressive rendering: auto-reveal the next 100 matches as he scrolls,
  // so thousands of catalog matches never render (or queue checks) at once.
  if ('IntersectionObserver' in window) {
    new IntersectionObserver(entries => {
      if (entries.some(e => e.isIntersecting) &&
          visibleDeals().length > state.displayLimit) showMore();
    }, { rootMargin: '600px' }).observe($('scrollSentinel'));
  }
  $('clearLive').addEventListener('click', () => {
    state.liveDeals = []; state.alertCount = 0;
    $('alertBadge').classList.add('hidden');
    document.title = 'Deal Sniper — Canada Warehouse';
    renderLiveHits();
  });

  // Day/night toggle (remembered). Night is the original theme, unchanged.
  const THEME_KEY = 'dealSniperTheme';
  const applyTheme = theme => {
    document.documentElement.dataset.theme = theme;
    $('themeToggle').textContent = theme === 'day' ? '🌙 Night' : '☀ Day';
  };
  applyTheme(localStorage.getItem(THEME_KEY) === 'day' ? 'day' : 'night');
  $('themeToggle').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'day' ? 'night' : 'day';
    localStorage.setItem(THEME_KEY, next);
    applyTheme(next);
  });

  // Pop-up notifications on/off (remembered), separate from the browser
  // permission button. Off = no OS pop-ups; beep/badge/Live hits unchanged.
  const NOTIFY_KEY = 'dealSniperNotifyPopups';
  $('notifyToggle').checked = localStorage.getItem(NOTIFY_KEY) !== 'off';
  $('notifyToggle').addEventListener('change', () => {
    localStorage.setItem(NOTIFY_KEY, $('notifyToggle').checked ? 'on' : 'off');
  });

  // Volume slider (remembered) + test beep.
  const savedVolume = localStorage.getItem(VOLUME_KEY);
  if (savedVolume != null && savedVolume !== '') $('volume').value = savedVolume;
  $('volume').addEventListener('input', () => {
    localStorage.setItem(VOLUME_KEY, $('volume').value);
  });
  $('testBeep').addEventListener('click', beep);
  const ALERT_PROFIT_KEY = 'dealSniperAlertMinProfit';
  const savedAlertProfit = localStorage.getItem(ALERT_PROFIT_KEY);
  if (savedAlertProfit != null) $('alertMinProfit').value = savedAlertProfit;
  $('alertMinProfit').addEventListener('input', () => {
    localStorage.setItem(ALERT_PROFIT_KEY, $('alertMinProfit').value);
  });

  // Permission button only exists until the browser decides; after that
  // the Pop-up notifications checkbox above is the sole control (v1.3).
  syncNotifyControls();
  $('notifyBtn').addEventListener('click', async () => {
    if (!('Notification' in window)) { alert('This browser does not support notifications.'); return; }
    await Notification.requestPermission();
    syncNotifyControls();
  });
  $('testNotify').addEventListener('click', async () => {
    if (!('Notification' in window)) { alert('This browser does not support notifications.'); return; }
    let perm = Notification.permission;
    if (perm === 'default') perm = await Notification.requestPermission();
    syncNotifyControls();
    if (perm !== 'granted') {
      alert('Notifications are blocked for this site. Allow them in your browser site settings, then try again.');
      return;
    }
    const sample = visibleDeals()[0] || state.deals[0];
    if (sample) {
      new Notification('Deal sniper test: ' + money(sample.usedPrice) +
        (sample.discountPct != null ? ` (${sample.discountPct}% off)` : ''), {
        body: notificationBody(sample), tag: 'deal-sniper-test',
      });
    } else {
      new Notification('Deal sniper test', { body: 'Notifications are working.' });
    }
  });

  $('bulkResale').addEventListener('click', async () => {
    const btn = $('bulkResale');
    const todo = visibleDeals().filter(d => !(state.resale.get(d.asin) || {}).ebay).slice(0, 20);
    btn.disabled = true;
    for (let i = 0; i < todo.length; i++) {
      btn.textContent = `Checking eBay sold ${i + 1}/${todo.length}…`;
      await checkEbay(todo[i]);
    }
    btn.disabled = false;
    btn.textContent = 'Check eBay sold for visible deals';
  });
  $('presetSave').addEventListener('click', () => {
    const name = prompt('Preset name (e.g. Tools 60%+ under $100):');
    if (!name) return;
    const presets = loadPresets();
    presets[name] = filters();
    localStorage.setItem(PRESET_KEY, JSON.stringify(presets));
    refreshPresetSelect();
    $('presetSelect').value = name;
  });
  $('presetSelect').addEventListener('change', () => {
    const name = $('presetSelect').value;
    if (!name) return;
    const preset = loadPresets()[name];
    if (preset) { applyFilters(preset); loadDeals(false); }
  });
  $('presetDelete').addEventListener('click', () => {
    const name = $('presetSelect').value;
    if (!name) return;
    const presets = loadPresets();
    delete presets[name];
    localStorage.setItem(PRESET_KEY, JSON.stringify(presets));
    refreshPresetSelect();
  });
  document.addEventListener('click', () => {
    state.alertCount = 0;
    $('alertBadge').classList.add('hidden');
    document.title = 'Deal Sniper — Canada Warehouse';
  });

  await loadDeals(false);
  pollLive();
  setInterval(pollLive, 3000); // v1.1: browser polls server every 3s (was 10s)
}
init();
