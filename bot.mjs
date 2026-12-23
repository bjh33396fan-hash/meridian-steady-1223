// Meridian Steady Equities — live US equities bot for predicted-stocks-week-01.
//
// The score is annualized MPPM(gamma=10) over five NYSE trading-day splits:
// variance is punished about 4.5x as hard as mean return is rewarded, and
// only MPPM > 0 (beating cash) can take a prize. So this bot does not chase
// a big week. It holds a cash-ballasted basket (SPY/QQQ core, AAPL/MSFT
// quality names), sizes gross exposure between 0% and 40% from the index
// trend, ratchets exposure down as profit banks, cuts size on a loss
// budget, and keeps turnover low because fees are a certain drag while
// overnight gaps are only a possible one. Core positions are held across
// sessions; the book is trimmed before the Christmas long weekend and
// flattened into the final close.
//
// Every race order is a stock market order tagged mf1.<commit8>.<n> with a
// persisted idempotent counter. Orders are clipped to at most $2,000 and
// shrunk further when the venue answers with a volume cap. The first order
// is a small SPY probe: its fill reveals the venue fee rate, and the bot
// then picks its rebalance band (wide/low-turnover when fees are real).
// Shorting is used only after the instruments endpoint confirms every
// basket name is shortable, capped at 10% gross, and only on a clear
// downtrend day; otherwise the bot is long/flat.
//
// Runs on the entrant's own machine against https://api.predicted.gg.
// Required env: CT_API_KEY, RACE_COMMIT8 (first 8 hex of submitted commit).
// Optional env: PREDICTED_API_URL, BOT_STATE_PATH, POLL_SEC, BOT_DRY_RUN,
// BOT_ONCE. State and logs live outside the repository.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const API_BASE = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/$/, '');
const API_KEY = process.env.CT_API_KEY || process.env.PREDICTED_API_KEY || '';
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const STATE_PATH = resolve(process.env.BOT_STATE_PATH || 'bot-state.json');
const POLL_SEC = Math.max(20, Number(process.env.POLL_SEC || 60));
const DRY_RUN = process.env.BOT_DRY_RUN === '1';
const RUN_ONCE = process.env.BOT_ONCE === '1';

if (!API_KEY) throw new Error('CT_API_KEY is required');
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars of the submitted commit');

// Basket: weight is the share of gross exposure, cap is the hard per-name
// ceiling as a fraction of equity. Single names stay small on purpose.
const BASKET = [
  { symbol: 'SPY', weight: 0.40, cap: 0.12 },
  { symbol: 'QQQ', weight: 0.32, cap: 0.10 },
  { symbol: 'AAPL', weight: 0.14, cap: 0.06 },
  { symbol: 'MSFT', weight: 0.14, cap: 0.06 },
];

// The five scoring sessions, keyed by New York date. closeMin is minutes
// after midnight ET. Dec 24 closes early and is followed by a four-day
// gap; Dec 30 is the final session and the book must end in cash.
const SESSIONS = {
  '2026-12-23': { closeMin: 16 * 60 },
  '2026-12-24': { closeMin: 13 * 60, preHoliday: true },
  '2026-12-28': { closeMin: 16 * 60 },
  '2026-12-29': { closeMin: 16 * 60 },
  '2026-12-30': { closeMin: 16 * 60, final: true },
};
const OPEN_MIN = 9 * 60 + 30;
const ENTRY_DELAY_MIN = 20; // skip the opening gap noise

const CLIP_USD = 2000; // venue volume cap: never send a bigger single order
const PROBE_USD = 1800;
const TURNOVER_BUDGET = 1.2; // x starting equity, whole week
const SHORT_CAP = 0.10;

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// --- persisted state -------------------------------------------------------
function loadState() {
  const fresh = {
    seq: 0,
    pending: null, // { clientOrderId, body } sent but not yet resolved
    ordersPlaced: 0,
    tradedNotional: 0,
    feeRate: null,
    probed: false,
    probeOrderId: null,
    startEquity: null,
    sessionStartEquity: {},
    instruments: {}, // symbol -> { shortable, tradable }
    fillsSeen: 0,
    taggedShare: null,
    lastSelfCheck: 0,
  };
  if (!existsSync(STATE_PATH)) return fresh;
  try {
    return { ...fresh, ...JSON.parse(readFileSync(STATE_PATH, 'utf8')) };
  } catch (err) {
    log('state unreadable, starting fresh:', err.message);
    return fresh;
  }
}
const state = loadState();
function saveState() {
  mkdirSync(dirname(STATE_PATH), { recursive: true });
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + '\n', 'utf8');
}

// --- predicted.gg API ------------------------------------------------------
// The venue connection drops intermittently, so every call retries with
// backoff. POST /v1/orders is idempotent on client_order_id, which makes
// retrying the identical body safe.
async function api(path, options = {}, tries = 4) {
  let lastErr;
  for (let attempt = 0; attempt < tries; attempt++) {
    try {
      const res = await fetch(API_BASE + path, {
        ...options,
        headers: {
          authorization: `Bearer ${API_KEY}`,
          'content-type': 'application/json',
          ...(options.headers || {}),
        },
      });
      const text = await res.text();
      let body = null;
      try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text }; }
      if (res.ok) return body;
      const err = new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
      err.status = res.status;
      err.body = body;
      if (res.status >= 400 && res.status < 500 && res.status !== 429) throw err;
      lastErr = err;
    } catch (err) {
      if (err.status && err.status < 500 && err.status !== 429) throw err;
      lastErr = err;
    }
    await sleep(1200 * (attempt + 1));
  }
  throw lastErr;
}

// --- New York clock --------------------------------------------------------
function nyNow() {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date());
  const get = (t) => parts.find((p) => p.type === t).value;
  const date = `${get('year')}-${get('month')}-${get('day')}`;
  const minutes = (Number(get('hour')) % 24) * 60 + Number(get('minute'));
  return { date, minutes };
}

// --- external quotes (predicted.gg serves none) ----------------------------
// Yahoo chart API, cached per symbol. A failed quote never becomes an
// order: sizing decisions that need a price simply wait for the next poll,
// while risk-reducing exits can fall back to the venue mark price.
const quoteCache = new Map();
async function yahoo(symbol, interval, range) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?interval=${interval}&range=${range}`;
  const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0', accept: 'application/json' } });
  if (!res.ok) throw new Error(`yahoo ${symbol} HTTP ${res.status}`);
  const json = await res.json();
  const result = json?.chart?.result?.[0];
  if (!result) throw new Error(`yahoo ${symbol}: empty chart`);
  const closes = (result.indicators?.quote?.[0]?.close || []).filter((c) => Number.isFinite(c));
  return { meta: result.meta || {}, closes };
}
async function quote(symbol) {
  const hit = quoteCache.get(symbol);
  if (hit && Date.now() - hit.at < 55_000) return hit.value;
  // range=1d so chartPreviousClose is yesterday's close, not the close
  // before a multi-day range (which would fake a huge day change).
  const { meta, closes } = await yahoo(symbol, '5m', '1d');
  const price = Number(meta.regularMarketPrice) || closes[closes.length - 1];
  const prevClose = Number(meta.previousClose || meta.chartPreviousClose) || null;
  const value = { price, prevClose, closes };
  quoteCache.set(symbol, { at: Date.now(), value });
  return value;
}
async function dailyTrend(symbol) {
  const { closes } = await yahoo(symbol, '1d', '3mo');
  if (closes.length < 21) return null;
  const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
  return { ma5: mean(closes.slice(-5)), ma20: mean(closes.slice(-20)) };
}

// --- trend gate ------------------------------------------------------------
// Returns target gross exposure as a signed fraction of equity. Positive
// is a long basket, negative a small short basket on a clear down day,
// zero is cash. The index decides; single names never override it.
async function targetGross() {
  const spy = await quote('SPY');
  const trend = await dailyTrend('SPY').catch(() => null);
  if (!spy.price || !spy.prevClose) throw new Error('SPY quote incomplete');
  const dayChange = spy.price / spy.prevClose - 1;
  const hourAgo = spy.closes.length > 13 ? spy.closes[spy.closes.length - 13] : spy.closes[0];
  const intraday = hourAgo ? spy.price / hourAgo - 1 : 0;
  const maUp = trend ? trend.ma5 >= trend.ma20 * 0.995 : dayChange > 0;
  const maStrong = trend ? trend.ma5 > trend.ma20 : false;

  let gross;
  let regime;
  if (dayChange > 0.0015 && maStrong && intraday >= -0.001) { gross = 0.32; regime = 'strong-up'; }
  else if (dayChange > 0 && maUp) { gross = 0.27; regime = 'up'; }
  else if (dayChange > -0.004) { gross = 0.13; regime = 'weak'; }
  else if (dayChange <= -0.008 && intraday < 0) { gross = -SHORT_CAP; regime = 'down'; }
  else { gross = 0.05; regime = 'soft-down'; }
  return { gross, regime, dayChange, intraday };
}

// Profit ratchet and loss budget, applied on top of the trend target.
// Banking a positive week matters more than squeezing the last basis
// point: at gamma=10 a give-back costs more score than the gain earned.
function applyRiskCaps(gross, equity, sessionDate) {
  const start = state.startEquity || equity;
  const cumReturn = equity / start - 1;
  const sessionStart = state.sessionStartEquity[sessionDate];
  const dayReturn = sessionStart ? equity / sessionStart - 1 : 0;
  let capped = gross;
  if (capped > 0) {
    if (cumReturn >= 0.008) capped = Math.min(capped, 0.12);
    else if (cumReturn >= 0.004) capped = Math.min(capped, 0.20);
    if (cumReturn <= -0.006) capped = Math.min(capped, 0.10);
    if (dayReturn <= -0.0035) capped = capped / 2;
  }
  return { gross: capped, cumReturn, dayReturn };
}

// --- order placement -------------------------------------------------------
async function confirmInstruments() {
  for (const { symbol } of BASKET) {
    if (state.instruments[symbol]) continue;
    try {
      const inst = await api(`/v1/instruments/${symbol}`, {}, 3);
      state.instruments[symbol] = {
        shortable: inst.shortable === true,
        tradable: inst.tradable === true && inst.asset_class === 'stock',
      };
      log('instrument', symbol, JSON.stringify(state.instruments[symbol]));
    } catch (err) {
      log('instrument check failed', symbol, err.message);
    }
  }
  saveState();
}
function shortingAllowed() {
  return BASKET.every(({ symbol }) => state.instruments[symbol]?.shortable);
}
function tradable(symbol) {
  const inst = state.instruments[symbol];
  return !inst || inst.tradable; // unknown yet: let the venue answer
}

// Send one clipped order. The client_order_id and body are persisted as
// pending before the request, so a crash or a dropped connection resolves
// by replaying the identical idempotent order, never by double-trading.
async function placeOrder(symbol, side, usd, price, positionQty) {
  let clip = Math.min(usd, CLIP_USD);
  for (let shrink = 0; shrink < 4; shrink++) {
    state.seq += 1;
    const clientOrderId = `mf1.${COMMIT8}.${state.seq}`;
    const body = {
      client_order_id: clientOrderId,
      symbol,
      asset_class: 'stock',
      side,
      type: 'market',
      time_in_force: 'day',
    };
    if (side === 'buy' && positionQty >= 0) {
      body.notional = clip.toFixed(2);
    } else {
      // sells and short-covers go by quantity so we never overshoot flat
      let qty = clip / price;
      if (side === 'buy') qty = Math.min(qty, Math.abs(positionQty));
      if (side === 'sell' && positionQty > 0) qty = Math.min(qty, positionQty + clip / price);
      body.qty = qty.toFixed(6);
    }
    state.pending = { clientOrderId, body };
    saveState();
    if (DRY_RUN) {
      log('DRY order', JSON.stringify(body));
      state.pending = null;
      state.ordersPlaced += 1;
      state.tradedNotional += clip;
      saveState();
      return { dry: true, clientOrderId };
    }
    try {
      const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
      state.pending = null;
      state.ordersPlaced += 1;
      state.tradedNotional += clip;
      saveState();
      log('order', clientOrderId, side, symbol, `$${clip.toFixed(0)}`,
        'status', accepted.order?.status, 'id', accepted.receipt?.order_id || accepted.order?.id);
      return accepted;
    } catch (err) {
      state.pending = null;
      saveState();
      const capMatch = /"max_qty"\s*:\s*"?([0-9.]+)/.exec(err.message || '');
      if (capMatch && price > 0) {
        const cappedUsd = Number(capMatch[1]) * price * 0.95;
        if (cappedUsd >= 250 && cappedUsd < clip) {
          log('volume cap', symbol, 'shrinking clip to', cappedUsd.toFixed(0));
          clip = cappedUsd;
          continue;
        }
      }
      throw err;
    }
  }
  throw new Error(`order for ${symbol} kept hitting the volume cap`);
}

// After a crash, resolve a persisted pending order by replaying it: the
// venue answers the original order for a repeat client_order_id.
async function resolvePending() {
  if (!state.pending) return;
  const { clientOrderId, body } = state.pending;
  log('resolving pending order', clientOrderId);
  try {
    const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
    log('pending resolved', clientOrderId, accepted.order?.status);
    state.ordersPlaced += 1;
  } catch (err) {
    log('pending order rejected on replay', clientOrderId, err.message);
  }
  state.pending = null;
  saveState();
}

// Learn the fee rate from the probe fill. Until the probe fills, the bot
// places nothing else: sizing up before knowing the cost of trading is
// how a steady strategy bleeds out.
async function checkProbe() {
  if (state.probed || !state.probeOrderId) return;
  try {
    const order = await api(`/v1/orders/${state.probeOrderId}`, {}, 3);
    const o = order.order || order;
    const filledQty = Number(o.filled_qty || 0);
    const avgPrice = Number(o.avg_fill_price || 0);
    if (filledQty > 0 && avgPrice > 0) {
      const fees = Number(o.fees || 0);
      state.feeRate = fees / (filledQty * avgPrice);
      state.probed = true;
      saveState();
      log('probe filled; measured fee rate', (state.feeRate * 100).toFixed(4) + '%');
    } else {
      log('probe not filled yet, status', o.status);
    }
  } catch (err) {
    log('probe check failed:', err.message);
  }
}

// Count fills and tagged share from the venue tape. The bind order counts
// as one untagged accepted order, so the working target is >=90% tagged
// and fills comfortably above the 10-fill gate.
async function selfCheck() {
  if (Date.now() - state.lastSelfCheck < 10 * 60_000) return;
  state.lastSelfCheck = Date.now();
  try {
    let orders = [];
    let cursor = null;
    for (let page = 0; page < 10; page++) {
      const data = await api('/v1/orders' + (cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''), {}, 3);
      orders = orders.concat(data.items || []);
      if (!data.has_more) break;
      cursor = data.next_cursor;
    }
    const fillsData = await api('/v1/fills', {}, 3);
    const tagged = orders.filter((o) => String(o.client_order_id || '').startsWith(`mf1.${COMMIT8}.`)).length;
    state.fillsSeen = (fillsData.items || []).filter((f) => f.asset_class === 'stock').length;
    state.taggedShare = orders.length ? tagged / orders.length : null;
    log('self-check: orders', orders.length, 'tagged', tagged,
      'share', state.taggedShare?.toFixed(3), 'stock fills(page)', state.fillsSeen);
  } catch (err) {
    log('self-check failed:', err.message);
  }
  saveState();
}

// --- main cycle ------------------------------------------------------------
async function cycle() {
  const { date, minutes } = nyNow();
  const session = SESSIONS[date];
  await resolvePending();
  await confirmInstruments();

  const account = await api('/v1/account');
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('equity unavailable');
  if (!state.startEquity) { state.startEquity = equity; saveState(); }
  if (session && !state.sessionStartEquity[date]) {
    state.sessionStartEquity[date] = equity;
    saveState();
  }

  if (!session) { log('no session today (NY', date + '), equity', equity.toFixed(0)); return; }
  const entryOpen = OPEN_MIN + ENTRY_DELAY_MIN;
  if (minutes < entryOpen) { log('waiting for entry window, NY minutes', minutes); return; }
  if (minutes >= session.closeMin - 2) { log('session over, equity', equity.toFixed(0)); return; }

  const posData = await api('/v1/positions');
  const positions = new Map((posData.items || []).map((p) => [String(p.symbol), {
    qty: Number(p.qty || 0),
    mark: p.mark_price != null ? Number(p.mark_price) : null,
  }]));

  // Phase decides what kind of trading is allowed right now.
  let phase = 'trade';
  if (session.final && minutes >= 15 * 60 + 30) phase = 'flatten';
  else if (session.preHoliday && minutes >= 12 * 60) phase = 'de-risk';
  else if (minutes >= session.closeMin - 10) phase = 'hold'; // no late entries

  let grossTarget = 0;
  let regime = phase;
  if (phase === 'trade' || phase === 'de-risk') {
    try {
      const t = await targetGross();
      const capped = applyRiskCaps(t.gross, equity, date);
      grossTarget = capped.gross;
      regime = `${t.regime} day=${(t.dayChange * 100).toFixed(2)}% cum=${(capped.cumReturn * 100).toFixed(2)}%`;
      if (grossTarget < 0 && !shortingAllowed()) { grossTarget = 0; regime += ' short-not-confirmed'; }
      if (phase === 'de-risk') grossTarget = Math.min(Math.max(grossTarget, 0), 0.15);
    } catch (err) {
      // No signal, no new risk. Existing core positions simply hold.
      log('signal unavailable, holding:', err.message);
      return;
    }
  }
  log('cycle', date, 'phase', phase, 'regime', regime,
    'grossTarget', (grossTarget * 100).toFixed(1) + '%', 'equity', equity.toFixed(0));
  if (phase === 'hold') return; // core book rides overnight; no late trades

  // Probe first: one small SPY buy, then wait for its fill and fee rate.
  if (!state.probed && phase === 'trade' && grossTarget > 0) {
    if (!state.probeOrderId) {
      const spy = await quote('SPY').catch(() => null);
      const price = spy?.price || positions.get('SPY')?.mark;
      if (!price) { log('no SPY price for probe'); return; }
      const accepted = await placeOrder('SPY', 'buy', PROBE_USD, price, positions.get('SPY')?.qty || 0);
      state.probeOrderId = accepted.receipt?.order_id || accepted.order?.id || 'dry';
      if (DRY_RUN) { state.probed = true; state.feeRate = 0.001; }
      saveState();
    }
    await checkProbe();
    if (!state.probed) return;
  }

  const feeRate = state.feeRate ?? 0.001;
  const lowTurnover = feeRate >= 0.0005;
  let band = lowTurnover ? Math.max(800, equity * 0.009) : Math.max(450, equity * 0.005);
  if (state.fillsSeen < 10 && (date >= '2026-12-29')) band = Math.min(band, 450);
  const clipUsd = state.fillsSeen < 10 ? 1500 : CLIP_USD;
  const turnoverLeft = TURNOVER_BUDGET * (state.startEquity || equity) - state.tradedNotional;

  for (const leg of BASKET) {
    try {
      if (!tradable(leg.symbol)) { log('skip untradable', leg.symbol); continue; }
      const pos = positions.get(leg.symbol) || { qty: 0, mark: null };
      let price = pos.mark;
      try { price = (await quote(leg.symbol)).price || price; } catch { /* mark fallback */ }
      if (!price) { log('no price for', leg.symbol, 'skipping'); continue; }

      const currentValue = pos.qty * price;
      let targetValue = grossTarget * equity * leg.weight;
      const capValue = leg.cap * equity;
      targetValue = Math.max(-capValue, Math.min(capValue, targetValue));
      if (phase === 'flatten') targetValue = 0;
      if (phase === 'hold' && Math.abs(targetValue) > Math.abs(currentValue)) continue;

      const delta = targetValue - currentValue;
      const reducing = Math.abs(targetValue) < Math.abs(currentValue) || phase === 'flatten';
      if (Math.abs(delta) < band && !(phase === 'flatten' && Math.abs(currentValue) > 100)) continue;
      if (!reducing && turnoverLeft <= 0) { log('turnover budget spent, skip add', leg.symbol); continue; }

      const side = delta > 0 ? 'buy' : 'sell';
      const usd = Math.min(Math.abs(delta), clipUsd);
      await placeOrder(leg.symbol, side, usd, price, pos.qty);
    } catch (err) {
      // One name failing (cap, halt, network) must not stop the basket.
      log('leg failed', leg.symbol, err.message);
    }
  }
  await selfCheck();
}

async function main() {
  log('Meridian Steady Equities starting; commit8', COMMIT8, 'dryRun', DRY_RUN,
    'state', STATE_PATH, 'seq', state.seq, 'ordersPlaced', state.ordersPlaced);
  for (;;) {
    try {
      await cycle();
    } catch (err) {
      log('cycle error:', err.message);
    }
    if (RUN_ONCE) break;
    await sleep(POLL_SEC * 1000);
  }
}

main().catch((err) => {
  console.error('fatal:', err.message);
  process.exit(1);
});
