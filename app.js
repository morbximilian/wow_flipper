window.addEventListener('error', function(e) {
  const b = document.getElementById('statusBanner');
  if (b) {
    b.style.display = 'block';
    b.textContent = 'Skriptfehler: ' + (e.message || 'Unbekannt') + ' (Zeile ' + (e.lineno || '?') + ')';
  }
});

const STORAGE_KEY = 'wow_forever_flipper_cfg_v5';
const AH_CUT = 0.05;
const WEEKDAYS_DE = ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'];

const VENDOR_CITIES = {
  sw: {
    label: 'Sturmwind', short: 'SW',
    desc: 'Zeigt nur NPC-Waren in Sturmwind samt exaktem Händler und Weg zum AH im Handelsdistrikt.'
  },
  if: {
    label: 'Eisenschmiede', short: 'IF',
    desc: 'Zeigt nur NPC-Waren in Eisenschmiede samt Händler und Weg zum AH (Das Gemeine Volk).'
  },
  dar: {
    label: 'Darnassus', short: 'Darn.',
    desc: 'Zeigt nur NPC-Waren in Darnassus samt Händler und Weg zur Terrasse der Handwerker.'
  },
  all: {
    label: 'Alle Städte', short: 'Alle',
    desc: 'Zeigt alle kuratierten Allianz-NPC-Waren aus Sturmwind, Eisenschmiede und Darnassus.'
  }
};

const PRESETS = {
  balanced: {
    label: 'Krasse Deals',
    desc: 'Streng gefilterte Extrem-Rabatte (≥ 20 % ROI, ≥ 20 % unter TSM-Fair-Value, ≥ 3g Paketgewinn).',
    weights: { roi: 25, flip: 20, discount: 25, volume: 15, profit: 15 },
    halfGold: 5.0, penaltyMult: 1.0, maxInvest: 150,
    filters: { cat: '', minScore: '45', minProfit: '', minFlip: '0', maxGold: '', hideBait: true, safeOnly: false }
  },
  consumables: {
    label: 'Verbrauch & Handwerk',
    desc: 'Nur Extrem-Rabatte bei Tränken, Bufffood, Kräutern, Erzen, Stoffen und Reagenzien.',
    weights: { roi: 20, flip: 30, discount: 20, volume: 15, profit: 15 },
    halfGold: 3.0, penaltyMult: 1.0, maxInvest: 150,
    filters: { cat: '__CONSUMABLES_CRAFT__', minScore: '45', minProfit: '', minFlip: '0', maxGold: '', hideBait: true, safeOnly: false }
  },
  low_budget: {
    label: 'Kleines Budget',
    desc: 'Günstige Extrem-Deals bis 5g Ø-EK (max. 25g pro Position).',
    weights: { roi: 35, flip: 25, discount: 25, volume: 10, profit: 5 },
    halfGold: 1.0, penaltyMult: 1.0, maxInvest: 25,
    filters: { cat: '', minScore: '40', minProfit: '', minFlip: '10', maxGold: '5', hideBait: true, safeOnly: false }
  },
  high_profit: {
    label: 'Große Margen',
    desc: 'Höherer Einsatz (500g) mit Fokus auf großen absoluten Goldgewinn.',
    weights: { roi: 20, flip: 10, discount: 25, volume: 5, profit: 40 },
    halfGold: 12.0, penaltyMult: 1.0, maxInvest: 500,
    filters: { cat: '', minScore: '45', minProfit: '1', minFlip: '0', maxGold: '', hideBait: true, safeOnly: false }
  }
};

const FLAG_INFO = {
  SELL_WALL: { pts: 12, cyclePts: 12, desc: 'Aktueller Bestand ist deutlich über dem Durchschnitt (Überangebot / Sell-Wall).' },
  HIGH_DEPOSIT: { pts: 15, cyclePts: 15, desc: 'Hohes Kautions-Risiko bei Ablauf/Abbruch — in WoW: Forever möglichst nur 2h (5 %) oder 8h (20 %) einstellen.' },
  LOW_LIQ: { pts: 10, cyclePts: 10, desc: 'Weniger als 5 geschätzte Verkäufe pro Tag.' },
  DOWNTREND: { pts: 18, cyclePts: 25, desc: 'Der 48h-Median liegt mehr als 15 % unter dem älteren Niveau.' },
  NO_REBOUND: { pts: 12, cyclePts: 0, desc: 'Das Zielpreis-Niveau wurde in den letzten 72h zu selten erreicht.' },
  BAIT: { pts: 20, cyclePts: 0, desc: 'Einzelnes Tiefstangebot lag über 35 % unter P10 (Lockangebot-Risiko).' },
  SUFFIX_GEAR: { pts: 25, cyclePts: 25, desc: 'Ausrüstung mit Zufalls-Suffixen unter derselben Item-ID.' },
  NICHE: { pts: 10, cyclePts: 12, desc: 'Keine klassische Handwerks- oder Verbrauchsware (trägerer Absatz).' }
};

let DATA = null;
let ACTIVE_TAB = 'cycles';
let SELECTED_ID = null;
let SELECTED_CYCLE_ID = null;
let SELECTED_VENDOR_ID = null;
let SELECTED_MARKET_ID = null;
let CURRENT_DETAIL_ITEM = null;

let MARKET_DB = null;
let MARKET_LOADING = false;
let MARKET_ITEMS = [];
let MARKET_CTX = null;
let ACTIVE_CHART_HIDE = null;

let CONFIG = {
  presetId: 'balanced',
  weights: { ...PRESETS.balanced.weights },
  halfGold: PRESETS.balanced.halfGold,
  penaltyMult: PRESETS.balanced.penaltyMult,
  maxInvest: PRESETS.balanced.maxInvest,
  chartDays: 14,
  vendorCity: 'sw'
};

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, m => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[m]);
}

function fmtNum(n, d = 1) { return Number(n || 0).toFixed(d).replace('.', ','); }
function sat(v, k) { return v > 0 && k > 0 ? v / (v + k) : 0; }
function calcRef(p10, p25, cnt) { return cnt >= 10 ? p10 : (p25 > 0 ? p25 : p10); }
function scoreClass(sc) { return sc >= 70 ? 'b-high' : sc >= 45 ? 'b-mid' : 'b-low'; }

function median(arr) {
  if (!arr.length) return 0;
  const s = arr.slice().sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function pctSorted(s, p) {
  if (!s.length) return 0;
  return Math.round(s[Math.min(s.length - 1, Math.max(0, Math.floor((s.length - 1) * p)))]);
}

function fmtGoldHtml(copper) {
  const neg = copper < 0 ? '-' : '';
  const abs = Math.round(Math.abs(copper || 0));
  const g = Math.floor(abs / 10000);
  const s = Math.floor((abs % 10000) / 100);
  const c = abs % 100;
  let out = neg;
  if (g > 0) out += `<span class="coin"><span class="g">${g}</span><i class="coin-dot coin-g"></i></span>`;
  if (g > 0 || s > 0) out += `<span class="coin"><span class="s">${String(s).padStart(g > 0 ? 2 : 1, '0')}</span><i class="coin-dot coin-s"></i></span>`;
  out += `<span class="coin"><span class="c">${String(c).padStart((g > 0 || s > 0) ? 2 : 1, '0')}</span><i class="coin-dot coin-c"></i></span>`;
  return out;
}

function fmtGoldPlain(copper) {
  const abs = Math.round(Math.abs(copper || 0));
  return `${copper < 0 ? '-' : ''}${Math.floor(abs / 10000)}g ${Math.floor((abs % 10000) / 100)}s ${abs % 100}c`;
}

function fmtGoldAxis(copper) {
  const abs = Math.max(0, Math.round(copper || 0));
  if (abs >= 1000000) return `${(abs / 10000).toFixed(0)}g`;
  if (abs >= 10000) return `${(abs / 10000).toFixed(1).replace('.', ',')}g`;
  if (abs >= 100) return `${Math.round(abs / 100)}s`;
  return `${abs}c`;
}

function fmtShortDate(ts) {
  const d = new Date(ts * 1000);
  const p = n => String(n).padStart(2, '0');
  return `${p(d.getDate())}.${p(d.getMonth() + 1)}. ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtAxisDate(ts, days) {
  const d = new Date(ts * 1000);
  const p = n => String(n).padStart(2, '0');
  const base = `${p(d.getDate())}.${p(d.getMonth() + 1)}.`;
  return days <= 3 ? `${base} ${p(d.getHours())}h` : base;
}

function fmtSecOfDay(sec) {
  const clamped = Math.max(0, Math.min(86399, Math.round(sec)));
  const h = Math.floor(clamped / 3600);
  const m = Math.floor((clamped % 3600) / 60);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function fmtAgeMinutes(utcTs) {
  if (!utcTs) return '-';
  const diffMin = Math.max(0, Math.round((Date.now() / 1000 - utcTs) / 60));
  if (diffMin < 2) return 'gerade eben';
  if (diffMin < 60) return `vor ${diffMin} Min.`;
  const h = Math.floor(diffMin / 60);
  const m = diffMin % 60;
  return `vor ${h}h ${m}m`;
}

window.imgFallback = function(el) {
  const span = document.createElement('span');
  span.className = el.className + ' item-icon-fallback';
  span.textContent = '⚜';
  el.replaceWith(span);
};

function iconHtml(item, large = false) {
  const cls = `item-icon ${large ? 'item-icon-lg ' : ''}qb-${esc(item.quality || 'COMMON')}`;
  if (item.icon_url && item.icon_url !== 'NONE') {
    return `<img class="${cls}" src="${esc(item.icon_url)}" alt="" loading="lazy" onerror="imgFallback(this)" />`;
  }
  return `<span class="${cls} item-icon-fallback">⚜</span>`;
}

function isConsumableOrCraft(cls) {
  if (!cls) return false;
  const s = cls.toLowerCase();
  return ['verbrauch', 'handwerk', 'handel', 'reagenz', 'edelstein', 'consumable', 'trade', 'reagent', 'gem'].some(k => s.includes(k));
}

function getNormalizedWeights() {
  const w = CONFIG.weights;
  const sum = w.profit + w.flip + w.roi + w.discount + w.volume;
  if (sum <= 0) return { profit: 20, flip: 20, roi: 20, discount: 20, volume: 20 };
  const f = 100 / sum;
  return { profit: w.profit * f, flip: w.flip * f, roi: w.roi * f, discount: w.discount * f, volume: w.volume * f };
}

function getEffectiveQty(item) {
  if (item.mode === 'vendor') return item.est_daily_qty || item.rec_qty || 1;
  const base = item.base_rec_qty || item.rec_qty || 1;
  const unitPrice = item.mode === 'cycle' ? (item.target_buy || item.buy_now) : item.buy_now;
  if (CONFIG.maxInvest >= 525 || !unitPrice) return base;
  return Math.max(1, Math.min(base, Math.floor((CONFIG.maxInvest * 10000) / unitPrice)));
}

/* === LIVE ORDERBUCH-SIMULATION (VWAP & KAUFSTAFFEL) === */
function simulateLiveOrderBook(item) {
  const budget = CONFIG.maxInvest >= 525 ? Infinity : CONFIG.maxInvest * 10000;
  const maxQty = Math.max(1, item.base_rec_qty || item.rec_qty || 1);
  const netProceeds = (item.target_sell || 0) * (1 - AH_CUT) - (item.est_deposit || 0);

  if (!Array.isArray(item.book) || !item.book.length) {
    const qty = getEffectiveQty(item);
    const avgBuy = item.buy_now || 0;
    const netProfit = Math.round(netProceeds - avgBuy);
    const netRoi = avgBuy > 0 ? (netProfit / avgBuy) * 100 : 0;
    return {
      bought: qty, avgBuy, maxBuy: item.max_buy || avgBuy, totalCost: avgBuy * qty,
      totalAvail: item.bottom_qty || qty, netProfit, netRoi: Math.round(netRoi * 10) / 10,
      tiers: [], canAfford: avgBuy > 0 && avgBuy <= budget
    };
  }

  let bought = 0, cost = 0, maxBuy = 0, totalAvail = 0;
  const tiers = [];
  for (const row of item.book) {
    const price = Number(row[0] || 0);
    const qty = Number(row[1] || 0);
    if (price <= 0 || qty <= 0) continue;
    totalAvail += qty;
    const remQty = maxQty - bought;
    const remBudget = budget === Infinity ? Infinity : budget - cost;
    let take = 0;
    if (remQty > 0 && remBudget >= price) {
      take = Math.min(qty, remQty, budget === Infinity ? qty : Math.floor(remBudget / price));
    }
    if (take > 0) {
      bought += take;
      cost += take * price;
      maxBuy = price;
    }
    tiers.push({ price, qty, take });
  }

  if (bought === 0) {
    const p0 = Number(item.book[0][0] || item.buy_now || 0);
    const netProfit = Math.round(netProceeds - p0);
    return {
      bought: 0, avgBuy: p0, maxBuy: p0, totalCost: 0, totalAvail, netProfit,
      netRoi: p0 > 0 ? Math.round((netProfit / p0) * 1000) / 10 : 0, tiers, canAfford: false
    };
  }

  const avgBuy = Math.round(cost / bought);
  const netProfit = Math.round(netProceeds - avgBuy);
  const netRoi = avgBuy > 0 ? Math.round((netProfit / avgBuy) * 1000) / 10 : 0;
  return { bought, avgBuy, maxBuy, totalCost: cost, totalAvail, netProfit, netRoi, tiers, canAfford: true };
}

function computeCycleScore(item) {
  const effQty = getEffectiveQty(item);
  const totalProfitCopper = (item.net_profit || 0) * effQty;
  const totalProfitG = Math.max(0, totalProfitCopper) / 10000;
  const cyclesEff = item.cycles_eff || 0;
  const roi = Math.max(0, item.net_roi_pct || 0);
  const turnover = (item.flip_rate_pct || 0) / 100;
  const dailySold = item.daily_sold_est || 0;
  const stockRatio = (item.stock_ratio_pct !== undefined ? Number(item.stock_ratio_pct) : 100) / 100;
  const stockPts = 10.0 * Math.max(0, Math.min(1, 1.30 - 0.50 * stockRatio));

  const factors = [
    { name: 'Frische Zyklen (7T-Halbwertszeit)', max: 30, pts: 30 * sat(cyclesEff, 2.0), valText: `${item.cycles_raw || 0} Zyklen (gewichtet: ${fmtNum(cyclesEff, 1)})`, math: `30,0 × ${fmtNum(cyclesEff, 1)} / (${fmtNum(cyclesEff, 1)} + 2,0)` },
    { name: 'Zyklus-ROI (Ziel-Kauf → Ziel-VK)', max: 20, pts: 20 * sat(roi, 25.0), valText: `${fmtNum(roi, 1)} %`, math: `20,0 × ${fmtNum(roi, 1)} / (${fmtNum(roi, 1)} + 25,0)` },
    { name: 'Tägliche Flip-Rate', max: 15, pts: 15 * sat(turnover, 0.20), valText: `${fmtNum(item.flip_rate_pct || 0, 1)} % / Tag`, math: `15,0 × ${fmtNum(turnover, 2)} / (${fmtNum(turnover, 2)} + 0,20)` },
    { name: 'Tagesvolumen', max: 10, pts: 10 * sat(dailySold, 15.0), valText: `~${fmtNum(dailySold, 1)} Verkäufe / Tag`, math: `10,0 × ${fmtNum(dailySold, 1)} / (${fmtNum(dailySold, 1)} + 15,0)` },
    { name: 'Paketgewinn pro Zyklus', max: 15, pts: 15 * sat(totalProfitG, 5.0), valText: `${fmtGoldPlain(totalProfitCopper)} (×${effQty})`, math: `15,0 × ${fmtNum(totalProfitG, 2)} / (${fmtNum(totalProfitG, 2)} + 5,0)` },
    { name: 'Bestands-Spannung (Saddlebag)', max: 10, pts: stockPts, valText: `${Math.round(stockRatio * 100)} % vom Ø-Bestand`, math: `10,0 × clamp(1,30 − 0,50 × ${fmtNum(stockRatio, 2)})` }
  ];

  const rawScore = factors.reduce((s, f) => s + f.pts, 0);
  const penalties = (item.flags || [])
    .map(code => {
      const info = FLAG_INFO[code] || { cyclePts: 0, desc: 'Warn-Hinweis aktiv.' };
      return { code, pts: info.cyclePts || 0, desc: info.desc };
    })
    .filter(p => p.pts > 0);

  if ((item.timeouts_eff || 0) > 0) {
    penalties.push({
      code: 'TIMEOUTS',
      pts: Math.round(item.timeouts_eff * 8.0 * 10) / 10,
      desc: `Gewichtete Fehlzyklen ohne Erholung innerhalb von 48h (${fmtNum(item.timeouts_eff, 1)} × 8 Pkt).`
    });
  }

  const totalPenalty = penalties.reduce((s, p) => s + p.pts, 0);
  const score = (item.net_profit || 0) <= 0 ? 0 : Math.max(1.0, Math.min(99.0, rawScore - totalPenalty));
  return { mode: 'cycle', score: Math.round(score * 10) / 10, rawScore, totalPenalty, factors, penalties, isCollecting: false, effQty, totalProfitCopper };
}

function computeItemScore(item, bookSim = null) {
  if (item.mode === 'cycle') return computeCycleScore(item);

  const sim = bookSim || simulateLiveOrderBook(item);
  const nw = getNormalizedWeights();
  const effQty = Math.max(1, sim.bought || getEffectiveQty(item));
  const buyNow = sim.avgBuy || item.buy_now || 0;
  const netProfit = sim.netProfit !== undefined ? sim.netProfit : (item.net_profit || 0);
  const netRoiPct = sim.netRoi !== undefined ? sim.netRoi : (item.net_roi_pct || 0);
  const totalProfitCopper = netProfit * effQty;
  const totalProfitG = Math.max(0, totalProfitCopper) / 10000;
  const turnover = (item.flip_rate_pct || 0) / 100;
  const roi = Math.max(0, netRoiPct);
  const discountPct = item.fair_value > 0 ? ((item.fair_value - buyNow) / item.fair_value) * 100 : 0;
  const posDiscount = Math.max(0, discountPct);
  const dailySold = item.daily_sold_est || 0;

  const factors = [
    { name: 'Netto-ROI (auf realem Ø-EK)', max: nw.roi, pts: nw.roi * sat(roi, 30.0), valText: `${fmtNum(netRoiPct, 1)} %`, math: `${fmtNum(nw.roi, 1)} × ${fmtNum(roi, 1)} / (${fmtNum(roi, 1)} + 30,0)` },
    { name: `Fair-Value-Rabatt (${item.ref_label || 'P10/P25'})`, max: nw.discount, pts: nw.discount * sat(posDiscount, 25.0), valText: `${fmtNum(discountPct, 1)} %`, math: `${fmtNum(nw.discount, 1)} × ${fmtNum(posDiscount, 1)} / (${fmtNum(posDiscount, 1)} + 25,0)` },
    { name: 'Tägliche Flip-Rate', max: nw.flip, pts: nw.flip * sat(turnover, 0.20), valText: `${fmtNum(item.flip_rate_pct || 0, 1)} % / Tag`, math: `${fmtNum(nw.flip, 1)} × ${fmtNum(turnover, 2)} / (${fmtNum(turnover, 2)} + 0,20)` },
    { name: 'Tagesvolumen', max: nw.volume, pts: nw.volume * sat(dailySold, 12.0), valText: `~${fmtNum(dailySold, 1)} Verkäufe / Tag`, math: `${fmtNum(nw.volume, 1)} × ${fmtNum(dailySold, 1)} / (${fmtNum(dailySold, 1)} + 12,0)` },
    { name: 'Gesamtgewinn pro Flip', max: nw.profit, pts: nw.profit * sat(totalProfitG, CONFIG.halfGold), valText: `${fmtGoldPlain(totalProfitCopper)} (×${effQty})`, math: `${fmtNum(nw.profit, 1)} × ${fmtNum(totalProfitG, 2)} / (${fmtNum(totalProfitG, 2)} + ${fmtNum(CONFIG.halfGold, 1)})` }
  ];

  const rawScore = factors.reduce((s, f) => s + f.pts, 0);
  const penalties = (item.flags || []).map(code => {
    const info = FLAG_INFO[code] || { pts: 0, desc: 'Warn-Hinweis aktiv.' };
    return { code, pts: info.pts > 0 ? Math.round(info.pts * CONFIG.penaltyMult * 10) / 10 : 0, desc: info.desc };
  });
  const totalPenalty = penalties.reduce((s, p) => s + p.pts, 0);
  const score = netProfit <= 0 ? 0 : Math.max(1.0, Math.min(99.0, rawScore - totalPenalty));
  return { mode: 'live', score: Math.round(score * 10) / 10, rawScore, totalPenalty, factors, penalties, isCollecting: false, effQty, totalProfitCopper, buyNow, netProfit };
}

/* === STADT-ZUORDNUNG & METRIKEN FÜR NPC-HANDEL === */
function normalizeZone(z) { return z === 'ah_near' ? 'ah_near' : 'district'; }

function resolveVendorCityInfo(item, cityKey) {
  const cities = item.cities && typeof item.cities === 'object' ? item.cities : null;
  if (!cities) {
    return { available: true, zone: normalizeZone(item.vendor_zone), npc: item.vendor_npc || '', cityLabel: VENDOR_CITIES[cityKey]?.label || 'Allianz', allEntries: [] };
  }
  const orderedKeys = ['sw', 'if', 'dar'].filter(k => cities[k]);
  const allEntries = orderedKeys.map(k => ({
    key: k, label: VENDOR_CITIES[k].label, short: VENDOR_CITIES[k].short,
    zone: normalizeZone(cities[k].zone), npc: cities[k].npc || ''
  }));
  if (cityKey === 'all') {
    const anyAhNear = allEntries.some(e => e.zone === 'ah_near');
    return { available: allEntries.length > 0, zone: anyAhNear ? 'ah_near' : 'district', npc: allEntries.map(e => `${e.short}: ${e.npc}`).join(' · '), cityLabel: allEntries.map(e => e.short).join(' / '), allEntries };
  }
  const hit = cities[cityKey];
  if (!hit) return { available: false, zone: 'district', npc: '', cityLabel: '', allEntries };
  return { available: true, zone: normalizeZone(hit.zone), npc: hit.npc || '', cityLabel: VENDOR_CITIES[cityKey]?.label || cityKey.toUpperCase(), allEntries };
}

function computeVendorMetrics(item) {
  const honored = document.getElementById('vHonored')?.checked ?? true;
  const cityInfo = resolveVendorCityInfo(item, CONFIG.vendorCity);
  const baseCost = item.vendor_cost || item.buy_now || 0;
  const effCost = honored ? Math.max(1, Math.round(baseCost * 0.90)) : baseCost;
  const sellEst = item.target_sell || 0;
  const estDep = item.est_deposit || 0;
  const netProfit = Math.round(sellEst * (1 - AH_CUT) - effCost - estDep);
  const netRoi = effCost > 0 ? Math.round((netProfit / effCost) * 1000) / 10 : 0;
  const dailyQty = item.est_daily_qty || item.rec_qty || 1;
  return {
    ...item, mode: 'vendor', honored, city_available: cityInfo.available,
    active_zone: cityInfo.zone, active_npc: cityInfo.npc, active_city_label: cityInfo.cityLabel,
    all_city_entries: cityInfo.allEntries, eff_cost: effCost, buy_now: effCost,
    net_profit: netProfit, net_roi_pct: netRoi, eff_qty: dailyQty, est_daily_profit: netProfit * dailyQty
  };
}

function saveConfig() { try { localStorage.setItem(STORAGE_KEY, JSON.stringify(CONFIG)); } catch (_) {} }

function loadSavedConfig() {
  try {
    const p = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    if (p && p.weights) {
      CONFIG = {
        presetId: p.presetId || 'balanced',
        weights: {
          roi: Number(p.weights.roi ?? 25), flip: Number(p.weights.flip ?? 20),
          discount: Number(p.weights.discount ?? 25), volume: Number(p.weights.volume ?? 15),
          profit: Number(p.weights.profit ?? 15)
        },
        halfGold: Number(p.halfGold ?? 5.0),
        penaltyMult: Number(p.penaltyMult ?? 1.0),
        maxInvest: Number(p.maxInvest ?? 150),
        chartDays: [1, 3, 7, 14].includes(Number(p.chartDays)) ? Number(p.chartDays) : 14,
        vendorCity: VENDOR_CITIES[p.vendorCity] ? p.vendorCity : 'sw'
      };
    }
  } catch (_) {}
}

function syncSliders() {
  document.getElementById('slWRoi').value = CONFIG.weights.roi;
  document.getElementById('slWFlip').value = CONFIG.weights.flip;
  document.getElementById('slWDiscount').value = CONFIG.weights.discount;
  document.getElementById('slWVolume').value = CONFIG.weights.volume;
  document.getElementById('slWProfit').value = CONFIG.weights.profit;
  document.getElementById('slHalfGold').value = CONFIG.halfGold;
  document.getElementById('slPenaltyMult').value = Math.round(CONFIG.penaltyMult * 100);
  document.getElementById('slMaxInvest').value = CONFIG.maxInvest;

  const nw = getNormalizedWeights();
  const capTxt = CONFIG.maxInvest >= 525 ? 'Unbegrenzt' : `${CONFIG.maxInvest}g`;
  document.getElementById('lblWRoi').textContent = `${fmtNum(nw.roi, 0)} Pkt`;
  document.getElementById('lblWFlip').textContent = `${fmtNum(nw.flip, 0)} Pkt`;
  document.getElementById('lblWDiscount').textContent = `${fmtNum(nw.discount, 0)} Pkt`;
  document.getElementById('lblWVolume').textContent = `${fmtNum(nw.volume, 0)} Pkt`;
  document.getElementById('lblWProfit').textContent = `${fmtNum(nw.profit, 0)} Pkt`;
  document.getElementById('lblHalfGold').textContent = `${fmtNum(CONFIG.halfGold, 1)}g`;
  document.getElementById('lblPenaltyMult').textContent = `${Math.round(CONFIG.penaltyMult * 100)} %`;
  document.getElementById('lblMaxInvest').textContent = capTxt;
  document.getElementById('weightSummary').textContent =
    `ROI ${fmtNum(nw.roi, 0)} · Rabatt ${fmtNum(nw.discount, 0)} · Flip ${fmtNum(nw.flip, 0)} · Vol. ${fmtNum(nw.volume, 0)} · Gewinn ${fmtNum(nw.profit, 0)} | Limit: ${capTxt}`;
}

function renderPresetBar() {
  let html = '<span class="preset-label">Strategie</span>';
  for (const [id, p] of Object.entries(PRESETS)) {
    html += `<button type="button" class="preset-pill ${CONFIG.presetId === id ? 'active' : ''}" onclick="applyPreset('${id}')">${esc(p.label)}</button>`;
  }
  if (CONFIG.presetId === 'custom') html += '<span class="preset-pill custom-tag">Benutzerdefiniert</span>';
  document.getElementById('presetBar').innerHTML = html;
  document.getElementById('presetDesc').textContent = PRESETS[CONFIG.presetId]
    ? PRESETS[CONFIG.presetId].desc
    : 'Eigene Gewichtung über die Score-Regler aktiv.';
}

function renderVendorCityBar() {
  const bar = document.getElementById('vendorCityBar');
  const desc = document.getElementById('vendorCityDesc');
  if (!bar) return;
  let html = '<span class="preset-label">Standort</span>';
  for (const [id, c] of Object.entries(VENDOR_CITIES)) {
    html += `<button type="button" class="preset-pill ${CONFIG.vendorCity === id ? 'active' : ''}" onclick="setVendorCity('${id}')">${esc(c.label)}</button>`;
  }
  bar.innerHTML = html;
  if (desc) desc.textContent = VENDOR_CITIES[CONFIG.vendorCity]?.desc || '';
}

function setVendorCity(cityId) {
  if (!VENDOR_CITIES[cityId]) return;
  CONFIG.vendorCity = cityId;
  saveConfig();
  renderVendorCityBar();
  renderVendor();
}

function applyPreset(id) {
  const p = PRESETS[id];
  if (!p) return;
  CONFIG = { ...CONFIG, presetId: id, weights: { ...p.weights }, halfGold: p.halfGold, penaltyMult: p.penaltyMult, maxInvest: p.maxInvest };
  const f = p.filters;
  const sel = document.getElementById('fClass');
  if ([...sel.options].some(o => o.value === f.cat)) sel.value = f.cat;
  document.getElementById('fScore').value = f.minScore;
  document.getElementById('fMinProfit').value = f.minProfit;
  document.getElementById('fFlip').value = f.minFlip;
  document.getElementById('fMaxGold').value = f.maxGold;
  document.getElementById('fHideBait').checked = f.hideBait;
  document.getElementById('fSafeOnly').checked = f.safeOnly;
  saveConfig(); renderPresetBar(); syncSliders(); render();
}

function onSliderChange() {
  CONFIG.presetId = 'custom';
  CONFIG.weights.roi = Number(document.getElementById('slWRoi').value);
  CONFIG.weights.flip = Number(document.getElementById('slWFlip').value);
  CONFIG.weights.discount = Number(document.getElementById('slWDiscount').value);
  CONFIG.weights.volume = Number(document.getElementById('slWVolume').value);
  CONFIG.weights.profit = Number(document.getElementById('slWProfit').value);
  CONFIG.halfGold = Number(document.getElementById('slHalfGold').value);
  CONFIG.penaltyMult = Number(document.getElementById('slPenaltyMult').value) / 100;
  CONFIG.maxInvest = Number(document.getElementById('slMaxInvest').value);
  saveConfig(); renderPresetBar(); syncSliders(); render();
}

function toggleTuningDrawer() {
  const open = document.getElementById('tuningDrawer').classList.toggle('open');
  document.getElementById('toggleTuningBtn').textContent = open ? 'Score-Logik ausblenden ▴' : 'Score-Logik anpassen ▾';
}

function setChartDays(days) {
  CONFIG.chartDays = days;
  saveConfig();
  if (CURRENT_DETAIL_ITEM) renderDetail(CURRENT_DETAIL_ITEM);
}

function switchTab(tab) {
  ACTIVE_TAB = tab;
  document.getElementById('viewCycles').classList.toggle('hidden', tab !== 'cycles');
  document.getElementById('viewFlips').classList.toggle('hidden', tab !== 'flips');
  document.getElementById('viewVendor').classList.toggle('hidden', tab !== 'vendor');
  document.getElementById('viewMarket').classList.toggle('hidden', tab !== 'market');
  document.getElementById('tabBtnCycles').classList.toggle('active', tab === 'cycles');
  document.getElementById('tabBtnFlips').classList.toggle('active', tab === 'flips');
  document.getElementById('tabBtnVendor').classList.toggle('active', tab === 'vendor');
  document.getElementById('tabBtnMarket').classList.toggle('active', tab === 'market');
  if (tab === 'cycles') renderCycles();
  else if (tab === 'flips') render();
  else if (tab === 'vendor') renderVendor();
}

function populateCategories(selId, items, defaultVal = '') {
  const sel = document.getElementById(selId);
  if (!sel) return;
  const prev = sel.dataset.init ? sel.value : defaultVal;
  sel.dataset.init = '1';
  const classes = [...new Set(items.map(x => x.item_class).filter(Boolean))].sort();
  sel.innerHTML = '<option value="__CONSUMABLES_CRAFT__">Verbrauchsgüter & Handwerk</option><option value="">Alle Kategorien</option>' +
    classes.map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
  if (prev === '' || prev === '__CONSUMABLES_CRAFT__' || classes.includes(prev)) sel.value = prev;
  else sel.value = defaultVal;
}

async function loadData() {
  try {
    const res = await fetch('./flips_export.json?t=' + Date.now());
    if (!res.ok) throw new Error('HTTP ' + res.status);
    DATA = await res.json();
    const blizzTs = DATA.blizzard_utc || DATA.updated_utc || 0;
    const blizzDt = new Date(blizzTs * 1000).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
    document.getElementById('metaLine').textContent =
      `${DATA.market || 'WoW: Forever'} · Blizzard-Daten: ${blizzDt} Uhr (${fmtAgeMinutes(blizzTs)}) · ${Number(DATA.total_listings || 0).toLocaleString('de-DE')} Auktionen`;
    const tracked = DATA.total_items_tracked ? ` · ${Number(DATA.total_items_tracked).toLocaleString('de-DE')} Items` : '';
    document.getElementById('kHistory').textContent = `${DATA.snapshots || 0} Scans (${DATA.hours_span || 0}h)${tracked}`;
    if (DATA.total_items_tracked) {
      document.getElementById('tabCountMarket').textContent = Number(DATA.total_items_tracked).toLocaleString('de-DE');
    }

    const banner = document.getElementById('statusBanner');
    if (DATA.status === 'collecting' || (DATA.snapshots || 0) < 24) {
      banner.style.display = 'block';
      banner.textContent = DATA.status === 'collecting'
        ? 'Startphase: Sobald zwei unterschiedliche Stundenscans vorliegen, werden Verkaufsraten und Flip-Scores berechnet.'
        : `Datenbasis im Aufbau (${DATA.snapshots} Scans / ${DATA.hours_span}h): Wochentags-Muster stabilisieren sich über die ersten 7 Tage.`;
    } else {
      banner.style.display = 'none';
    }

    populateCategories('cClass', DATA.cyclic_flips || [], '__CONSUMABLES_CRAFT__');
    populateCategories('fClass', DATA.flips || [], '');

    const profVendor = (DATA.vendor_flips || []).map(computeVendorMetrics).filter(x => x.city_available && x.net_profit > 0).length;
    document.getElementById('tabCountVendor').textContent = profVendor;
    document.getElementById('tabCountFlips').textContent = getFiltered().length;

    if (ACTIVE_TAB === 'cycles') renderCycles();
    else if (ACTIVE_TAB === 'flips') render();
    else if (ACTIVE_TAB === 'vendor') renderVendor();
    else renderCycles();
  } catch (err) {
    document.getElementById('metaLine').textContent = `flips_export.json konnte nicht geladen werden (${err.message}).`;
  }
}

/* === TAB 1: PROGNOSTISCHE ZYKLUS-WATCHLIST === */
function cycleStatusInfo(x) {
  const d = Number(x.dist_pct ?? 999);
  if (d <= 5.0) return { cls: 'st-now', label: 'JETZT!', tier: 0 };
  if (d <= 15.0) return { cls: 'st-near', label: `Nah (+${Math.round(d)}%)`, tier: 1 };
  return { cls: 'st-wait', label: `+${Math.round(d)}%`, tier: 2 };
}

function getFilteredCycles() {
  const raw = DATA && Array.isArray(DATA.cyclic_flips) ? DATA.cyclic_flips : [];
  const q = document.getElementById('cSearch').value.trim().toLowerCase();
  const cat = document.getElementById('cClass').value;
  const status = document.getElementById('cStatus').value;
  const minScore = Number(document.getElementById('cMinScore').value) || 0;
  const minPackG = Number(document.getElementById('cMinPackProfit').value) || 0;
  const minCycles = Number(document.getElementById('cMinCycles').value) || 1;
  const safeOnly = document.getElementById('cSafeOnly').checked;
  const sortKey = document.getElementById('cSort').value;

  return raw.map(x => {
    const item = { ...x, mode: 'cycle' };
    const calc = computeCycleScore(item);
    return { ...item, live_score: calc.score, eff_qty: calc.effQty, pack_profit: calc.totalProfitCopper, _calc: calc };
  }).filter(x => {
    if (q && !x.name.toLowerCase().includes(q) && !String(x.item_id).includes(q)) return false;
    if (cat === '__CONSUMABLES_CRAFT__' ? !isConsumableOrCraft(x.item_class) : (cat && x.item_class !== cat)) return false;
    if (status === 'now' && x.dist_pct > 5.0) return false;
    if (status === 'near' && x.dist_pct > 15.0) return false;
    if (x.live_score < minScore || (x.pack_profit / 10000) < minPackG || (x.cycles_raw || 0) < minCycles) return false;
    if (safeOnly && (x.flags || []).length > 0) return false;
    return true;
  }).sort((a, b) => {
    if (sortKey === 'ready_score') {
      const ta = cycleStatusInfo(a).tier;
      const tb = cycleStatusInfo(b).tier;
      if (ta !== tb) return ta - tb;
      return b.live_score - a.live_score;
    }
    if (sortKey === 'dist_asc') return a.dist_pct - b.dist_pct;
    if (sortKey === 'total_profit') return b.pack_profit - a.pack_profit;
    if (sortKey === 'cycles_eff') return (b.cycles_eff || 0) - (a.cycles_eff || 0);
    if (sortKey === 'score') return b.live_score - a.live_score;
    return (b[sortKey] || 0) - (a[sortKey] || 0);
  });
}

function renderCycles() {
  const list = getFilteredCycles();
  document.getElementById('tabCountCycles').textContent = list.length;

  const readyNow = list.filter(x => x.dist_pct <= 5.0).length;
  if (ACTIVE_TAB === 'cycles') {
    document.getElementById('kCountLbl').textContent = 'Watchlist-Items';
    document.getElementById('kTopLbl').textContent = 'Sofort kaufbar (≤ +5 %)';
    document.getElementById('kAvgLbl').textContent = 'Ø Zyklus-ROI';
    document.getElementById('kCount').textContent = list.length;
    document.getElementById('kTopScore').textContent = `${readyNow} bereit`;
    const avgRoi = list.length ? list.reduce((s, x) => s + x.net_roi_pct, 0) / list.length : 0;
    document.getElementById('kAvgRoi').textContent = list.length ? `${avgRoi.toFixed(1)} %` : '-';
  }

  const tbody = document.getElementById('cyclesTbody');
  if (!DATA || !Array.isArray(DATA.cyclic_flips)) {
    tbody.innerHTML = '<tr><td colspan="8" style="color:var(--muted);text-align:center;padding:24px">Zyklus-Daten noch nicht vorhanden — bitte Workflow einmal ausführen.</td></tr>';
    return;
  }
  if (!list.length) {
    tbody.innerHTML = '<tr><td colspan="8" style="color:var(--muted);text-align:center;padding:24px">Keine Watchlist-Items passen zu den aktuellen Filtern.</td></tr>';
    return;
  }

  document.getElementById('cyclesListInfo').textContent =
    `${list.length} Zyklus-Items (${readyNow} sofort in der Kaufzone ≤ +5 %). Zeile anklicken für Orderbuch & 2h/8h/24h-Kaution.`;

  if (!SELECTED_CYCLE_ID || !list.some(x => x.item_id === SELECTED_CYCLE_ID)) SELECTED_CYCLE_ID = list[0].item_id;

  tbody.innerHTML = list.map(x => {
    const flagsHtml = (x.flags || []).map(f => `<span class="flag">${esc(f)}</span>`).join('');
    const st = cycleStatusInfo(x);
    const availTxt = x.live_avail_qty > 0 ? ` (${x.live_avail_qty} Stk)` : '';
    return `
      <tr class="${x.item_id === SELECTED_CYCLE_ID ? 'active' : ''}" onclick="selectCycleItem(${x.item_id})">
        <td class="col-score">
          <button type="button" class="badge ${scoreClass(x.live_score)}" onclick="openCycleScoreModalById(${x.item_id}, event)">
            ${x.live_score.toFixed(0)} <span class="badge-info">?</span>
          </button>
        </td>
        <td class="col-item">
          <div class="item-cell">${iconHtml(x, false)}<div class="item-name-wrap">
            <div class="item-name-line"><span class="q-${esc(x.quality)}">${esc(x.name)}</span>${flagsHtml}</div>
            ${x.item_class ? `<span class="item-cat">${esc(x.item_class)}</span>` : ''}
          </div></div>
        </td>
        <td class="col-metric" data-label="Status / Real-Ø-EK">
          <span class="status-pill ${st.cls}">${st.label}</span>
          <span class="subval">Ø ${fmtGoldPlain(x.cur_buy)}${availTxt}</span>
        </td>
        <td class="num col-metric" data-label="Ziel-Kauf">${fmtGoldHtml(x.target_buy)}</td>
        <td class="num col-metric" data-label="Ziel-VK">${fmtGoldHtml(x.target_sell)}</td>
        <td class="num col-metric" data-label="Paketgewinn" style="color:var(--green)">
          ${fmtGoldHtml(x.pack_profit)}<span class="subval">×${x.eff_qty} (${x.net_roi_pct.toFixed(1)}%)</span>
        </td>
        <td class="num col-metric-sm" data-label="Zyklen">
          ${x.cycles_raw}×<span class="subval">7T-Gew: ${fmtNum(x.cycles_eff, 1)}</span>
        </td>
        <td class="win-cell col-metric-sm" data-label="Kauf / VK">
          <span class="win-k">K: ${esc(x.best_buy_window)}</span><br /><span class="win-v">V: ${esc(x.best_sell_window)}</span>
        </td>
      </tr>`;
  }).join('');

  if (ACTIVE_TAB === 'cycles') renderDetail(list.find(x => x.item_id === SELECTED_CYCLE_ID));
}

function selectCycleItem(id) { SELECTED_CYCLE_ID = id; renderCycles(); }

/* === TAB 2: KRASSE DEALS (STRENG VERSCHÄRFTE LIVE-SIGNALE) === */
function getFiltered() {
  if (!DATA || !DATA.flips) return [];
  const q = document.getElementById('fSearch').value.trim().toLowerCase();
  const cat = document.getElementById('fClass').value;
  const minScore = Number(document.getElementById('fScore').value) || 0;
  const minProfitRaw = document.getElementById('fMinProfit').value;
  const minProfitC = minProfitRaw !== '' ? Number(minProfitRaw) * 10000 : 0;
  const minFlip = Number(document.getElementById('fFlip').value) || 0;
  const maxGoldRaw = document.getElementById('fMaxGold').value;
  const maxUnitC = maxGoldRaw !== '' ? Number(maxGoldRaw) * 10000 : Infinity;
  const hideBait = document.getElementById('fHideBait').checked;
  const safeOnly = document.getElementById('fSafeOnly').checked;
  const sortKey = document.getElementById('fSort').value;

  return DATA.flips.map(x => {
    const baseItem = { ...x, mode: 'live' };
    const sim = simulateLiveOrderBook(baseItem);
    const calc = computeItemScore(baseItem, sim);
    return {
      ...baseItem, buy_now: sim.avgBuy, max_buy: sim.maxBuy, net_profit: sim.netProfit,
      net_roi_pct: sim.netRoi, bottom_qty: sim.totalAvail, eff_qty: sim.bought,
      live_score: calc.score, _book: sim, _calc: calc
    };
  }).filter(x => {
    if (!x._book.canAfford || x.eff_qty <= 0 || x.net_profit <= 0) return false;
    if (q && !x.name.toLowerCase().includes(q) && !String(x.item_id).includes(q)) return false;
    if (cat === '__CONSUMABLES_CRAFT__' ? !isConsumableOrCraft(x.item_class) : (cat && x.item_class !== cat)) return false;
    if (x.live_score < minScore || x.net_profit < minProfitC || x.flip_rate_pct < minFlip) return false;
    if (x.buy_now > maxUnitC) return false;
    if (hideBait && (x.flags || []).includes('BAIT')) return false;
    if (safeOnly && (x.flags || []).length > 0) return false;
    return true;
  }).sort((a, b) => {
    if (sortKey === 'score') return b.live_score - a.live_score;
    if (sortKey === 'total_profit') return (b.net_profit * b.eff_qty) - (a.net_profit * a.eff_qty);
    return (b[sortKey] || 0) - (a[sortKey] || 0);
  });
}

function render() {
  const list = getFiltered();
  document.getElementById('tabCountFlips').textContent = list.length;

  if (ACTIVE_TAB === 'flips') {
    document.getElementById('kCountLbl').textContent = 'Krasse Deals (aktiv)';
    document.getElementById('kTopLbl').textContent = 'Bester Deal-Score';
    document.getElementById('kAvgLbl').textContent = 'Ø Netto-ROI (VWAP)';
    document.getElementById('kCount').textContent = list.length;
    document.getElementById('kTopScore').textContent = list.length ? list[0].live_score.toFixed(1) : '-';
    const avgRoi = list.length ? list.reduce((s, x) => s + x.net_roi_pct, 0) / list.length : 0;
    document.getElementById('kAvgRoi').textContent = list.length ? `${avgRoi.toFixed(1)} %` : '-';
  }

  const tbody = document.getElementById('tbody');
  if (!list.length) {
    tbody.innerHTML = '<tr><td colspan="8" style="color:var(--muted);text-align:center;padding:24px">Aktuell keine Extrem-Deals (≥ 20 % ROI & ≥ 20 % Rabatt). Schau in die Zyklus-Watchlist!</td></tr>';
    return;
  }
  if (!SELECTED_ID || !list.some(x => x.item_id === SELECTED_ID)) SELECTED_ID = list[0].item_id;

  tbody.innerHTML = list.map(x => {
    const flagsHtml = (x.flags || []).map(f => `<span class="flag">${esc(f)}</span>`).join('');
    const tot = x.net_profit * x.eff_qty;
    const maxHint = x.max_buy && x.max_buy > x.buy_now
      ? `bis ${fmtGoldPlain(x.max_buy)}`
      : `${x.bottom_qty || x.eff_qty} Stk im Buch`;
    return `
      <tr class="${x.item_id === SELECTED_ID ? 'active' : ''}" onclick="selectItem(${x.item_id})">
        <td class="col-score">
          <button type="button" class="badge ${scoreClass(x.live_score)}" onclick="openScoreModalById(${x.item_id}, event)">
            ${x.live_score.toFixed(0)} <span class="badge-info">?</span>
          </button>
        </td>
        <td class="col-item">
          <div class="item-cell">${iconHtml(x, false)}<div class="item-name-wrap">
            <div class="item-name-line"><span class="q-${esc(x.quality)}">${esc(x.name)}</span>${flagsHtml}</div>
            ${x.item_class ? `<span class="item-cat">${esc(x.item_class)}</span>` : ''}
          </div></div>
        </td>
        <td class="num col-metric" data-label="Ø-EK (bis Max)">
          ${fmtGoldHtml(x.buy_now)}<span class="subval">${maxHint}</span>
        </td>
        <td class="num col-metric" data-label="Ziel-VK">${fmtGoldHtml(x.target_sell)}</td>
        <td class="num col-metric" data-label="Netto / Stk" style="color:var(--green)">
          ${fmtGoldHtml(x.net_profit)}<span class="subval">×${x.eff_qty}: +${fmtGoldPlain(tot)}</span>
        </td>
        <td class="num col-metric-sm" data-label="ROI">${x.net_roi_pct.toFixed(1)}%</td>
        <td class="num col-metric-sm" data-label="Flip / Tag">${x.flip_rate_pct.toFixed(0)}%<span class="subval">~${x.daily_sold_est}/Tag</span></td>
        <td class="win-cell col-metric-sm" data-label="Kauf / VK">
          <span class="win-k">K: ${esc(x.best_buy_window)}</span><br /><span class="win-v">V: ${esc(x.best_sell_window)}</span>
        </td>
      </tr>`;
  }).join('');

  if (ACTIVE_TAB === 'flips') renderDetail(list.find(x => x.item_id === SELECTED_ID));
}

function selectItem(id) { SELECTED_ID = id; render(); }

/* === TAB 3: NPC-HANDEL === */
function getFilteredVendor() {
  const raw = DATA && Array.isArray(DATA.vendor_flips) ? DATA.vendor_flips : [];
  const q = document.getElementById('vSearch').value.trim().toLowerCase();
  const zone = document.getElementById('vZone').value;
  const minSold = Number(document.getElementById('vMinSold').value) || 0;
  const profitOnly = document.getElementById('vProfitOnly').checked;
  const sortKey = document.getElementById('vSort').value;

  return raw.map(computeVendorMetrics).filter(x => {
    if (!x.city_available) return false;
    if (q && !x.name.toLowerCase().includes(q) && !String(x.item_id).includes(q) && !(x.active_npc || '').toLowerCase().includes(q)) return false;
    if (zone && x.active_zone !== zone) return false;
    if ((x.daily_sold_est || 0) < minSold) return false;
    if (profitOnly && x.net_profit <= 0) return false;
    return true;
  }).sort((a, b) => {
    if (sortKey === 'daily_profit') return b.est_daily_profit - a.est_daily_profit;
    if (sortKey === 'vendor_cost') return a.eff_cost - b.eff_cost;
    return (b[sortKey] || 0) - (a[sortKey] || 0);
  });
}

function renderVendor() {
  const list = getFilteredVendor();
  const allProf = (DATA?.vendor_flips || []).map(computeVendorMetrics).filter(x => x.city_available && x.net_profit > 0).length;
  document.getElementById('tabCountVendor').textContent = allProf;
  const cityLabel = VENDOR_CITIES[CONFIG.vendorCity]?.label || 'Allianz';

  if (ACTIVE_TAB === 'vendor') {
    document.getElementById('kCountLbl').textContent = `NPC-Treffer (${cityLabel})`;
    document.getElementById('kTopLbl').textContent = 'Bester pot. Tagesgewinn';
    document.getElementById('kAvgLbl').textContent = 'Ø NPC-ROI (gefiltert)';
    document.getElementById('kCount').textContent = list.length;
    const topDaily = list.length ? Math.max(...list.map(x => x.est_daily_profit)) : 0;
    document.getElementById('kTopScore').textContent = list.length ? fmtGoldPlain(topDaily) : '-';
    const avgRoi = list.length ? list.reduce((s, x) => s + x.net_roi_pct, 0) / list.length : 0;
    document.getElementById('kAvgRoi').textContent = list.length ? `${avgRoi.toFixed(0)} %` : '-';
  }

  const tbody = document.getElementById('vendorTbody');
  if (!DATA || !Array.isArray(DATA.vendor_flips)) {
    tbody.innerHTML = '<tr><td colspan="8" style="color:var(--muted);text-align:center;padding:24px">NPC-Daten noch nicht vorhanden — bitte Workflow einmal ausführen.</td></tr>';
    return;
  }
  if (!list.length) {
    tbody.innerHTML = `<tr><td colspan="8" style="color:var(--muted);text-align:center;padding:24px">Keine NPC-Items in ${esc(cityLabel)} passen zu den aktuellen Filtern.</td></tr>`;
    return;
  }

  const ahNearCnt = list.filter(x => x.active_zone === 'ah_near').length;
  document.getElementById('vendorListInfo').textContent =
    `${cityLabel}: ${list.length} NPC-Items (${ahNearCnt} direkt am AH). Zeile anklicken für Konkurrenz-Orderbuch & Chart.`;

  if (!SELECTED_VENDOR_ID || !list.some(x => x.item_id === SELECTED_VENDOR_ID)) SELECTED_VENDOR_ID = list[0].item_id;

  tbody.innerHTML = list.map(x => {
    const zoneTag = x.active_zone === 'ah_near'
      ? '<span class="status-pill st-ah">AH-NAH</span>'
      : '<span class="status-pill st-city">VIERTEL</span>';
    const emptyTag = x.out_of_stock ? '<span class="status-pill st-empty">LEER</span>' : '';
    const ahRefTxt = x.out_of_stock ? 'AH leer (Hist.)' : `Min: ${fmtGoldPlain(x.cur_min)}`;
    return `
      <tr class="${x.item_id === SELECTED_VENDOR_ID ? 'active' : ''}" onclick="selectVendorItem(${x.item_id})">
        <td class="col-score">${zoneTag}${emptyTag}</td>
        <td class="col-item">
          <div class="item-cell">${iconHtml(x, false)}<div class="item-name-wrap">
            <div class="item-name-line"><span class="q-${esc(x.quality)}">${esc(x.name)}</span></div>
            <span class="item-cat">${esc(x.active_npc || '')}</span>
          </div></div>
        </td>
        <td class="num col-metric" data-label="NPC-EK">
          ${fmtGoldHtml(x.eff_cost)}<span class="subval">${x.honored ? 'inkl. -10% Ruf' : 'Neutral'}</span>
        </td>
        <td class="num col-metric" data-label="AH-VK">
          ${fmtGoldHtml(x.target_sell)}<span class="subval">${ahRefTxt}</span>
        </td>
        <td class="num col-metric" data-label="Netto / Stk" style="color:${x.net_profit > 0 ? 'var(--green)' : 'var(--red)'}">
          ${fmtGoldHtml(x.net_profit)}
        </td>
        <td class="num col-metric-sm" data-label="ROI">${x.net_roi_pct.toFixed(0)}%</td>
        <td class="num col-metric" data-label="Pot. Tagesgewinn" style="color:${x.est_daily_profit > 0 ? 'var(--gold)' : 'var(--red)'}">
          ${fmtGoldHtml(x.est_daily_profit)}<span class="subval">~${x.eff_qty} Stk (${x.daily_sold_est}/Tag)</span>
        </td>
        <td class="num col-metric-sm" data-label="AH-Bestand">
          ${x.out_of_stock ? '<strong style="color:var(--gold)">0 Stk</strong>' : `${x.cur_qty} Stk`}
          <span class="subval">${x.listing_count || 0} Ang.</span>
        </td>
      </tr>`;
  }).join('');

  if (ACTIVE_TAB === 'vendor') renderDetail(list.find(x => x.item_id === SELECTED_VENDOR_ID));
}

function selectVendorItem(id) { SELECTED_VENDOR_ID = id; renderVendor(); }

/* === TAB 4: KOMPLETTER MARKT (SQL.JS LIVE-DB) === */
function loadScriptOnce(src) {
  return new Promise((resolve, reject) => {
    if (window.initSqlJs) return resolve();
    const s = document.createElement('script');
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error('SQL.js CDN nicht erreichbar'));
    document.head.appendChild(s);
  });
}

async function initFullMarketDb() {
  if (MARKET_DB || MARKET_LOADING) return;
  MARKET_LOADING = true;
  const btn = document.getElementById('loadMarketBtn');
  const st = document.getElementById('marketLoadStatus');
  btn.disabled = true;
  try {
    st.textContent = '1/3 Lade SQLite-Engine...';
    await loadScriptOnce('https://cdnjs.cloudflare.com/ajax/libs/sql.js/1.10.3/sql-wasm.js');
    const SQL = await window.initSqlJs({ locateFile: f => 'https://cdnjs.cloudflare.com/ajax/libs/sql.js/1.10.3/' + f });

    st.textContent = '2/3 Lade 14-Tage-Datenbank (wow_forever.db.gz)...';
    const res = await fetch('./wow_forever.db.gz?t=' + Date.now());
    if (!res.ok) throw new Error('wow_forever.db.gz nicht gefunden (HTTP ' + res.status + ')');
    const rawU8 = new Uint8Array(await res.arrayBuffer());
    let dbBytes = rawU8;
    if (rawU8.length >= 2 && rawU8[0] === 0x1f && rawU8[1] === 0x8b) {
      if (typeof DecompressionStream === 'undefined') throw new Error('Browser unterstützt kein gzip-DecompressionStream.');
      const ds = new DecompressionStream('gzip');
      dbBytes = new Uint8Array(await new Response(new Response(rawU8).body.pipeThrough(ds)).arrayBuffer());
    }

    st.textContent = '3/3 Erstelle Suchindex...';
    MARKET_DB = new SQL.Database(dbBytes);
    const snapRes = MARKET_DB.exec('SELECT id,ts_utc,weekday,hour,COALESCE(sales_version,1),COALESCE(sales_gap_ok,1),COALESCE(delta_sec,0) FROM snapshots ORDER BY ts_utc ASC');
    const snaps = snapRes.length ? snapRes[0].values : [];
    if (!snaps.length) throw new Error('Keine Snapshots in der Datenbank.');

    const snapMap = new Map(), v3Ids = new Set(), v2Ids = new Set(), v1Snaps = [], v1Ids = new Set();
    let v3Hours = 0, v2Hours = 0;
    for (const s of snaps) {
      snapMap.set(s[0], { id: s[0], ts: s[1], wd: s[2], hr: s[3], ver: s[4], gapOk: s[5], dSec: s[6] });
      if (s[4] >= 3 && s[5] === 1 && s[6] > 0) { v3Ids.add(s[0]); v3Hours += s[6] / 3600; }
      else if (s[4] === 2 && s[5] === 1 && s[6] > 0) { v2Ids.add(s[0]); v2Hours += s[6] / 3600; }
      else if (s[4] < 2) { v1Snaps.push(s); v1Ids.add(s[0]); }
    }
    const latest = snaps[snaps.length - 1];
    const hoursSpan = snaps.length > 1 ? Math.max(1, (latest[1] - snaps[0][1]) / 3600) : 0;
    const v1Hours = v1Snaps.length >= 2 ? Math.max(1, (v1Snaps[v1Snaps.length - 1][1] - v1Snaps[0][1]) / 3600) : 0;
    const snapsIn48 = snaps.filter(s => s[1] >= latest[1] - 48 * 3600).length;
    MARKET_CTX = { latestId: latest[0], latestTs: latest[1], hoursSpan, snapMap, v3Ids, v3Hours, v2Ids, v2Hours, v1Ids, v1Hours, snapsIn48 };

    const flipIds = new Set((DATA?.flips || []).map(x => x.item_id));
    const cycleIds = new Set((DATA?.cyclic_flips || []).map(x => x.item_id));
    const vendorIds = new Set((DATA?.vendor_flips || []).map(x => x.item_id));
    const itemRes = MARKET_DB.exec(
      `SELECT s.item_id,s.min_unit,s.p10_unit,COALESCE(s.p25_unit,0),s.median_unit,s.total_qty,s.listing_count,COALESCE(s.bottom_qty,0),` +
      `COALESCE(m.name,'Item #'||s.item_id),COALESCE(m.sell_price,0),COALESCE(m.quality,'COMMON'),COALESCE(m.item_class,''),COALESCE(m.icon_url,'') ` +
      `FROM item_stats s LEFT JOIN item_meta m ON m.item_id=s.item_id WHERE s.snapshot_id=${latest[0]}`
    );
    const rows = itemRes.length ? itemRes[0].values : [];
    MARKET_ITEMS = rows.map(r => ({
      item_id: r[0], min_unit: r[1], p10_unit: r[2], p25_unit: r[3], median_unit: r[4],
      total_qty: r[5], listing_count: r[6], bottom_qty: r[7], name: r[8], sell_price: r[9],
      quality: r[10], item_class: r[11], icon_url: r[12] === 'NONE' ? '' : r[12],
      is_flip: flipIds.has(r[0]), is_cycle: cycleIds.has(r[0]), is_vendor: vendorIds.has(r[0])
    }));

    const namedCount = MARKET_ITEMS.filter(x => !x.name.startsWith('Item #')).length;
    document.getElementById('marketMetaPill').textContent =
      `${MARKET_ITEMS.length.toLocaleString('de-DE')} Items (${namedCount.toLocaleString('de-DE')} benannt)`;
    document.getElementById('tabCountMarket').textContent = MARKET_ITEMS.length.toLocaleString('de-DE');
    populateCategories('mClass', MARKET_ITEMS, '');
    document.getElementById('marketInitCard').classList.add('hidden');
    document.getElementById('marketReadyWrap').classList.remove('hidden');
    renderMarketTable();
  } catch (err) {
    st.textContent = 'Fehler beim Laden: ' + err.message;
    btn.disabled = false;
  } finally {
    MARKET_LOADING = false;
  }
}

function renderMarketTable() {
  if (!MARKET_ITEMS.length) return;
  const q = document.getElementById('mSearch').value.trim().toLowerCase();
  const cat = document.getElementById('mClass').value;
  const sort = document.getElementById('mSort').value;

  const filtered = MARKET_ITEMS.filter(x => {
    if (q && !x.name.toLowerCase().includes(q) && !String(x.item_id).includes(q)) return false;
    if (cat === '__CONSUMABLES_CRAFT__' ? !isConsumableOrCraft(x.item_class) : (cat && x.item_class !== cat)) return false;
    return true;
  }).sort((a, b) => {
    if (sort === 'total_qty') return b.total_qty - a.total_qty;
    if (sort === 'min_unit_asc') return a.min_unit - b.min_unit;
    if (sort === 'min_unit_desc') return b.min_unit - a.min_unit;
    if (sort === 'name') return a.name.localeCompare(b.name, 'de');
    return b.listing_count - a.listing_count;
  });

  const shown = filtered.slice(0, 150);
  document.getElementById('marketListInfo').textContent =
    `Zeige ${shown.length} von ${filtered.length.toLocaleString('de-DE')} passenden Items.`;
  const tb = document.getElementById('marketTbody');
  if (!shown.length) {
    tb.innerHTML = '<tr><td colspan="7" style="color:var(--muted);text-align:center;padding:24px">Kein Item gefunden.</td></tr>';
    return;
  }

  tb.innerHTML = shown.map(x => {
    const tag = x.is_cycle
      ? '<span class="status-pill st-near">ZYKLUS</span>'
      : x.is_flip
      ? '<span class="flag flag-tip" style="margin:0">DEAL</span>'
      : x.is_vendor
      ? '<span class="status-pill st-ah">NPC</span>'
      : `<span class="sub">#${x.item_id}</span>`;
    return `
      <tr class="${x.item_id === SELECTED_MARKET_ID ? 'active' : ''}" onclick="selectMarketItem(${x.item_id})">
        <td class="col-score">${tag}</td>
        <td class="col-item">
          <div class="item-cell">${iconHtml(x, false)}<div class="item-name-wrap">
            <div class="item-name-line"><span class="q-${esc(x.quality)}">${esc(x.name)}</span></div>
            <span class="item-cat">${esc(x.item_class || 'ID #' + x.item_id)}</span>
          </div></div>
        </td>
        <td class="num col-metric" data-label="Min-Preis">${fmtGoldHtml(x.min_unit)}</td>
        <td class="num col-metric" data-label="P10 / Markt">${fmtGoldHtml(calcRef(x.p10_unit, x.p25_unit, x.listing_count))}</td>
        <td class="num col-metric-sm" data-label="Median">${fmtGoldHtml(x.median_unit)}</td>
        <td class="num col-metric-sm" data-label="Bestand">${x.total_qty.toLocaleString('de-DE')}</td>
        <td class="num col-metric-sm" data-label="Angebote">${x.listing_count}</td>
      </tr>`;
  }).join('');
}

function selectMarketItem(itemId) {
  SELECTED_MARKET_ID = itemId;
  renderMarketTable();
  const analyzed = analyzeMarketItemFromDb(itemId);
  if (analyzed) {
    renderDetail(analyzed);
    document.getElementById('detailSection').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
}

function analyzeMarketItemFromDb(itemId) {
  const inCycles = (DATA?.cyclic_flips || []).find(x => x.item_id === itemId);
  if (inCycles) {
    const item = { ...inCycles, mode: 'cycle' };
    const calc = computeCycleScore(item);
    return { ...item, live_score: calc.score, eff_qty: calc.effQty, _calc: calc, reject_reasons: [] };
  }
  const inFlips = (DATA?.flips || []).find(x => x.item_id === itemId);
  if (inFlips) {
    const baseItem = { ...inFlips, mode: 'live' };
    const sim = simulateLiveOrderBook(baseItem);
    const calc = computeItemScore(baseItem, sim);
    return {
      ...baseItem, buy_now: sim.avgBuy, max_buy: sim.maxBuy, net_profit: sim.netProfit,
      net_roi_pct: sim.netRoi, bottom_qty: sim.totalAvail, eff_qty: sim.bought,
      live_score: calc.score, _book: sim, _calc: calc, reject_reasons: []
    };
  }
  if (!MARKET_DB || !MARKET_CTX) return null;
  const metaItem = MARKET_ITEMS.find(x => x.item_id === itemId);
  if (!metaItem) return null;

  const qRes = MARKET_DB.exec(
    `SELECT snapshot_id,min_unit,p10_unit,COALESCE(p25_unit,0),median_unit,total_qty,listing_count,est_sold_since_prev,COALESCE(bottom_qty,0),COALESCE(has_random_suffix,0) FROM item_stats WHERE item_id=${Number(itemId)}`
  );
  const raw = qRes.length ? qRes[0].values : [];
  const h = raw.map(r => ({
    snap: MARKET_CTX.snapMap.get(r[0]), sid: r[0], min: r[1], p10: r[2], p25: r[3],
    med: r[4], qty: r[5], cnt: r[6], sold: r[7], bq: r[8], suf: r[9]
  })).filter(x => x.snap).sort((a, b) => a.snap.ts - b.snap.ts);
  if (!h.length) return null;

  const bookRes = MARKET_DB.exec(
    `SELECT unit_price, SUM(quantity) FROM raw_last_snapshot WHERE item_id=${Number(itemId)} AND unit_price>0 GROUP BY unit_price ORDER BY unit_price ASC LIMIT 12`
  );
  const liveBook = bookRes.length ? bookRes[0].values.map(r => [r[0], r[1]]) : [];

  const cur = h[h.length - 1];
  const latestTs = MARKET_CTX.latestTs;
  const c72 = latestTs - 72 * 3600;
  const flags = [], reasons = [];

  if (cur.qty < 4) reasons.push(`Nur ${cur.qty} Stück im AH (Mindestbestand: 4).`);
  const isBait = cur.min < cur.p10 * 0.65 && cur.cnt >= 4;
  if (isBait) flags.push('BAIT');
  const buy = isBait ? cur.p10 : cur.min;
  if (cur.suf === 1 || h.some(x => x.suf === 1)) flags.push('SUFFIX_GEAR');

  const avgCnt = h.reduce((s, x) => s + x.cnt, 0) / h.length;
  const refLabel = avgCnt >= 10 ? 'P10' : 'P25';
  let fv = Math.round(median(h.map(x => calcRef(x.p10, x.p25, x.cnt))));

  let sv3 = 0, sv2 = 0, sv1 = 0;
  for (const x of h) {
    if (MARKET_CTX.v3Ids.has(x.sid)) sv3 += x.sold;
    else if (MARKET_CTX.v2Ids.has(x.sid)) sv2 += x.sold;
    else if (MARKET_CTX.v1Ids.has(x.sid)) sv1 += x.sold;
  }
  const d3 = MARKET_CTX.v3Hours >= 0.5 ? (sv3 / MARKET_CTX.v3Hours) * 24 : null;
  const d2 = MARKET_CTX.v2Hours >= 0.5 ? (sv2 / MARKET_CTX.v2Hours) * 24 * 0.40 : null;
  const d1 = MARKET_CTX.v1Hours >= 1.0 ? (sv1 / MARKET_CTX.v1Hours) * 24 * 0.20 : null;
  const fb = d2 !== null ? d2 : d1;
  let dailySold = 0;
  if (d3 !== null && (MARKET_CTX.v3Hours >= 12 || fb === null)) dailySold = d3;
  else if (d3 !== null && fb !== null) { const w = Math.min(1, MARKET_CTX.v3Hours / 12); dailySold = w * d3 + (1 - w) * fb; }
  else dailySold = fb || 0;

  const avgQty = Math.max(1, h.reduce((s, x) => s + x.qty, 0) / h.length);
  const turn = Math.min(1, dailySold / avgQty);

  const slotPrices = {}, heatmap = {};
  for (const x of h) {
    const k = `${x.snap.wd}_${Math.floor(x.snap.hr / 4) * 4}`;
    (slotPrices[k] ||= []).push(calcRef(x.p10, x.p25, x.cnt));
  }
  let bestBuyK = '0_0', bestBuyV = Infinity, bestSellK = '0_0', bestSellV = -1;
  for (const [k, arr] of Object.entries(slotPrices)) {
    const m = Math.round(median(arr));
    heatmap[k] = m;
    if (m < bestBuyV) { bestBuyV = m; bestBuyK = k; }
    if (m > bestSellV) { bestSellV = m; bestSellK = k; }
  }
  const fmtWin = k => {
    const [w, b] = k.split('_').map(Number);
    return `${WEEKDAYS_DE[w]} ${String(b).padStart(2, '0')}-${String(b + 4).padStart(2, '0')}h`;
  };

  let targetSell = Math.round(Math.min(fv * 1.05, bestSellV > 0 ? bestSellV : fv));
  const h72 = h.filter(x => x.snap.ts >= c72);
  const s72 = h72.map(x => calcRef(x.p10, x.p25, x.cnt)).sort((a, b) => a - b);
  if (s72.length >= 4) targetSell = Math.min(targetSell, pctSorted(s72, 0.85));

  const vp = metaItem.sell_price || 0;
  const d2h = Math.round(vp * 0.05), d8h = Math.round(vp * 0.20), d24h = Math.round(vp * 0.60);
  const gross = Math.round(targetSell * (1 - AH_CUT) - buy);
  const recDur = (gross > 0 && d8h > gross * 0.20) ? '2h' : '8h';
  const estDep = Math.round((recDur === '2h' ? d2h : d8h) * Math.min(4, Math.max(0.35, (1 / Math.max(turn, 0.08)) - 1)));
  const netProfit = gross - estDep;
  const netRoi = buy > 0 ? (netProfit / buy) * 100 : 0;

  if (netProfit <= 0) reasons.push('Aktuell kein positiver Netto-Gewinn nach 5 % AH-Gebühr und Kautions-Risiko.');
  else reasons.push('Erfüllt aktuell nicht die strengen Kriterien für Zyklus-Watchlist oder Krasse Deals.');

  const baseQty = Math.max(1, Math.floor(Math.min(cur.qty * 0.25, Math.max(1, dailySold * 0.35))));
  const obj = {
    mode: 'live', item_id: itemId, name: metaItem.name, quality: metaItem.quality, item_class: metaItem.item_class,
    icon_url: metaItem.icon_url, ref_label: refLabel, buy_now: buy, max_buy: buy, cur_min: cur.min,
    fair_value: fv, target_sell: targetSell, vendor_sell_price: vp, dep_2h: d2h, dep_8h: d8h, dep_24h: d24h,
    rec_duration: recDur, est_deposit: estDep, net_profit: netProfit, net_roi_pct: Math.round(netRoi * 10) / 10,
    daily_sold_est: Math.round(dailySold * 10) / 10, flip_rate_pct: Math.round(turn * 1000) / 10,
    cur_qty: cur.qty, bottom_qty: cur.bq, base_rec_qty: baseQty, rec_qty: baseQty, book: liveBook,
    best_buy_window: fmtWin(bestBuyK), best_sell_window: fmtWin(bestSellK),
    flags, history: h.map(x => [x.snap.ts, x.min, calcRef(x.p10, x.p25, x.cnt), x.med, x.qty]),
    heatmap, reject_reasons: reasons
  };
  const calc = computeItemScore(obj);
  return { ...obj, live_score: calc.score, eff_qty: calc.effQty, _calc: calc };
}

/* === SCORE- & MARGEN-MODAL === */
function openScoreModalById(itemId, ev) {
  if (ev) ev.stopPropagation();
  const item = getFiltered().find(x => x.item_id === itemId);
  if (!item) return;
  if (SELECTED_ID !== itemId) { SELECTED_ID = itemId; render(); }
  openScoreModalObj(item);
}

function openCycleScoreModalById(itemId, ev) {
  if (ev) ev.stopPropagation();
  const item = getFilteredCycles().find(x => x.item_id === itemId);
  if (!item) return;
  if (SELECTED_CYCLE_ID !== itemId) { SELECTED_CYCLE_ID = itemId; renderCycles(); }
  openScoreModalObj(item);
}

function openScoreModalCurrent() { if (CURRENT_DETAIL_ITEM) openScoreModalObj(CURRENT_DETAIL_ITEM); }

function openScoreModalObj(item) {
  const ahFee = Math.round((item.target_sell || 0) * AH_CUT);
  const afterFee = Math.round((item.target_sell || 0) * (1 - AH_CUT));

  if (item.mode === 'vendor') {
    const v = computeVendorMetrics(item);
    const locTitle = CONFIG.vendorCity === 'all' ? v.active_npc : `${v.active_city_label}: ${v.active_npc}`;
    document.getElementById('scoreModalTitle').innerHTML =
      `<span class="q-${esc(v.quality)}">${esc(v.name)}</span> <span style="color:var(--muted);font-weight:400">| NPC-Marge</span>`;
    document.getElementById('scoreModalBody').innerHTML = `
      <div class="m-strat-bar">
        <span>Händler: <strong style="color:var(--gold)">${esc(locTitle)}</strong></span>
        <span>Ruf-Rabatt: <strong>${v.honored ? '-10 % (Wohlwollend)' : 'Keiner (Neutral)'}</strong></span>
      </div>
      <div class="sec-title">Herleitung Netto-Gewinn pro Stück</div>
      <div class="m-summary" style="margin-top:0">
        <div class="m-sum-row"><span>Geschätzter AH-Verkaufspreis:</span><span>${fmtGoldHtml(v.target_sell)}</span></div>
        <div class="m-sum-row"><span>Abzgl. 5 % AH-Gebühr:</span><span style="color:var(--red)">-${fmtGoldHtml(ahFee)}</span></div>
        <div class="m-sum-row"><span>Auszahlung nach Gebühr:</span><span>${fmtGoldHtml(afterFee)}</span></div>
        <div class="m-sum-row"><span>Abzgl. NPC-Einkaufspreis:</span><span style="color:var(--red)">-${fmtGoldHtml(v.eff_cost)}</span></div>
        <div class="m-sum-row"><span>Abzgl. gesch. Kautions-Risiko (${esc(v.rec_duration || '8h')}):</span><span style="color:var(--red)">-${fmtGoldHtml(v.est_deposit)}</span></div>
        <div class="m-sum-row m-sum-total"><span>Netto-Gewinn / Stk (${fmtNum(v.net_roi_pct, 0)} % ROI):</span><span style="color:${v.net_profit > 0 ? 'var(--green)' : 'var(--red)'}">${fmtGoldHtml(v.net_profit)}</span></div>
      </div>
      <div class="m-summary">
        <div class="m-sum-row"><span>Geschätzte AH-Verkäufe gesamt:</span><strong>~${fmtNum(v.daily_sold_est, 1)} Stk / Tag</strong></div>
        <div class="m-sum-row"><span>Dein konservativer Anteil (~35 %):</span><strong>~${v.eff_qty} Stk / Tag</strong></div>
        <div class="m-sum-row m-sum-total"><span>Potenzieller Tagesgewinn:</span><span style="color:var(--gold)">${fmtGoldHtml(v.est_daily_profit)}</span></div>
      </div>`;
    document.getElementById('scoreModalBackdrop').classList.add('open');
    return;
  }

  const calc = item._calc || computeItemScore(item, item._book || null);
  const isCycle = calc.mode === 'cycle';
  const buyRef = isCycle ? (item.target_buy || item.buy_now) : (calc.buyNow || item.buy_now);
  const netProfit = isCycle ? item.net_profit : (calc.netProfit ?? item.net_profit);
  const capTxt = CONFIG.maxInvest >= 525 ? 'Unbegrenzt' : `${CONFIG.maxInvest}g`;
  const stratName = isCycle
    ? 'Zyklus-Watchlist (7T-Zeitverfall · TSM · Saddlebag)'
    : (PRESETS[CONFIG.presetId] ? PRESETS[CONFIG.presetId].label : 'Benutzerdefiniert');

  document.getElementById('scoreModalTitle').innerHTML =
    `<span class="q-${esc(item.quality)}">${esc(item.name)}</span> <span style="color:var(--muted);font-weight:400">| Score ${calc.score.toFixed(1)}</span>`;

  const factorsHtml = calc.factors.map(f => {
    const pct = f.max > 0 ? Math.min(100, Math.max(0, (f.pts / f.max) * 100)) : 0;
    return `
      <div class="factor">
        <div class="factor-top">
          <span>${esc(f.name)} <span style="color:var(--muted);font-weight:400">(max ${fmtNum(f.max, 1)} Pkt)</span></span>
          <span class="factor-pts">+${fmtNum(f.pts, 1)} Pkt</span>
        </div>
        <div class="factor-bar"><div class="factor-fill" style="width:${pct.toFixed(1)}%"></div></div>
        <div class="factor-math"><strong>Wert:</strong> ${esc(f.valText)}<br /><strong>Rechnung:</strong> ${esc(f.math)}</div>
      </div>`;
  }).join('');

  const penaltiesHtml = calc.penalties.length
    ? calc.penalties.map(p => `<div class="pen-row"><div><strong>${esc(p.code)}</strong>: ${esc(p.desc)}</div><strong style="white-space:nowrap;color:#fca5a5">-${fmtNum(p.pts, 1)} Pkt</strong></div>`).join('')
    : '<div class="sub" style="margin-bottom:10px">Keine Risikoabzüge aktiv (0 Pkt).</div>';

  document.getElementById('scoreModalBody').innerHTML = `
    <div class="m-strat-bar">
      <span>Modus: <strong style="color:var(--gold)">${esc(stratName)}</strong></span>
      <span>Positionslimit: <strong>${capTxt}</strong></span>
    </div>
    <div class="m-note"><strong>WoW: Forever Kaution:</strong> Bei Verkauf bekommst du die Kaution zu 100 % zurück. Das geschätzte Relist-Risiko basiert auf der empfohlenen Laufzeit (<strong>${esc(item.rec_duration || '8h')}</strong>).</div>
    <div class="sec-title">1. Positive Faktoren (max. 100 Pkt)</div>
    <div class="factor-list">${factorsHtml}</div>
    <div class="sec-title">2. Warn-Flags & Risikoabzüge</div>
    ${penaltiesHtml}
    <div class="sec-title" style="margin-top:14px">3. Netto-Gewinn pro Stück</div>
    <div class="m-summary" style="margin-top:0">
      <div class="m-sum-row"><span>Ziel-VK (${esc(item.ref_label || 'P10/P25')}):</span><span>${fmtGoldHtml(item.target_sell)}</span></div>
      <div class="m-sum-row"><span>Abzgl. 5 % AH-Gebühr:</span><span style="color:var(--red)">-${fmtGoldHtml(ahFee)}</span></div>
      <div class="m-sum-row"><span>Auszahlung nach Gebühr:</span><span>${fmtGoldHtml(afterFee)}</span></div>
      <div class="m-sum-row"><span>Abzgl. ${isCycle ? 'Ziel-Kaufpreis (P20-Mix)' : 'realer Orderbuch-Ø-EK'}:</span><span style="color:var(--red)">-${fmtGoldHtml(buyRef)}</span></div>
      <div class="m-sum-row"><span>Abzgl. Relist-Risiko (${esc(item.rec_duration || '8h')}):</span><span style="color:var(--red)">-${fmtGoldHtml(item.est_deposit)}</span></div>
      <div class="m-sum-row m-sum-total"><span>Netto / Stk (×${calc.effQty}):</span><span style="color:${netProfit > 0 ? 'var(--green)' : 'var(--red)'}">${fmtGoldHtml(netProfit)} (${fmtGoldPlain(calc.totalProfitCopper)})</span></div>
    </div>
    <div class="m-summary">
      <div class="m-sum-row"><span>Roh-Score:</span><strong>+${fmtNum(calc.rawScore, 1)} Pkt</strong></div>
      <div class="m-sum-row"><span>Abzüge:</span><strong style="color:${calc.totalPenalty > 0 ? 'var(--red)' : 'var(--muted)'}">-${fmtNum(calc.totalPenalty, 1)} Pkt</strong></div>
      <div class="m-sum-row m-sum-total"><span>Endergebnis:</span><span style="color:var(--gold)">${fmtNum(calc.score, 1)} Pkt</span></div>
    </div>`;
  document.getElementById('scoreModalBackdrop').classList.add('open');
}

function closeScoreModal(ev) {
  if (ev && ev.target !== ev.currentTarget) return;
  document.getElementById('scoreModalBackdrop').classList.remove('open');
}

document.addEventListener('keydown', e => { if (e.key === 'Escape') closeScoreModal(); });
document.addEventListener('touchstart', e => {
  if (ACTIVE_CHART_HIDE && !e.target.closest('.chart-box')) ACTIVE_CHART_HIDE();
}, { passive: true });

/* === CHART (INKL. 1-TAG INTRADAY-OVERLAY), DEPOSIT-BOX, ORDERBUCH & HEATMAP === */
function buildDepositBoxHtml(item, qty) {
  const d2 = item.dep_2h ?? 0;
  const d8 = item.dep_8h ?? 0;
  const d24 = item.dep_24h ?? 0;
  if (d2 === 0 && d8 === 0 && d24 === 0) return '';
  const rec = item.rec_duration || '8h';
  const q = Math.max(1, qty || 1);
  return `
    <div class="book-wrap">
      <div class="sec-title">WoW: Forever Kaution (bei Verkauf 100 % zurück · Empfehlung: ${esc(rec)})</div>
      <div class="dep-grid">
        <div class="dep-card ${rec === '2h' ? 'dep-rec' : ''}">
          <div class="dep-h">2 Std (5 %)</div>
          <div>${fmtGoldPlain(d2 * q)}</div>
          <span class="dep-sub">${fmtGoldPlain(d2)} / Stk</span>
        </div>
        <div class="dep-card ${rec === '8h' ? 'dep-rec' : ''}">
          <div class="dep-h">8 Std (20 %)</div>
          <div>${fmtGoldPlain(d8 * q)}</div>
          <span class="dep-sub">${fmtGoldPlain(d8)} / Stk</span>
        </div>
        <div class="dep-card">
          <div class="dep-h">24 Std (60 %)</div>
          <div>${fmtGoldPlain(d24 * q)}</div>
          <span class="dep-sub">${fmtGoldPlain(d24)} / Stk</span>
        </div>
      </div>
    </div>`;
}

function getVisibleHistory(item) {
  const all = (item.history || []).map(p => ({
    ts: p[0], min: p[1], ref: p[2],
    med: p.length >= 4 ? p[3] : p[2],
    qty: p.length >= 5 ? p[4] : null
  }));
  if (all.length < 2) return { pts: all, spanDays: 0 };
  const latestTs = (DATA && DATA.updated_utc) || all[all.length - 1].ts;
  const filtered = all.filter(p => p.ts >= latestTs - CONFIG.chartDays * 86400);
  const pts = filtered.length >= 2 ? filtered : all;
  return { pts, spanDays: (pts[pts.length - 1].ts - pts[0].ts) / 86400 };
}

function getIntradayData(item) {
  const all = (item.history || []).map(p => {
    const d = new Date(p[0] * 1000);
    const dayKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const sec = d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds();
    return { ts: p[0], min: p[1], ref: p[2], med: p.length >= 4 ? p[3] : p[2], qty: p.length >= 5 ? p[4] : null, dayKey, sec };
  }).sort((a, b) => a.ts - b.ts);

  if (!all.length) return { todayKey: '', todayPts: [], prevDays: [], allVals: [] };
  const dayMap = new Map();
  for (const pt of all) {
    if (!dayMap.has(pt.dayKey)) dayMap.set(pt.dayKey, []);
    dayMap.get(pt.dayKey).push(pt);
  }
  const keys = [...dayMap.keys()];
  const todayKey = keys[keys.length - 1];
  const todayPts = dayMap.get(todayKey) || [];
  const prevDays = keys.slice(0, -1).map(k => ({ dayKey: k, pts: dayMap.get(k) })).filter(d => d.pts.length >= 2);
  const allVals = all.flatMap(p => [p.ref, p.min]);
  return { todayKey, todayPts, prevDays, allVals };
}

function getBuyLineMeta(item) {
  if (item.mode === 'vendor') return { val: item.eff_cost || item.buy_now || 0, lbl: 'NPC-EK' };
  if (item.mode === 'cycle') return { val: item.target_buy || item.buy_now || 0, lbl: 'Ziel-Kauf' };
  return { val: item.buy_now || 0, lbl: 'Ø-EK' };
}

function buildIntradayChartHtml(item) {
  const { todayPts, prevDays, allVals } = getIntradayData(item);
  const refLbl = esc(item.ref_label || 'P10/P25');
  const buyMeta = getBuyLineMeta(item);

  if (!todayPts.length && !prevDays.length) {
    return '<div class="sub" style="padding:28px;text-align:center">Noch keine Tagesdaten vorhanden.</div>';
  }

  const w = 960, ht = 290, padL = 70, padR = 20, padT = 18, padB = 30;
  const vals = allVals.concat([buyMeta.val, item.target_sell].filter(v => v > 0));
  const minV = Math.max(0, Math.min(...vals) * 0.93), maxV = Math.max(...vals) * 1.07 || 1;
  const sx = sec => padL + (sec / 86400) * (w - padL - padR);
  const sy = v => ht - padB - ((v - minV) / (maxV - minV)) * (ht - padT - padB);

  let yGrid = '', xGrid = '';
  for (let i = 0; i <= 4; i++) {
    const r = i / 4, val = minV + (maxV - minV) * (1 - r), y = padT + r * (ht - padT - padB);
    yGrid += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${w - padR}" y2="${y.toFixed(1)}" stroke="#3a3122" stroke-width="1" opacity="0.55"/>
      <text x="${padL - 8}" y="${(y + 4).toFixed(1)}" fill="#989386" font-size="11" text-anchor="end">${fmtGoldAxis(val)}</text>`;
  }
  for (let hr = 0; hr <= 24; hr += 4) {
    const x = sx(hr * 3600);
    const anc = hr === 0 ? 'start' : hr === 24 ? 'end' : 'middle';
    xGrid += `<line x1="${x.toFixed(1)}" y1="${padT}" x2="${x.toFixed(1)}" y2="${ht - padB}" stroke="#3a3122" stroke-width="1" opacity="0.32"/>
      <text x="${x.toFixed(1)}" y="${ht - 8}" fill="#989386" font-size="11" text-anchor="${anc}">${String(hr).padStart(2, '0')}h</text>`;
  }

  const prevLines = prevDays.map((d, idx) => {
    const ratio = prevDays.length > 1 ? idx / (prevDays.length - 1) : 1;
    const op = (0.14 + ratio * 0.16).toFixed(2);
    const path = d.pts.map(p => `${sx(p.sec).toFixed(1)},${sy(p.ref).toFixed(1)}`).join(' ');
    return `<polyline fill="none" stroke="#c8d4e8" stroke-width="1.35" opacity="${op}" points="${path}"/>`;
  }).join('');

  let todaySvg = '';
  if (todayPts.length >= 2) {
    const tRef = todayPts.map(p => `${sx(p.sec).toFixed(1)},${sy(p.ref).toFixed(1)}`).join(' ');
    const tMin = todayPts.map(p => `${sx(p.sec).toFixed(1)},${sy(p.min).toFixed(1)}`).join(' ');
    const tArea = `${sx(todayPts[0].sec).toFixed(1)},${ht - padB} ${tRef} ${sx(todayPts[todayPts.length - 1].sec).toFixed(1)},${ht - padB}`;
    todaySvg = `<polygon fill="url(#refGrad)" points="${tArea}"/>
      <polyline fill="none" stroke="#989386" stroke-width="1.4" opacity="0.85" points="${tMin}"/>
      <polyline fill="none" stroke="#58b4ff" stroke-width="2.6" points="${tRef}"/>`;
  } else if (todayPts.length === 1) {
    const p = todayPts[0];
    todaySvg = `<circle cx="${sx(p.sec).toFixed(1)}" cy="${sy(p.ref).toFixed(1)}" r="4.5" fill="#58b4ff" stroke="#080a0f" stroke-width="1.8"/>`;
  }

  const sellLine = item.target_sell > 0
    ? `<line x1="${padL}" y1="${sy(item.target_sell).toFixed(1)}" x2="${w - padR}" y2="${sy(item.target_sell).toFixed(1)}" stroke="#ffd100" stroke-dasharray="5 5" stroke-width="1.4"/>`
    : '';
  const buyLine = buyMeta.val > 0
    ? `<line x1="${padL}" y1="${sy(buyMeta.val).toFixed(1)}" x2="${w - padR}" y2="${sy(buyMeta.val).toFixed(1)}" stroke="#34d369" stroke-dasharray="5 5" stroke-width="1.4"/>`
    : '';

  return `
    <div class="chart-legend">
      <div class="chart-legend-items">
        <span><i class="leg-dot" style="background:#58b4ff"></i>Heute 0–24h (${refLbl})</span>
        <span><i class="leg-dot" style="background:#c8d4e8;opacity:0.45"></i>Vortage (${prevDays.length} Tage)</span>
        ${item.target_sell > 0 ? `<span><i class="leg-dot" style="background:#ffd100"></i>${item.mode === 'vendor' ? 'AH-VK' : 'Ziel-VK'} (${fmtGoldPlain(item.target_sell)})</span>` : ''}
        ${buyMeta.val > 0 ? `<span><i class="leg-dot" style="background:#34d369"></i>${buyMeta.lbl} (${fmtGoldPlain(buyMeta.val)})</span>` : ''}
      </div>
      <span style="font-variant-numeric:tabular-nums">Heute: ${todayPts.length} Scans · Muster aus ${prevDays.length} Vortagen</span>
    </div>
    <svg id="priceChartSvg" viewBox="0 0 ${w} ${ht}" style="width:100%;height:auto;display:block;touch-action:none">
      <defs>
        <linearGradient id="refGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#58b4ff" stop-opacity="0.22"/>
          <stop offset="100%" stop-color="#58b4ff" stop-opacity="0.01"/>
        </linearGradient>
      </defs>
      ${yGrid}${xGrid}
      ${prevLines}
      ${sellLine}${buyLine}
      ${todaySvg}
      <line id="chLine" x1="0" y1="${padT}" x2="0" y2="${ht - padB}" stroke="#ece6d9" stroke-dasharray="3 3" stroke-width="1.2" opacity="0"/>
      <circle id="chDotRef" cx="0" cy="0" r="5" fill="#58b4ff" stroke="#080a0f" stroke-width="2" opacity="0"/>
      <circle id="chDotMin" cx="0" cy="0" r="4" fill="#c8d4e8" stroke="#080a0f" stroke-width="1.8" opacity="0"/>
      <rect id="chOverlay" x="${padL}" y="${padT}" width="${w - padL - padR}" height="${ht - padT - padB}" fill="transparent" style="cursor:crosshair"/>
    </svg>
    <div class="chart-tooltip" id="chartTooltip"></div>`;
}

function buildChartHtml(item) {
  if (CONFIG.chartDays === 1) return buildIntradayChartHtml(item);

  const { pts, spanDays } = getVisibleHistory(item);
  const refLbl = esc(item.ref_label || 'P10/P25');
  const buyMeta = getBuyLineMeta(item);

  if (pts.length < 2) {
    return '<div class="sub" style="padding:28px;text-align:center">Preisverlauf erscheint ab 2 unterschiedlichen Snapshots.</div>';
  }

  const w = 960, ht = 290, padL = 70, padR = 20, padT = 18, padB = 30;
  const minTs = pts[0].ts, maxTs = pts[pts.length - 1].ts, tsSpan = Math.max(1, maxTs - minTs);
  const vals = pts.flatMap(p => [p.min, p.ref]).concat([buyMeta.val, item.target_sell].filter(v => v > 0));
  const minV = Math.max(0, Math.min(...vals) * 0.93), maxV = Math.max(...vals) * 1.07 || 1;
  const sx = ts => padL + ((ts - minTs) / tsSpan) * (w - padL - padR);
  const sy = v => ht - padB - ((v - minV) / (maxV - minV)) * (ht - padT - padB);

  const refPath = pts.map(p => `${sx(p.ts).toFixed(1)},${sy(p.ref).toFixed(1)}`).join(' ');
  const minPath = pts.map(p => `${sx(p.ts).toFixed(1)},${sy(p.min).toFixed(1)}`).join(' ');
  const areaPath = `${sx(pts[0].ts).toFixed(1)},${ht - padB} ${refPath} ${sx(pts[pts.length - 1].ts).toFixed(1)},${ht - padB}`;

  let yGrid = '', xGrid = '';
  for (let i = 0; i <= 4; i++) {
    const r = i / 4, val = minV + (maxV - minV) * (1 - r), y = padT + r * (ht - padT - padB);
    yGrid += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${w - padR}" y2="${y.toFixed(1)}" stroke="#3a3122" stroke-width="1" opacity="0.55"/>
      <text x="${padL - 8}" y="${(y + 4).toFixed(1)}" fill="#989386" font-size="11" text-anchor="end">${fmtGoldAxis(val)}</text>`;
  }
  for (let i = 0; i <= 5; i++) {
    const r = i / 5, ts = minTs + tsSpan * r, x = padL + r * (w - padL - padR);
    const anc = i === 0 ? 'start' : i === 5 ? 'end' : 'middle';
    xGrid += `<line x1="${x.toFixed(1)}" y1="${padT}" x2="${x.toFixed(1)}" y2="${ht - padB}" stroke="#3a3122" stroke-width="1" opacity="0.3"/>
      <text x="${x.toFixed(1)}" y="${ht - 8}" fill="#989386" font-size="11" text-anchor="${anc}">${fmtAxisDate(ts, CONFIG.chartDays)}</text>`;
  }

  const sellLine = item.target_sell > 0
    ? `<line x1="${padL}" y1="${sy(item.target_sell).toFixed(1)}" x2="${w - padR}" y2="${sy(item.target_sell).toFixed(1)}" stroke="#ffd100" stroke-dasharray="5 5" stroke-width="1.4"/>`
    : '';
  const buyLine = buyMeta.val > 0
    ? `<line x1="${padL}" y1="${sy(buyMeta.val).toFixed(1)}" x2="${w - padR}" y2="${sy(buyMeta.val).toFixed(1)}" stroke="#34d369" stroke-dasharray="5 5" stroke-width="1.4"/>`
    : '';

  return `
    <div class="chart-legend">
      <div class="chart-legend-items">
        <span><i class="leg-dot" style="background:#58b4ff"></i>Marktpreis (${refLbl})</span>
        <span><i class="leg-dot" style="background:#989386"></i>Min-Preis</span>
        ${item.target_sell > 0 ? `<span><i class="leg-dot" style="background:#ffd100"></i>${item.mode === 'vendor' ? 'AH-VK' : 'Ziel-VK'} (${fmtGoldPlain(item.target_sell)})</span>` : ''}
        ${buyMeta.val > 0 ? `<span><i class="leg-dot" style="background:#34d369"></i>${buyMeta.lbl} (${fmtGoldPlain(buyMeta.val)})</span>` : ''}
      </div>
      <span style="font-variant-numeric:tabular-nums">${pts.length} Scans (${fmtNum(spanDays, 1)} Tage)</span>
    </div>
    <svg id="priceChartSvg" viewBox="0 0 ${w} ${ht}" style="width:100%;height:auto;display:block;touch-action:none">
      <defs>
        <linearGradient id="refGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#58b4ff" stop-opacity="0.24"/>
          <stop offset="100%" stop-color="#58b4ff" stop-opacity="0.01"/>
        </linearGradient>
      </defs>
      ${yGrid}${xGrid}
      <polygon fill="url(#refGrad)" points="${areaPath}"/>
      ${sellLine}${buyLine}
      <polyline fill="none" stroke="#58b4ff" stroke-width="2.2" points="${refPath}"/>
      <polyline fill="none" stroke="#989386" stroke-width="1.4" opacity="0.78" points="${minPath}"/>
      <line id="chLine" x1="0" y1="${padT}" x2="0" y2="${ht - padB}" stroke="#ece6d9" stroke-dasharray="3 3" stroke-width="1.2" opacity="0"/>
      <circle id="chDotRef" cx="0" cy="0" r="5" fill="#58b4ff" stroke="#080a0f" stroke-width="2" opacity="0"/>
      <circle id="chDotMin" cx="0" cy="0" r="4" fill="#989386" stroke="#080a0f" stroke-width="1.8" opacity="0"/>
      <rect id="chOverlay" x="${padL}" y="${padT}" width="${w - padL - padR}" height="${ht - padT - padB}" fill="transparent" style="cursor:crosshair"/>
    </svg>
    <div class="chart-tooltip" id="chartTooltip"></div>`;
}

function attachIntradayChartHover(item) {
  ACTIVE_CHART_HIDE = null;
  const svg = document.getElementById('priceChartSvg');
  const overlay = document.getElementById('chOverlay');
  const tooltip = document.getElementById('chartTooltip');
  if (!svg || !overlay || !tooltip) return;

  const { todayPts, prevDays, allVals } = getIntradayData(item);
  if (!todayPts.length && !prevDays.length) return;

  const buyMeta = getBuyLineMeta(item);
  const w = 960, ht = 290, padL = 70, padR = 20, padT = 18, padB = 30;
  const vals = allVals.concat([buyMeta.val, item.target_sell].filter(v => v > 0));
  const minV = Math.max(0, Math.min(...vals) * 0.93), maxV = Math.max(...vals) * 1.07 || 1;
  const sx = sec => padL + (sec / 86400) * (w - padL - padR);
  const sy = v => ht - padB - ((v - minV) / (maxV - minV)) * (ht - padT - padB);

  const line = document.getElementById('chLine');
  const dotRef = document.getElementById('chDotRef');
  const dotMin = document.getElementById('chDotMin');
  const refLbl = esc(item.ref_label || 'P10/P25');
  let lastTouchTs = 0;

  function updateAt(clientX) {
    const rect = svg.getBoundingClientRect();
    if (!rect.width) return;
    const relX = ((clientX - rect.left) / rect.width) * w;
    const rawSec = Math.max(0, Math.min(86399, ((relX - padL) / (w - padL - padR)) * 86400));

    let todayBest = null, todayDist = Infinity;
    for (const p of todayPts) {
      const d = Math.abs(p.sec - rawSec);
      if (d < todayDist) { todayDist = d; todayBest = p; }
    }
    if (todayDist > 4200) todayBest = null;

    const snapSec = todayBest ? todayBest.sec : rawSec;
    const prevRefs = [];
    for (const d of prevDays) {
      let bestP = null, bestD = Infinity;
      for (const p of d.pts) {
        const diff = Math.abs(p.sec - snapSec);
        if (diff < bestD) { bestD = diff; bestP = p; }
      }
      if (bestP && bestD <= 3600) prevRefs.push(bestP.ref);
    }

    const cx = sx(snapSec);
    line.setAttribute('x1', cx); line.setAttribute('x2', cx); line.setAttribute('opacity', '0.7');
    if (todayBest) {
      dotRef.setAttribute('cx', cx); dotRef.setAttribute('cy', sy(todayBest.ref)); dotRef.setAttribute('opacity', '1');
    } else {
      dotRef.setAttribute('opacity', '0');
    }

    let prevHtml = '';
    if (prevRefs.length) {
      const prevMed = Math.round(median(prevRefs));
      const prevMin = Math.min(...prevRefs);
      const prevMax = Math.max(...prevRefs);
      dotMin.setAttribute('cx', cx); dotMin.setAttribute('cy', sy(prevMed)); dotMin.setAttribute('opacity', '0.9');
      prevHtml = `
        <div class="ct-row"><span>Vortage Ø (${prevRefs.length}T):</span><span>${fmtGoldHtml(prevMed)}</span></div>
        <div class="ct-row"><span>Spanne Vortage:</span><span>${fmtGoldAxis(prevMin)} – ${fmtGoldAxis(prevMax)}</span></div>`;
    } else {
      dotMin.setAttribute('opacity', '0');
    }

    const todayHtml = todayBest
      ? `<div class="ct-row"><span>Heute (${refLbl}):</span><span>${fmtGoldHtml(todayBest.ref)}</span></div>
         <div class="ct-row"><span>Heute (Min):</span><span>${fmtGoldHtml(todayBest.min)}</span></div>`
      : '<div class="ct-row"><span>Heute:</span><span style="color:var(--muted)">noch kein Scan</span></div>';

    tooltip.innerHTML = `<div class="ct-time">${fmtSecOfDay(snapSec)} Uhr</div>${todayHtml}${prevHtml}`;
    tooltip.style.display = 'block';
    if (cx / w > 0.55) { tooltip.style.left = '80px'; tooltip.style.right = 'auto'; }
    else { tooltip.style.right = '22px'; tooltip.style.left = 'auto'; }
  }

  function hide() {
    line.setAttribute('opacity', '0');
    dotRef.setAttribute('opacity', '0');
    dotMin.setAttribute('opacity', '0');
    tooltip.style.display = 'none';
  }

  ACTIVE_CHART_HIDE = hide;

  overlay.addEventListener('mousemove', e => { if (Date.now() - lastTouchTs < 650) return; updateAt(e.clientX); });
  overlay.addEventListener('mouseleave', hide);
  overlay.addEventListener('touchstart', e => { lastTouchTs = Date.now(); if (e.touches[0]) updateAt(e.touches[0].clientX); }, { passive: true });
  overlay.addEventListener('touchmove', e => { lastTouchTs = Date.now(); if (e.touches[0]) updateAt(e.touches[0].clientX); }, { passive: true });
  overlay.addEventListener('touchend', () => { lastTouchTs = Date.now(); hide(); }, { passive: true });
  overlay.addEventListener('touchcancel', () => { lastTouchTs = Date.now(); hide(); }, { passive: true });
}

function attachChartHover(item) {
  if (CONFIG.chartDays === 1) {
    attachIntradayChartHover(item);
    return;
  }
  ACTIVE_CHART_HIDE = null;
  const svg = document.getElementById('priceChartSvg');
  const overlay = document.getElementById('chOverlay');
  const tooltip = document.getElementById('chartTooltip');
  if (!svg || !overlay || !tooltip) return;

  const { pts } = getVisibleHistory(item);
  if (pts.length < 2) return;

  const buyMeta = getBuyLineMeta(item);
  const w = 960, ht = 290, padL = 70, padR = 20, padT = 18, padB = 30;
  const minTs = pts[0].ts, tsSpan = Math.max(1, pts[pts.length - 1].ts - minTs);
  const vals = pts.flatMap(p => [p.min, p.ref]).concat([buyMeta.val, item.target_sell].filter(v => v > 0));
  const minV = Math.max(0, Math.min(...vals) * 0.93), maxV = Math.max(...vals) * 1.07 || 1;
  const sx = ts => padL + ((ts - minTs) / tsSpan) * (w - padL - padR);
  const sy = v => ht - padB - ((v - minV) / (maxV - minV)) * (ht - padT - padB);

  const line = document.getElementById('chLine');
  const dotRef = document.getElementById('chDotRef');
  const dotMin = document.getElementById('chDotMin');
  const refLbl = esc(item.ref_label || 'P10/P25');
  let lastTouchTs = 0;

  function updateAt(clientX) {
    const rect = svg.getBoundingClientRect();
    if (!rect.width) return;
    const relX = ((clientX - rect.left) / rect.width) * w;
    let best = pts[0], bestDist = Infinity;
    for (const p of pts) {
      const d = Math.abs(sx(p.ts) - relX);
      if (d < bestDist) { bestDist = d; best = p; }
    }
    const cx = sx(best.ts);
    line.setAttribute('x1', cx); line.setAttribute('x2', cx); line.setAttribute('opacity', '0.7');
    dotRef.setAttribute('cx', cx); dotRef.setAttribute('cy', sy(best.ref)); dotRef.setAttribute('opacity', '1');
    dotMin.setAttribute('cx', cx); dotMin.setAttribute('cy', sy(best.min)); dotMin.setAttribute('opacity', '1');
    tooltip.innerHTML = `
      <div class="ct-time">${fmtShortDate(best.ts)} Uhr</div>
      <div class="ct-row"><span>Marktpreis (${refLbl}):</span><span>${fmtGoldHtml(best.ref)}</span></div>
      <div class="ct-row"><span>Min-Preis:</span><span>${fmtGoldHtml(best.min)}</span></div>
      <div class="ct-row"><span>Median:</span><span>${fmtGoldHtml(best.med)}</span></div>
      ${best.qty !== null ? `<div class="ct-row"><span>AH-Bestand:</span><span>${best.qty} Stk</span></div>` : ''}`;
    tooltip.style.display = 'block';
    if (cx / w > 0.55) { tooltip.style.left = '80px'; tooltip.style.right = 'auto'; }
    else { tooltip.style.right = '22px'; tooltip.style.left = 'auto'; }
  }

  function hide() {
    line.setAttribute('opacity', '0');
    dotRef.setAttribute('opacity', '0');
    dotMin.setAttribute('opacity', '0');
    tooltip.style.display = 'none';
  }

  ACTIVE_CHART_HIDE = hide;

  overlay.addEventListener('mousemove', e => {
    if (Date.now() - lastTouchTs < 650) return;
    updateAt(e.clientX);
  });
  overlay.addEventListener('mouseleave', hide);
  overlay.addEventListener('touchstart', e => {
    lastTouchTs = Date.now();
    if (e.touches[0]) updateAt(e.touches[0].clientX);
  }, { passive: true });
  overlay.addEventListener('touchmove', e => {
    lastTouchTs = Date.now();
    if (e.touches[0]) updateAt(e.touches[0].clientX);
  }, { passive: true });
  overlay.addEventListener('touchend', () => { lastTouchTs = Date.now(); hide(); }, { passive: true });
  overlay.addEventListener('touchcancel', () => { lastTouchTs = Date.now(); hide(); }, { passive: true });
}

function buildOrderBookHtml(item) {
  if (item.mode === 'live') {
    const sim = item._book || simulateLiveOrderBook(item);
    if (!sim.tiers || !sim.tiers.length) return '';
    const rows = sim.tiers.map(t => `
      <div class="book-row ${t.take > 0 ? 'book-buy' : 'book-dim'}">
        <span>${fmtGoldHtml(t.price)} <span class="book-avail">× ${t.qty} Stk im AH</span></span>
        ${t.take > 0 ? `<span class="book-take">Kaufe ${t.take} Stk</span>` : '<span class="book-avail">Limit erreicht</span>'}
      </div>`).join('');
    return `
      <div class="book-wrap">
        <div class="sec-title">Orderbuch-Kaufstaffel (real im AH)</div>
        <div class="book-list">${rows}</div>
      </div>`;
  }

  const rawBook = Array.isArray(item.book) ? item.book : [];
  if (!rawBook.length) return '';

  if (item.mode === 'cycle') {
    const zoneCap = Math.round((item.target_buy || 0) * 1.05);
    const rows = rawBook.map(([price, qty]) => {
      const inZone = price <= zoneCap;
      return `
        <div class="book-row ${inZone ? 'book-buy' : 'book-dim'}">
          <span>${fmtGoldHtml(price)} <span class="book-avail">× ${qty} Stk</span></span>
          <span class="${inZone ? 'book-take' : 'book-avail'}">${inZone ? 'In Kaufzone' : 'Über Ziel'}</span>
        </div>`;
    }).join('');
    return `
      <div class="book-wrap">
        <div class="sec-title">Aktuelles Orderbuch (Zielzone ≤ ${fmtGoldPlain(zoneCap)})</div>
        <div class="book-list">${rows}</div>
      </div>`;
  }

  const rows = rawBook.map(([price, qty]) => `
    <div class="book-row">
      <span>${fmtGoldHtml(price)}</span>
      <span class="book-avail">${qty} Stk im AH</span>
    </div>`).join('');
  return `
    <div class="book-wrap">
      <div class="sec-title">Aktuelle Konkurrenz im AH (günstigste Stufen)</div>
      <div class="book-list">${rows}</div>
    </div>`;
}

function buildHeatmap(hm) {
  const vals = Object.values(hm || {});
  if (!vals.length) return '<div class="sub">Noch keine Zeitfenster-Daten vorhanden.</div>';
  const minV = Math.min(...vals), maxV = Math.max(...vals);
  const blocks = [0, 4, 8, 12, 16, 20];
  let html = '<div class="hm-scroll"><div class="hm"><div></div>' +
    blocks.map(b => `<div class="hm-head">${b}-${b + 4}h</div>`).join('');
  WEEKDAYS_DE.forEach((d, wd) => {
    html += `<div class="hm-head" style="text-align:left;padding-top:7px">${d}</div>`;
    blocks.forEach(b => {
      const v = hm[`${wd}_${b}`];
      if (v === undefined) {
        html += '<div class="hm-cell" style="color:var(--muted)">-</div>';
      } else {
        const r = maxV === minV ? 0.5 : (v - minV) / (maxV - minV);
        const bg = r < 0.35
          ? `rgba(52,211,105,${(0.34 - r * 0.5).toFixed(2)})`
          : r > 0.65
          ? `rgba(255,209,0,${(0.12 + (r - 0.65) * 0.85).toFixed(2)})`
          : 'rgba(152,147,134,0.08)';
        html += `<div class="hm-cell" style="background:${bg}" title="${d} ${b}-${b + 4}h: ${fmtGoldPlain(v)}">${fmtGoldAxis(v)}</div>`;
      }
    });
  });
  return html + '</div></div>';
}

function copySelectedName(btn) {
  if (!CURRENT_DETAIL_ITEM) return;
  navigator.clipboard.writeText(CURRENT_DETAIL_ITEM.name);
  const old = btn.textContent;
  btn.textContent = 'Kopiert!';
  setTimeout(() => { btn.textContent = old; }, 1200);
}

function renderDetail(item) {
  const el = document.getElementById('detailSection');
  if (!item) return;
  CURRENT_DETAIL_ITEM = item;

  const isCycle = item.mode === 'cycle';
  const isVendor = item.mode === 'vendor';
  const refLbl = esc(item.ref_label || 'P10/P25');
  const classText = item.item_class ? ` · ${esc(item.item_class)}` : '';
  const flagsHtml = (item.flags || []).map(f => `<span class="flag">${esc(f)}</span>`).join('');
  const rejectHtml = item.reject_reasons && item.reject_reasons.length
    ? `<div class="reject-box"><strong>Hinweis (aktuell kein aktiver Flip-Tipp):</strong><ul style="margin:6px 0 0 18px;padding:0">${item.reject_reasons.map(r => `<li>${esc(r)}</li>`).join('')}</ul></div>`
    : '';

  let actionBtnHtml = '';
  let planBoxTitle = 'Item-Daten & Orderbuch-Kaufplan';
  let planRowsHtml = '';
  let depositQty = 1;

  if (isVendor) {
    const v = computeVendorMetrics(item);
    CURRENT_DETAIL_ITEM = v;
    depositQty = v.eff_qty;
    const badgeCls = v.net_profit > 0 ? 'b-high' : 'b-low';
    actionBtnHtml = `<button type="button" class="badge ${badgeCls}" style="padding:7px 12px;font-size:0.84rem" onclick="openScoreModalCurrent()">ROI ${v.net_roi_pct.toFixed(0)} % · Rechnung</button>`;
    planBoxTitle = `NPC-Kaufplan (${esc(VENDOR_CITIES[CONFIG.vendorCity]?.label || 'Allianz')})`;

    let npcBoxHtml = '';
    if (CONFIG.vendorCity === 'all' && v.all_city_entries.length) {
      npcBoxHtml = '<div class="npc-note"><strong>Händler nach Stadt:</strong><br />' +
        v.all_city_entries.map(e => `<strong>${esc(e.label)}:</strong> ${esc(e.npc)}`).join('<br />') + '</div>';
    } else {
      const distBadge = v.active_zone === 'ah_near' ? 'Direkt am AH' : 'Stadtviertel';
      npcBoxHtml = `<div class="npc-note"><strong>${esc(v.active_city_label)} (${distBadge}):</strong> ${esc(v.active_npc)}</div>`;
    }

    planRowsHtml = `
      ${npcBoxHtml}
      <div class="action-row"><span>NPC-Stückpreis (${v.honored ? '-10% Ruf' : 'Neutral'}):</span><span>${fmtGoldHtml(v.eff_cost)}</span></div>
      <div class="action-row"><span>Geschätzter AH-Verkaufspreis:</span><span>${fmtGoldHtml(v.target_sell)}</span></div>
      <div class="action-row"><span>Aktueller AH-Min / Fair Value:</span><span>${v.out_of_stock ? '<strong style="color:var(--gold)">AH leer!</strong>' : fmtGoldPlain(v.cur_min)} / ${fmtGoldPlain(v.fair_value)}</span></div>
      <div class="action-row"><span>Gesch. Relist-Risiko (${esc(v.rec_duration || '8h')}):</span><span>${fmtGoldHtml(v.est_deposit)} / Stk</span></div>
      <div class="action-row"><span>Netto-Gewinn / Stk (ROI):</span><span style="color:${v.net_profit > 0 ? 'var(--green)' : 'var(--red)'}">${fmtGoldHtml(v.net_profit)} (${v.net_roi_pct.toFixed(0)} %)</span></div>
      <div class="action-row sep">
        <span>Pot. Tagesgewinn (~${v.eff_qty} Stk/Tag):</span>
        <strong style="color:${v.est_daily_profit > 0 ? 'var(--gold)' : 'var(--red)'}">${v.est_daily_profit > 0 ? '+' : ''}${fmtGoldHtml(v.est_daily_profit)}</strong>
      </div>
      <div class="action-row"><span>Bestes Verkaufsfenster im AH:</span><span>${esc(v.best_sell_window)}</span></div>`;
  } else {
    const effQty = item.eff_qty || getEffectiveQty(item);
    depositQty = effQty;
    const liveScore = item.live_score !== undefined ? item.live_score : computeItemScore(item).score;
    const buyRef = isCycle ? (item.target_buy || item.buy_now) : item.buy_now;
    const totalInv = (buyRef || 0) * effQty;
    const totalNet = (item.net_profit || 0) * effQty;
    actionBtnHtml = `<button type="button" class="badge ${liveScore > 0 ? scoreClass(liveScore) : 'b-neutral'}" style="padding:7px 12px;font-size:0.84rem" onclick="openScoreModalCurrent()">Score ${liveScore.toFixed(1)} · Berechnung</button>`;
    planBoxTitle = isCycle ? 'Zyklus-Kaufplan (Limit-Einstieg)' : 'Orderbuch-Kaufplan (VWAP)';

    let extraRows = '';
    if (isCycle) {
      const st = cycleStatusInfo(item);
      const sr = item.stock_ratio_pct !== undefined ? `${item.stock_ratio_pct} % vom Ø-Bestand` : '-';
      extraRows = `
        <div class="action-row"><span>Aktueller Paket-Ø-EK / Status:</span><span>${fmtGoldHtml(item.cur_buy)} <span class="status-pill ${st.cls}" style="margin-left:6px">${st.label}</span></span></div>
        <div class="action-row"><span>Verfügbar in Zielzone (≤ +5 %):</span><span>${item.live_avail_qty || 0} Stk</span></div>
        <div class="action-row"><span>Abgeschlossene Zyklen:</span><span>${item.cycles_raw}× (7T-Gew: ${fmtNum(item.cycles_eff, 1)} · letzte 7T: ${item.recent_cycles}×)</span></div>
        <div class="action-row"><span>Bestands-Spannung:</span><span>${sr}</span></div>`;
    } else {
      const maxBuyRow = item.max_buy ? `<div class="action-row"><span>Kaufe alle Stufen bis max.:</span><strong>${fmtGoldHtml(item.max_buy)}</strong></div>` : '';
      const bandRow = item.entry_pct !== undefined
        ? `<div class="action-row"><span>Einstiegsband (Historie):</span><span>Perzentil ${fmtNum(item.entry_pct, 0)} % (P15: ${fmtGoldPlain(item.hist_min_p30 || 0)})</span></div>`
        : '';
      extraRows = `
        <div class="action-row"><span>Verfügbar im kaufbaren Buch:</span><span>${item.bottom_qty || effQty} Stk</span></div>
        ${maxBuyRow}
        ${bandRow}`;
    }

    planRowsHtml = `
      <div class="action-row"><span>Empfohlene Kaufmenge:</span><strong>${effQty} Stk</strong></div>
      ${extraRows}
      <div class="action-row"><span>${isCycle ? 'Ziel-Einkaufspreis (P20-Mix):' : 'Realer Ø-Einkaufspreis / Stk:'}</span><span>${fmtGoldHtml(buyRef)}</span></div>
      <div class="action-row"><span>Fair Value (TSM / ${refLbl}):</span><span>${fmtGoldHtml(item.fair_value)}</span></div>
      <div class="action-row"><span>Ziel-Verkaufspreis / Stk:</span><span>${fmtGoldHtml(item.target_sell)}</span></div>
      <div class="action-row"><span>Gesch. Relist-Risiko (${esc(item.rec_duration || '8h')}):</span><span>${fmtGoldHtml(item.est_deposit)} / Stk</span></div>
      <div class="action-row"><span>Netto-Gewinn / Stk (ROI):</span><span style="color:${item.net_profit > 0 ? 'var(--green)' : 'var(--red)'}">${fmtGoldHtml(item.net_profit)} (${Number(item.net_roi_pct || 0).toFixed(1)} %)</span></div>
      <div class="action-row sep">
        <span>Gesamt-Invest → Netto-Gewinn:</span>
        <span>${fmtGoldHtml(totalInv)} → <strong style="color:${totalNet > 0 ? 'var(--green)' : 'var(--red)'}">${totalNet > 0 ? '+' : ''}${fmtGoldHtml(totalNet)}</strong></span>
      </div>
      <div class="action-row"><span>Bestes Kauf- / VK-Fenster:</span><span>${esc(item.best_buy_window)} / ${esc(item.best_sell_window)}</span></div>`;
  }

  el.innerHTML = `
    <div class="detail-top">
      <div class="detail-head">
        ${iconHtml(item, true)}
        <div>
          <h2 class="q-${esc(item.quality)}">${esc(item.name)} ${flagsHtml}</h2>
          <div class="sub">ID #${item.item_id}${classText} · AH-Bestand: ${item.cur_qty || 0} Stk · Verkäufe/Tag: ~${item.daily_sold_est || 0} · Flip-Rate: ${Number(item.flip_rate_pct || 0).toFixed(1)} %</div>
        </div>
      </div>
      <div class="detail-actions">
        ${actionBtnHtml}
        <button type="button" class="btn" onclick="copySelectedName(this)">Name kopieren</button>
        <a class="btn" style="text-decoration:none" target="_blank" rel="noopener" href="https://www.wowhead.com/classic/de/item=${item.item_id}">Wowhead</a>
      </div>
    </div>
    ${rejectHtml}
    <div class="detail-box box-chart-wide">
      <div class="chart-header">
        <div class="sec-title" style="margin:0">Interaktiver Preisverlauf (Tippen & Ziehen am Handy)</div>
        <div class="range-group">
          <button type="button" class="range-btn ${CONFIG.chartDays === 1 ? 'active' : ''}" onclick="setChartDays(1)">1 Tag</button>
          <button type="button" class="range-btn ${CONFIG.chartDays === 3 ? 'active' : ''}" onclick="setChartDays(3)">3 Tage</button>
          <button type="button" class="range-btn ${CONFIG.chartDays === 7 ? 'active' : ''}" onclick="setChartDays(7)">7 Tage</button>
          <button type="button" class="range-btn ${CONFIG.chartDays === 14 ? 'active' : ''}" onclick="setChartDays(14)">14 Tage</button>
        </div>
      </div>
      <div class="chart-box">${buildChartHtml(CURRENT_DETAIL_ITEM)}</div>
    </div>
    <div class="detail-bottom-grid">
      <div class="detail-box">
        <div class="sec-title">${planBoxTitle}</div>
        ${planRowsHtml}
        ${buildDepositBoxHtml(CURRENT_DETAIL_ITEM, depositQty)}
        ${buildOrderBookHtml(CURRENT_DETAIL_ITEM)}
      </div>
      <div class="detail-box">
        <div class="sec-title">Timing-Heatmap auf ${refLbl}-Basis (Grün = kaufen · Gold = verkaufen)</div>
        ${buildHeatmap(item.heatmap)}
      </div>
    </div>`;

  attachChartHover(CURRENT_DETAIL_ITEM);
}

loadSavedConfig();
renderPresetBar();
renderVendorCityBar();
syncSliders();
loadData();
