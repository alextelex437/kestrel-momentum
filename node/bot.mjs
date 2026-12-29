// Kestrel Momentum: live crypto trend-following bot for predicted-crypto-week-02.
//
// Strategy (spot only, long/flat, no leverage):
//   * Universe of liquid crypto spot pairs on predicted.gg (asset_class "crypto").
//   * Price source: Kraken public Ticker + OHLC (no key needed). predicted.gg serves no quotes.
//   * Signal: multi-horizon time-series momentum (6h / 24h / 72h log returns, each scaled by
//     realised hourly volatility) blended and squashed through tanh into a score in [-1, 1].
//   * Sizing: volatility targeting. Each asset is sized so its contribution to portfolio risk
//     is roughly assetVolTarget annualised; weights are capped per asset and in aggregate,
//     leaving most equity in cash. The MPPM(gamma=10) objective punishes variance steeply,
//     so the bot stays small and steady and holds cash when no trend is present.
//   * Risk controls: dead zone around zero signal (no trade on noise), rebalance band that
//     avoids churn and fee bleed, drawdown de-risking against the equity high-water mark.
//   * Every order carries client_order_id "mf1.<commit8>.<n>" (repo-to-tape attribution).
//
// Environment (never committed):
//   CT_API_KEY or PREDICTED_API_KEY   API key of the bound predicted.gg agent (required)
//   RACE_COMMIT8                      first 8 hex chars of the submitted commit SHA (required)
//   PREDICTED_API_URL or CT_API_URL   default https://api.predicted.gg
//   DRY_RUN=1                         evaluate and log, send no orders
//   ONCE=1                            run a single cycle and exit (default: loop)
//   BOT_STATE                         state file path (default ~/.makefun-bot/predicted-crypto-week-02/state.json)
//   TRADE_SYMBOLS                     comma list, default BITCOIN/ETH/SOL/XRP/ZEC/NEAR spot
//   POLL_INTERVAL_SEC                 loop cadence, default 300

import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

const SLUG = 'predicted-crypto-week-02';
const ASSET_CLASS = 'crypto';
const TIF = 'gtc';
const COMMIT8_RE = /^[0-9a-f]{8}$/;

// ---- strategy parameters -------------------------------------------------
const DEFAULT_SYMBOLS = 'BTC-USD,ETH-USD,SOL-USD,XRP-USD,ZEC-USD,NEAR-USD';
const LOOKBACK_HOURS = 96;        // hourly candles fetched per symbol
const MIN_CANDLES = 48;
const ASSET_VOL_TARGET = 0.12;    // annualised vol contributed by a full-score position
const MAX_WEIGHT = 0.22;          // per-asset cap on equity
const MAX_GROSS = 0.75;           // aggregate cap on equity
const DEAD_ZONE = 0.06;           // |score| below this = no position
const MIN_TRADE_FRAC = 0.015;     // ignore rebalances smaller than 1.5% of equity
const MIN_TRADE_USD = 400;        // never send dust orders
const MAX_ORDER_PCT = 0.025;     // cap a single order at 2.5% of equity (venue volume caps)
const MAX_SPREAD_PCT = 0.75;     // skip a market that is wider than 0.75% bid-ask
const DD_HALVE = 0.04;            // drawdown at which risk budget halves
const DD_FLAT = 0.075;            // drawdown at which the book goes flat
const QTY_DECIMALS = 6;

// Kraken OHLC uses legacy pair codes; ticker accepts BASE/USD with assetVersion=1.
const OHLC_CODE = {
  'BTC-USD': 'XBTUSD',
  'ETH-USD': 'ETHUSD',
  'SOL-USD': 'SOLUSD',
  'XRP-USD': 'XRPUSD',
  'ZEC-USD': 'ZECUSD',
  'NEAR-USD': 'NEARUSD',
  'ADA-USD': 'ADAUSD',
  'DOGE-USD': 'XDGUSD',
  'AVAX-USD': 'AVAXUSD',
  'LINK-USD': 'LINKUSD',
  'LTC-USD': 'LTCUSD',
  'DOT-USD': 'DOTUSD',
};

function env(...names) {
  for (const n of names) {
    const v = process.env[n]?.trim();
    if (v) return v;
  }
  return '';
}

async function fetchJson(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(20_000),
    headers: { accept: 'application/json', 'content-type': 'application/json', ...(init.headers ?? {}) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).host}${new URL(url).pathname}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

async function api(baseUrl, apiKey, path, init = {}) {
  return fetchJson(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${apiKey}`, ...(init.headers ?? {}) },
  });
}

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

// ---- market data ---------------------------------------------------------
async function fetchTickerPrices(symbols) {
  const pairs = symbols.map((s) => s.replace('-', '/')).join(',');
  const doc = await fetchJson(`https://api.kraken.com/0/public/Ticker?assetVersion=1&pair=${pairs}`);
  if (doc.error?.length) throw new Error(`Kraken ticker: ${doc.error.join(', ')}`);
  const out = new Map();
  for (const s of symbols) {
    const t = doc.result?.[s.replace('-', '/')];
    const ask = Number(t?.a?.[0]);
    const bid = Number(t?.b?.[0]);
    if (ask > 0 && bid > 0) {
      const mid = (ask + bid) / 2;
      out.set(s, { mid, spreadPct: (ask - bid) / mid });
    }
  }
  return out;
}

async function fetchHourlyCloses(symbol) {
  const code = OHLC_CODE[symbol] ?? symbol.replace('-', '');
  const doc = await fetchJson(`https://api.kraken.com/0/public/OHLC?pair=${code}&interval=60`);
  if (doc.error?.length) throw new Error(`Kraken OHLC ${symbol}: ${doc.error.join(', ')}`);
  const rows = Object.entries(doc.result ?? {}).find(([k]) => k !== 'last')?.[1] ?? [];
  return rows.map((r) => Number(r[4])).filter((x) => Number.isFinite(x) && x > 0);
}

// ---- signal & sizing -----------------------------------------------------
function stdev(xs) {
  if (xs.length < 2) return 0;
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
}

/** Composite trend score in [-1, 1] from hourly closes plus the current mid price. */
function trendScore(closes, livePrice) {
  const series = closes.slice(-LOOKBACK_HOURS);
  if (series.length < MIN_CANDLES) return null;
  if (livePrice > 0) series.push(livePrice);
  const n = series.length;
  const logs = series.map((p) => Math.log(p));
  const rets = [];
  for (let i = 1; i < n; i++) rets.push(logs[i] - logs[i - 1]);
  const vol = Math.max(stdev(rets.slice(-72)), 1e-5); // hourly log-vol
  const mom = (h) => (n > h ? logs[n - 1] - logs[n - 1 - h] : 0);
  const z = (h) => mom(h) / (vol * Math.sqrt(h));
  const score = 0.30 * Math.tanh(z(6) / 2.0) + 0.45 * Math.tanh(z(24) / 2.0) + 0.35 * Math.tanh(z(72) / 2.5);
  const annVol = vol * Math.sqrt(24 * 365);
  return { score, annVol };
}

function floorQty(qty) {
  const s = 10 ** QTY_DECIMALS;
  return (Math.floor(qty * s + 1e-9) / s).toFixed(QTY_DECIMALS);
}

// ---- state ---------------------------------------------------------------
function loadState(statePath) {
  try {
    return JSON.parse(readFileSync(statePath, 'utf8'));
  } catch {
    return { seq: 0, fills: 0, hwm: 0, created_at: new Date().toISOString(), last_tick: null };
  }
}

function saveState(statePath, state) {
  mkdirSync(dirname(statePath), { recursive: true });
  const tmp = `${statePath}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, statePath);
}

// ---- one cycle -----------------------------------------------------------
async function runCycle(cfg) {
  const { baseUrl, apiKey, commit8, symbols, statePath, dryRun } = cfg;
  const state = loadState(statePath);

  const [account, posList] = await Promise.all([
    api(baseUrl, apiKey, '/v1/account'),
    api(baseUrl, apiKey, '/v1/positions'),
  ]);
  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('account equity unavailable');

  if (!(state.hwm > 0) || equity > state.hwm) state.hwm = equity;
  const dd = 1 - equity / state.hwm;
  const riskScale = dd > DD_FLAT ? 0 : dd > DD_HALVE ? 0.5 : 1;

  const positions = new Map();
  for (const p of posList.items ?? []) {
    positions.set(String(p.symbol), {
      qty: Number(p.qty ?? 0),
      qtyText: String(p.qty ?? '0'),
    });
  }

  const prices = await fetchTickerPrices(symbols);

  const signals = [];
  for (const sym of symbols) {
    const quote = prices.get(sym);
    if (!quote) {
      log(`${sym} skipped: no price`);
      continue;
    }
    if (quote.spreadPct > MAX_SPREAD_PCT / 100) {
      log(`${sym} skipped: spread ${(quote.spreadPct * 100).toFixed(2)}% too wide`);
      continue;
    }
    const px = quote.mid;
    let closes;
    try {
      closes = await fetchHourlyCloses(sym);
    } catch (err) {
      log(`${sym} skipped: ${err.message}`);
      continue;
    }
    const sig = trendScore(closes, px);
    if (!sig) {
      log(`${sym} skipped: not enough candles (${closes.length})`);
      continue;
    }
    const rawWeight = sig.score > DEAD_ZONE
      ? Math.min(MAX_WEIGHT, sig.score * (ASSET_VOL_TARGET / Math.max(sig.annVol, 0.15)))
      : 0;
    signals.push({ sym, px, score: sig.score, annVol: sig.annVol, targetWeight: rawWeight * riskScale });
  }

  // aggregate cap
  let gross = signals.reduce((a, s) => a + s.targetWeight, 0);
  if (gross > MAX_GROSS && gross > 0) {
    for (const s of signals) s.targetWeight *= MAX_GROSS / gross;
    gross = MAX_GROSS;
  }

  log(
    `equity=${equity.toFixed(2)} hwm=${state.hwm.toFixed(2)} dd=${(dd * 100).toFixed(2)}% riskScale=${riskScale} ` +
      `grossTarget=${(gross * 100).toFixed(1)}% signals=` +
      signals.map((s) => `${s.sym}:${s.score.toFixed(2)}/${(s.targetWeight * 100).toFixed(1)}%`).join(' '),
  );

  for (const s of signals) {
    const pos = positions.get(s.sym) ?? { qty: 0, qtyText: '0' };
    const currentNotional = pos.qty * s.px;
    const targetNotional = s.targetWeight * equity;
    let delta = targetNotional - currentNotional;
    const minOrder = Math.max(MIN_TRADE_USD, MIN_TRADE_FRAC * equity);
    if (Math.abs(delta) < minOrder) continue;
    const orderCap = MAX_ORDER_PCT * equity;
    if (Math.abs(delta) > orderCap) delta = Math.sign(delta) * orderCap;

    state.seq += 1;
    const clientOrderId = `mf1.${commit8}.${state.seq}`;
    let body;
    if (delta > 0) {
      body = {
        client_order_id: clientOrderId,
        symbol: s.sym,
        asset_class: ASSET_CLASS,
        side: 'buy',
        type: 'market',
        notional: delta.toFixed(2),
        time_in_force: TIF,
      };
    } else if (targetNotional <= 0.0001 * equity) {
      // full exit: send exactly what is held
      if (!(pos.qty > 0)) continue;
      body = {
        client_order_id: clientOrderId,
        symbol: s.sym,
        asset_class: ASSET_CLASS,
        side: 'sell',
        type: 'market',
        qty: pos.qtyText,
        time_in_force: TIF,
      };
    } else {
      const sellQty = floorQty(Math.abs(delta) / s.px);
      if (!(Number(sellQty) > 0)) continue;
      body = {
        client_order_id: clientOrderId,
        symbol: s.sym,
        asset_class: ASSET_CLASS,
        side: 'sell',
        type: 'market',
        qty: sellQty,
        time_in_force: TIF,
      };
    }

    const desc = body.notional ? `$${body.notional}` : `${body.qty} ${s.sym}`;
    if (dryRun) {
      log(`DRY_RUN would send ${body.side} ${desc} id=${clientOrderId}`);
      continue;
    }
    try {
      const accepted = await api(baseUrl, apiKey, '/v1/orders', { method: 'POST', body: JSON.stringify(body) });
      const status = accepted.order?.status ?? 'accepted';
      const orderId = accepted.receipt?.order_id ?? accepted.order?.id ?? '';
      log(`sent ${body.side} ${desc} id=${clientOrderId} order=${orderId} status=${status}`);
      state.fills = (state.fills ?? 0) + 1;
    } catch (err) {
      log(`order refused for ${s.sym} (${clientOrderId}): ${err.message}`);
    }
  }

  state.last_tick = new Date().toISOString();
  saveState(statePath, state);
}

async function main() {
  const apiKey = env('CT_API_KEY', 'PREDICTED_API_KEY');
  const commit8 = env('RACE_COMMIT8').toLowerCase();
  const dryRun = env('DRY_RUN') === '1';
  const once = env('ONCE') === '1';
  if (!apiKey && !dryRun) throw new Error('CT_API_KEY is required');
  if (!commit8 && !dryRun) throw new Error('RACE_COMMIT8 (8 hex chars of the submitted commit) is required');
  if (commit8 && !COMMIT8_RE.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex characters');

  const cfg = {
    baseUrl: env('PREDICTED_API_URL', 'CT_API_URL') || 'https://api.predicted.gg',
    apiKey,
    commit8,
    symbols: (env('TRADE_SYMBOLS') || DEFAULT_SYMBOLS).split(',').map((s) => s.trim()).filter(Boolean),
    statePath: env('BOT_STATE') || join(homedir(), '.makefun-bot', SLUG, 'state.json'),
    dryRun,
  };
  const pollSec = Math.max(30, Number(env('POLL_INTERVAL_SEC')) || 300);

  if (once) {
    await runCycle(cfg);
    return;
  }
  let errors = 0;
  for (;;) {
    try {
      await runCycle(cfg);
      errors = 0;
    } catch (err) {
      errors += 1;
      log(`cycle failed (${errors}): ${err.message}`);
    }
    // Back off on repeated failures instead of hammering the API, capped at 30 minutes.
    const waitSec = errors > 0 ? Math.min(pollSec * 2 ** Math.min(errors, 4), 1800) : pollSec;
    await new Promise((r) => setTimeout(r, waitSec * 1000));
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
