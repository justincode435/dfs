'use strict';
const $ = id => document.getElementById(id);
const money = v => v == null ? '—' : '$' + Number(v).toLocaleString('en-CA', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const state = {
  deals: [],          // all loaded deals (grid)
  resale: new Map(),  // asin -> {ebay, local}
  lastEventId: 0,
  liveSeen: new Set(),
  alertCount: 0,
  firstLivePoll: true,
  config: {},
};

function filters() {
  return {
    search: $('search').value.trim(),
    category: $('category').value,
    sort: $('sort').value,
    minSavings: $('minSavings').value,
    minDifference: $('minDifference').value,
    minUsed: $('minUsed').value,
    maxUsed: $('maxUsed').value,
    watchlist: $('watchlist').value,
    blocklist: $('blocklist').value,
    onlyWatch: $('onlyWatch').checked,
  };
}
function keywords(str) {
  return str.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
}
function matchesClientFilters(deal, f) {
  const title = deal.title.toLowerCase();
  if (f.category && deal.category !== f.category) return false;
  if (keywords(f.blocklist).some(k => title.includes(k))) return false;
  const watch = keywords(f.watchlist);
  if (f.onlyWatch && watch.length && !watch.some(k => title.includes(k))) return false;
  if (f.minSavings && (deal.discountPct ?? 0) < Number(f.minSavings)) return false;
  if (f.minDifference && (deal.savings ?? 0) < Number(f.minDifference)) return false;
  if (f.minUsed && (deal.usedPrice ?? 0) < Number(f.minUsed)) return false;
  if (f.maxUsed && (deal.usedPrice ?? Infinity) > Number(f.maxUsed)) return false;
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
  // DealForager sorts: 0 rating, 1 discount%, 2 $diff, 3 price low, 4 recent.
  // price-desc and margin are done client-side on top of rating order.
  p.set('sort', ['0', '1', '2', '3', '4'].includes(f.sort) ? f.sort : '0');
  if (f.minSavings) p.set('minSavings', f.minSavings);
  if (f.minDifference) p.set('minDifference', f.minDifference);
  if (f.minUsed) p.set('minUsed', f.minUsed);
  if (f.maxUsed) p.set('maxUsed', f.maxUsed);
  if (cursor) for (const [k, v] of Object.entries(cursor)) if (v) p.set(k, v);
  return p;
}

async function loadDeals(append = false) {
  const f = filters();
  $('statusText').textContent = 'loading deals…';
  try {
    const cursor = append && state.deals.length ? state.deals[state.deals.length - 1]._cursor : null;
    const data = await api('/api/deals?' + serverParams(f, cursor));
    const fresh = data.deals.filter(d => !state.deals.some(x => x.asin === d.asin));
    state.deals = append ? state.deals.concat(fresh) : data.deals;
    $('loadMore').classList.toggle('hidden', data.deals.length < 20);
    $('statusText').textContent = 'updated ' + new Date(data.fetchedAt).toLocaleTimeString();
    render();
  } catch (err) {
    $('statusText').textContent = 'deal feed error: ' + err.message;
  }
}

function visibleDeals() {
  const f = filters();
  let list = state.deals.filter(d => matchesClientFilters(d, f));
  if (f.sort === 'price-desc') list = list.slice().sort((a, b) => (b.usedPrice ?? 0) - (a.usedPrice ?? 0));
  if (f.sort === 'margin') {
    const ratio = d => {
      const r = state.resale.get(d.asin);
      if (!r || !d.usedPrice) return -1;
      const vals = [r.ebay && r.ebay.lastSoldCad, r.local && r.local.medianAsking].filter(v => v != null);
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
  if (!ebay) return `<div class="resaleBox"><div class="label"><span>eBay last sold</span></div><div class="small">Not checked yet</div></div>`;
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

function localBox(deal, local) {
  if (!local) return `<div class="resaleBox"><div class="label"><span>Local resale</span></div><div class="small">Not checked yet</div></div>`;
  const links = `<a href="${esc(local.links.kijiji)}" target="_blank" rel="noopener">Kijiji ↗</a> · <a href="${esc(local.links.marketplace)}" target="_blank" rel="noopener">Marketplace ↗</a>`;
  if (local.error || !local.count) {
    return `<div class="resaleBox"><div class="label"><span>Local resale</span></div>
      <div class="small">${esc(local.error || `No Kijiji Red Deer listings for “${local.query}”.`)}</div>${links}</div>`;
  }
  const rows = local.items.map(i =>
    `<tr><td>${esc(i.title.slice(0, 42))}</td><td>${money(i.price)}</td></tr>`).join('');
  const tip = `<span class="tip" tabindex="0">${money(local.medianAsking)}
    <span class="tipBody"><strong>Kijiji Red Deer asking prices</strong> for “${esc(local.query)}”
      <table>${rows}</table>
      <span class="small">Asking prices, not confirmed sold prices — local sales often close below asking.</span>
    </span></span>`;
  return `<div class="resaleBox">
    <div class="label"><span>Local asking (Kijiji)</span>${x2Badge(deal.usedPrice, local.medianAsking)}</div>
    <div class="big">${tip}</div>
    <div class="small">median of ${local.count} listing${local.count === 1 ? '' : 's'} · ${money(local.lowAsking)}–${money(local.highAsking)} · asking, not sold</div>
    ${links}
  </div>`;
}

function cardHtml(deal) {
  const r = state.resale.get(deal.asin);
  const when = deal.eventAt || deal.lastChange;
  const tag = deal.eventType
    ? `<span class="eventTag ${esc(deal.eventType)}">${deal.eventType === 'price_change' ? 'price drop' : deal.eventType === 'priced' ? 'newly priced' : esc(deal.eventType)}</span>` : '';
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
    <div class="resaleRow">
      ${ebayBox(deal, r && r.ebay)}
      ${localBox(deal, r && r.local)}
    </div>
    ${r ? '' : `<button class="checkBtn" data-check="${esc(deal.asin)}">Check resale (eBay sold + local)</button>`}
  </article>`;
}

function render() {
  const list = visibleDeals();
  $('grid').innerHTML = list.map(cardHtml).join('');
  $('emptyMsg').classList.toggle('hidden', list.length > 0);
  $('resultInfo').textContent = `${list.length} of ${state.deals.length} loaded deals shown`;
  bindCardButtons($('grid'));
}
function bindCardButtons(root) {
  root.querySelectorAll('[data-check]').forEach(btn => {
    btn.addEventListener('click', () => {
      const deal = state.deals.find(d => d.asin === btn.dataset.check) ||
        state.liveDeals?.find(d => d.asin === btn.dataset.check);
      if (deal) checkResale(deal, btn);
    });
  });
  // Tap toggles the hover tooltip on touch screens.
  root.querySelectorAll('.tip').forEach(tip => {
    tip.addEventListener('click', e => { e.stopPropagation(); tip.classList.toggle('open'); });
  });
}

async function checkResale(deal, btn) {
  if (btn) { btn.disabled = true; btn.textContent = 'Checking resale…'; }
  const title = encodeURIComponent(deal.title);
  const [ebay, local] = await Promise.all([
    api('/api/resale/ebay?title=' + title).catch(e => ({ configured: true, error: e.message, link: '#', query: '' })),
    api('/api/resale/local?title=' + title).catch(e => ({ error: e.message, count: 0, items: [], links: { kijiji: '#', marketplace: '#' }, query: '' })),
  ]);
  state.resale.set(deal.asin, { ebay, local });
  render();
  renderLiveHits();
}

// ---------- live feed + alerts ----------
function beep() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const o = ctx.createOscillator(); const g = ctx.createGain();
    o.frequency.value = 880; g.gain.value = 0.08;
    o.connect(g); g.connect(ctx.destination);
    o.start(); o.stop(ctx.currentTime + 0.18);
  } catch { /* no audio */ }
}
function alertDeal(deal) {
  state.alertCount++;
  const badge = $('alertBadge');
  badge.textContent = state.alertCount;
  badge.classList.remove('hidden');
  document.title = `(${state.alertCount}) Deal Sniper — Canada Warehouse`;
  if ($('soundOn').checked) beep();
  if ('Notification' in window && Notification.permission === 'granted') {
    new Notification('Deal sniper hit: ' + money(deal.usedPrice), {
      body: deal.title.slice(0, 120), tag: deal.asin,
    });
  }
}
state.liveDeals = [];
function renderLiveHits() {
  const wrap = $('liveHitsWrap');
  wrap.classList.toggle('hidden', state.liveDeals.length === 0);
  $('liveHits').innerHTML = state.liveDeals.map(cardHtml).join('');
  bindCardButtons($('liveHits'));
}
async function pollLive() {
  try {
    const data = await api('/api/live?after=' + state.lastEventId);
    $('liveDot').classList.add('on');
    if (data.latestId) state.lastEventId = data.latestId;
    const f = filters();
    const fresh = data.events.filter(e => !state.liveSeen.has(e.eventId));
    fresh.forEach(e => state.liveSeen.add(e.eventId));
    if (!state.firstLivePoll) {
      const hits = fresh.filter(e =>
        (e.eventType === 'new' || e.eventType === 'reactivated' || e.eventType === 'priced' ||
          (e.eventType === 'price_change' && e.oldUsedPrice != null && e.usedPrice < e.oldUsedPrice)) &&
        matchesClientFilters(e, f) &&
        (!keywords(f.watchlist).length || isWatchHit(e, f) || !f.onlyWatch));
      // If a watchlist is set, only watchlist hits alert; otherwise any filter match does.
      const alertHits = keywords(f.watchlist).length ? hits.filter(e => isWatchHit(e, f)) : hits;
      if (alertHits.length) {
        state.liveDeals = alertHits.concat(state.liveDeals).slice(0, 24);
        renderLiveHits();
        if ($('alertsOn').checked) alertHits.forEach(alertDeal);
      }
    }
    state.firstLivePoll = false;
  } catch {
    $('liveDot').classList.remove('on');
  }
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
  $('search').value = f.search || ''; $('category').value = f.category || '';
  $('sort').value = f.sort || '0'; $('minSavings').value = f.minSavings || '';
  $('minDifference').value = f.minDifference || ''; $('minUsed').value = f.minUsed || '';
  $('maxUsed').value = f.maxUsed || ''; $('watchlist').value = f.watchlist || '';
  $('blocklist').value = f.blocklist || ''; $('onlyWatch').checked = !!f.onlyWatch;
}

// ---------- wiring ----------
async function init() {
  try {
    state.config = await api('/api/config');
    const sel = $('category');
    for (const c of state.config.categories || []) {
      const o = document.createElement('option'); o.value = c; o.textContent = c; sel.appendChild(o);
    }
    const warnings = [];
    if (!state.config.passwordSet) warnings.push('⚠ APP_PASSWORD is not set on the server — anyone with this link can open it. Set it in Render → Environment.');
    if (!state.config.ebayConfigured) warnings.push('eBay sold numbers need a free SoldComps.io key: set SOLDCOMPS_API_KEY in Render → Environment (see README). Until then the eBay box links out to eBay sold search.');
    if (warnings.length) { $('warnBanner').textContent = warnings.join(' '); $('warnBanner').classList.remove('hidden'); }
  } catch { /* config optional */ }

  refreshPresetSelect();
  $('applyBtn').addEventListener('click', () => loadDeals(false));
  $('search').addEventListener('keydown', e => { if (e.key === 'Enter') loadDeals(false); });
  for (const id of ['category', 'sort', 'onlyWatch']) $(id).addEventListener('change', render);
  for (const id of ['watchlist', 'blocklist']) $(id).addEventListener('input', render);
  $('loadMore').addEventListener('click', () => loadDeals(true));
  $('clearLive').addEventListener('click', () => {
    state.liveDeals = []; state.alertCount = 0;
    $('alertBadge').classList.add('hidden');
    document.title = 'Deal Sniper — Canada Warehouse';
    renderLiveHits();
  });
  $('notifyBtn').addEventListener('click', async () => {
    if (!('Notification' in window)) { alert('This browser does not support notifications.'); return; }
    const perm = await Notification.requestPermission();
    $('notifyBtn').textContent = perm === 'granted' ? 'Notifications on ✓' : 'Notifications blocked';
  });
  $('bulkResale').addEventListener('click', async () => {
    const btn = $('bulkResale');
    const todo = visibleDeals().filter(d => !state.resale.has(d.asin)).slice(0, 20);
    btn.disabled = true;
    for (let i = 0; i < todo.length; i++) {
      btn.textContent = `Checking resale ${i + 1}/${todo.length}…`;
      await checkResale(todo[i]);
    }
    btn.disabled = false;
    btn.textContent = 'Check resale for visible deals';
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
  setInterval(pollLive, 10000);
}
init();
