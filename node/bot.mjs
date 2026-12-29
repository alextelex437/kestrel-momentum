// Kestrel Momentum — spot-only trend-following bot for predicted.gg (predicted-crypto-week-02).
//
// Design overview:
//   - Trades only crypto spot pairs (`asset_class: "crypto"`), long or flat. Never shorts,
//     never uses margin, and never sells more units than the account currently holds.
//   - Market data comes from Kraken's public REST API: Ticker for bid/ask mid and spread
//     filtering, and hourly OHLC for closed-candle momentum and realised volatility.
//   - Signal: 6h / 24h / 72h log returns normalised by realised hourly volatility (scaled
//     by sqrt(horizon)), squashed with tanh, and blended into a score in [-1, 1]. Scores
//     inside a dead zone around zero (or negative) map to a flat target.
//   - Sizing: volatility-targeted weights with per-asset and aggregate gross caps chosen so
//     the majority of equity stays in cash (variance is expensive under MPPM). Rebalances
//     must clear a minimum notional band to cover taker fees, and equity drawdown from the
//     high-water mark progressively cuts risk and ultimately forces a full exit.
//   - Attribution: every order carries client_order_id `mf1.<RACE_COMMIT8>.<n>` where `n`
//     comes from a persisted, monotonically increasing sequence number.

import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------------
// Configuration constants (strategy and venue constraints)
// ---------------------------------------------------------------------------

const KRAKEN_BASE = 'https://api.kraken.com';
const DEFAULT_PREDICTED_BASE = 'https://api.predicted.gg';
const DEFAULT_SYMBOL_LIST = 'BTC-USD,ETH-USD,SOL-USD,XRP-USD,ZEC-USD,NEAR-USD';
const CRYPTO_ASSET_CLASS = 'crypto';

// Momentum and volatility targeting parameters.
const OHLC_INTERVAL_MIN = 60;
const MAX_CLOSES_USED = 120;
const MIN_CLOSES_REQUIRED = 30;
const VOL_WINDOW_HOURS = 72;
const MIN_HOURLY_VOL = 0.0005; // 0.05% per hour floor for numerical stability
const HORIZON_MODELS = [
  { hours: 6, weight: 0.35, squash: 2.0 },
  { hours: 24, weight: 0.4, squash: 2.0 },
  { hours: 72, weight: 0.25, squash: 2.5 },
]; // weights sum to 1 so blended score stays within [-1, 1]
const DEAD_ZONE_SCORE = 0.08;
const FULL_SIGNAL_ANNUAL_VOL = 0.1; // target annualised vol at score = 1
const MIN_ANNUAL_VOL_FOR_SIZING = 0.25;
const MAX_SINGLE_ASSET_WEIGHT = 0.15; // 15% of equity in any one pair
const MAX_GROSS_WEIGHT = 0.5; // at most 50% invested; at least 50% held in cash

// Drawdown circuit breakers measured against the equity high-water mark.
const DRAWDOWN_DE_RISK = 0.04; // at 4% drawdown, halve the risk budget
const DRAWDOWN_GO_FLAT = 0.08; // at 8% drawdown, flatten all spot exposure
const DE_RISK_BUDGET_SCALE = 0.5;

// Execution hygiene.
const MAX_SPREAD_FRACTION = 0.006; // refuse quotes whose bid-ask gap is above 0.6% of mid
const MIN_REBALANCE_EQUITY_FRAC = 0.01; // ignore rebalances smaller than 1% of equity
const MIN_REBALANCE_USD = 25;
const MAX_ORDER_EQUITY_FRAC = 0.025; // hard cap of 2.5% of equity per order
const VENUE_ORDER_LIMIT_FRAC = 0.25; // predicted.gg venue cap: 25% of equity per order
const MIN_VENUE_NOTIONAL_USD = 1;
const QTY_SCALE = 1_000_000n; // sell quantities use at most 6 decimal places

const DEFAULT_DRY_RUN_EQUITY = 100_000;
const HTTP_TIMEOUT_MS = 15_000;

// Kraken's legacy pair codes differ from canonical symbols for a few assets.
const KRAKEN_LEGACY_BASE = { BTC: 'XBT', DOGE: 'XDG' };

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

function logInfo(message) {
  console.log(`[${new Date().toISOString()}] ${message}`);
}

function logWarn(message) {
  console.error(`[${new Date().toISOString()}] ${message}`);
}

function envValue(name) {
  const raw = process.env[name];
  return typeof raw === 'string' ? raw.trim() : '';
}

function redactSecret(text, secret) {
  const str = String(text);
  return secret ? str.split(secret).join('[redacted]') : str;
}

function clamp(value, lo, hi) {
  return Math.min(hi, Math.max(lo, value));
}

function parseSymbolList(raw) {
  const source = raw || DEFAULT_SYMBOL_LIST;
  const cleaned = source
    .split(',')
    .map((part) => part.trim().toUpperCase().replace('/', '-'))
    .filter((part) => /^[A-Z0-9]+-[A-Z0-9]+$/.test(part));
  return cleaned.length > 0 ? [...new Set(cleaned)] : DEFAULT_SYMBOL_LIST.split(',');
}

function krakenBaseCode(base) {
  return KRAKEN_LEGACY_BASE[base] ?? base;
}

// ---------------------------------------------------------------------------
// HTTP helpers (global fetch only)
// ---------------------------------------------------------------------------

async function fetchJson(url, { method = 'GET', headers = {}, body, secret = '' } = {}) {
  const response = await fetch(url, {
    method,
    body,
    headers: {
      accept: 'application/json',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  const text = await response.text();
  if (!response.ok) {
    let pathLabel = url;
    try {
      pathLabel = new URL(url).pathname;
    } catch {
      // keep raw url label
    }
    const detail = redactSecret(text.slice(0, 240), secret);
    throw new Error(`HTTP ${response.status} ${method} ${pathLabel}: ${detail}`);
  }
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`invalid JSON from ${new URL(url).host}`);
  }
}

async function predictedApi(config, method, path, payload) {
  const headers = { authorization: `Bearer ${config.apiKey}` };
  const body = payload === undefined ? undefined : JSON.stringify(payload);
  return fetchJson(`${config.apiBase}${path}`, {
    method,
    headers,
    body,
    secret: config.apiKey,
  });
}

// ---------------------------------------------------------------------------
// Kraken market data
// ---------------------------------------------------------------------------

function tickerMatchesSymbol(rawKey, symbol) {
  const [base, quote] = symbol.split('-');
  const compact = rawKey.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (compact === `${base}${quote}`) return true;
  if (!compact.endsWith(quote)) return false;
  const keyBase = compact.slice(0, compact.length - quote.length);
  const expectedBases = new Set([base, `X${base}`, krakenBaseCode(base), `X${krakenBaseCode(base)}`]);
  return expectedBases.has(keyBase);
}

async function fetchKrakenQuotes(symbols) {
  const pairParam = symbols.map((s) => s.replace('-', '/')).join(',');
  const url = `${KRAKEN_BASE}/0/public/Ticker?assetVersion=1&pair=${pairParam}`;
  const doc = await fetchJson(url);
  if (Array.isArray(doc?.error) && doc.error.length > 0) {
    throw new Error(`Kraken Ticker error: ${doc.error.join(', ')}`);
  }
  const result = doc?.result ?? {};
  const quotes = new Map();

  for (const symbol of symbols) {
    const directKey = symbol.replace('-', '/');
    let entry = result[directKey];
    if (!entry) {
      const foundKey = Object.keys(result).find((k) => tickerMatchesSymbol(k, symbol));
      if (foundKey) entry = result[foundKey];
    }
    const bid = Number(Array.isArray(entry?.b) ? entry.b[0] : entry?.bid);
    const ask = Number(Array.isArray(entry?.a) ? entry.a[0] : entry?.ask);
    if (Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask > 0 && ask >= bid) {
      const mid = (bid + ask) / 2;
      quotes.set(symbol, { bid, ask, mid, spreadFraction: (ask - bid) / mid });
    }
  }
  return quotes;
}

async function fetchKrakenHourlyCloses(symbol) {
  const [base, quote] = symbol.split('-');
  const pairCode = `${krakenBaseCode(base)}${quote}`;
  const url = `${KRAKEN_BASE}/0/public/OHLC?pair=${pairCode}&interval=${OHLC_INTERVAL_MIN}`;
  const doc = await fetchJson(url);
  if (Array.isArray(doc?.error) && doc.error.length > 0) {
    throw new Error(`Kraken OHLC ${symbol}: ${doc.error.join(', ')}`);
  }
  const result = doc?.result ?? {};
  const rowsKey = Object.keys(result).find((k) => k !== 'last' && Array.isArray(result[k]));
  const rows = rowsKey ? result[rowsKey] : [];
  const closes = [];
  for (const row of rows) {
    const close = Number(Array.isArray(row) ? row[4] : (row?.close ?? row?.c));
    if (Number.isFinite(close) && close > 0) closes.push(close);
  }
  return closes.slice(-MAX_CLOSES_USED);
}

// ---------------------------------------------------------------------------
// Signal and portfolio sizing (pure functions)
// ---------------------------------------------------------------------------

function sampleStdev(values) {
  if (values.length < 2) return 0;
  let sum = 0;
  for (const v of values) sum += v;
  const mean = sum / values.length;
  let sq = 0;
  for (const v of values) sq += (v - mean) ** 2;
  return Math.sqrt(sq / (values.length - 1));
}

export function computeMomentumSignal(closes) {
  if (!Array.isArray(closes) || closes.length < MIN_CLOSES_REQUIRED) return null;
  const clean = closes.filter((c) => Number.isFinite(c) && c > 0);
  if (clean.length < MIN_CLOSES_REQUIRED) return null;

  const logRets = [];
  for (let i = 1; i < clean.length; i++) {
    logRets.push(Math.log(clean[i] / clean[i - 1]));
  }
  const recentRets = logRets.slice(-VOL_WINDOW_HOURS);
  const hourlyVol = Math.max(sampleStdev(recentRets), MIN_HOURLY_VOL);
  const lastLog = Math.log(clean[clean.length - 1]);

  let weighted = 0;
  let activeWeight = 0;
  for (const model of HORIZON_MODELS) {
    if (clean.length <= model.hours) continue;
    const pastLog = Math.log(clean[clean.length - 1 - model.hours]);
    const logReturn = lastLog - pastLog;
    const expectedMove = hourlyVol * Math.sqrt(model.hours);
    const zScore = expectedMove > 0 ? logReturn / expectedMove : 0;
    weighted += model.weight * Math.tanh(zScore / model.squash);
    activeWeight += model.weight;
  }

  const score = activeWeight > 0 ? clamp(weighted / activeWeight, -1, 1) : 0;
  const annualVol = Math.max(hourlyVol * Math.sqrt(24 * 365), MIN_ANNUAL_VOL_FOR_SIZING);
  return { score, hourlyVol, annualVol };
}

export function drawdownBudgetScale(drawdown) {
  if (drawdown >= DRAWDOWN_GO_FLAT) return 0;
  if (drawdown >= DRAWDOWN_DE_RISK) return DE_RISK_BUDGET_SCALE;
  return 1;
}

export function computeTargetWeights(symbolStats, budgetScale) {
  const raw = symbolStats.map((item) => {
    const score = item.signal.score;
    if (!(score > DEAD_ZONE_SCORE) || budgetScale <= 0) {
      return { symbol: item.symbol, score, annualVol: item.signal.annualVol, weight: 0 };
    }
    const volScaled = score * (FULL_SIGNAL_ANNUAL_VOL / item.signal.annualVol);
    const weight = clamp(volScaled, 0, MAX_SINGLE_ASSET_WEIGHT) * budgetScale;
    return {
      symbol: item.symbol,
      score,
      annualVol: item.signal.annualVol,
      weight: clamp(weight, 0, MAX_SINGLE_ASSET_WEIGHT),
    };
  });

  const gross = raw.reduce((sum, r) => sum + r.weight, 0);
  if (gross > MAX_GROSS_WEIGHT) {
    const ratio = MAX_GROSS_WEIGHT / gross;
    for (const r of raw) r.weight *= ratio;
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Quantity and notional formatting (strict precision, never over-held)
// ---------------------------------------------------------------------------

function qtyUnitsFloor(qty) {
  if (!Number.isFinite(qty) || qty <= 0) return 0n;
  return BigInt(Math.floor(qty * Number(QTY_SCALE)));
}

function qtyUnitsToText(units) {
  if (units <= 0n) return '0';
  const whole = units / QTY_SCALE;
  const frac = (units % QTY_SCALE).toString().padStart(6, '0').replace(/0+$/, '');
  return frac.length > 0 ? `${whole.toString()}.${frac}` : whole.toString();
}

function formatPartialSellQty(requestedQty, heldQty) {
  let units = qtyUnitsFloor(Math.min(requestedQty, heldQty));
  let text = qtyUnitsToText(units);
  while (units > 0n && Number(text) > heldQty) {
    units -= 1n;
    text = qtyUnitsToText(units);
  }
  return text;
}

function formatFullExitQty(held) {
  // Preserve the venue's exact quantity string whenever it already satisfies the
  // <= 6 decimal-place plain decimal contract and never exceeds numeric holdings.
  const raw = held.rawText;
  if (/^\d+(\.\d{1,6})?$/.test(raw)) {
    const numeric = Number(raw);
    if (numeric > 0 && numeric <= held.qty) return raw;
  }
  return formatPartialSellQty(held.qty, held.qty);
}

function formatUsdNotionalFloor(amountUsd, capUsd) {
  const bounded = Math.max(0, Math.min(amountUsd, capUsd));
  const cents = Math.floor(bounded * 100);
  if (cents <= 0) return '0.00';
  const whole = Math.floor(cents / 100);
  const frac = String(cents % 100).padStart(2, '0');
  return `${whole}.${frac}`;
}

// ---------------------------------------------------------------------------
// Persistent state (atomic temp-file + rename)
// ---------------------------------------------------------------------------

function loadState(filePath) {
  const fallback = {
    seq: 0,
    hwm: 0,
    last_equity: 0,
    last_tick: null,
    created_at: new Date().toISOString(),
    updated_at: null,
    orders_sent: 0,
    orders_refused: 0,
  };
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return fallback;
    const seq = Number(parsed.seq ?? parsed.sequence ?? 0);
    const hwm = Number(parsed.hwm ?? parsed.high_water_mark ?? 0);
    return {
      ...fallback,
      ...parsed,
      seq: Number.isFinite(seq) && seq >= 0 ? Math.floor(seq) : 0,
      hwm: Number.isFinite(hwm) && hwm > 0 ? hwm : 0,
      last_equity: Number(parsed.last_equity) > 0 ? Number(parsed.last_equity) : 0,
      orders_sent: Number(parsed.orders_sent) > 0 ? Math.floor(Number(parsed.orders_sent)) : 0,
      orders_refused: Number(parsed.orders_refused) > 0 ? Math.floor(Number(parsed.orders_refused)) : 0,
    };
  } catch {
    return fallback;
  }
}

function saveStateAtomic(filePath, state) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  try {
    writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Account and positions normalisation
// ---------------------------------------------------------------------------

function parseAccountEquity(rawAccount) {
  const source = rawAccount?.account && typeof rawAccount.account === 'object' ? rawAccount.account : rawAccount;
  const equity = Number(source?.equity ?? source?.portfolio_value);
  const cash = Number(source?.cash);
  return {
    equity: Number.isFinite(equity) ? equity : 0,
    cash: Number.isFinite(cash) && cash >= 0 ? cash : null,
  };
}

function parseSpotPositions(rawPositions) {
  const list = Array.isArray(rawPositions)
    ? rawPositions
    : (rawPositions?.items ?? rawPositions?.positions ?? rawPositions?.data ?? []);
  const map = new Map();
  if (!Array.isArray(list)) return map;

  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    if (item.asset_class && item.asset_class !== CRYPTO_ASSET_CLASS) continue;
    // Only positive spot long balances may be trimmed or exited; ignore any short-side entries.
    const sideTag = String(item.side ?? '').toLowerCase();
    if (sideTag === 'short' || sideTag === 'sell') continue;
    const symbol = String(item.symbol ?? '').toUpperCase();
    if (!symbol) continue;
    const rawQty = item.qty ?? item.quantity ?? '0';
    const qty = Number(rawQty);
    if (!Number.isFinite(qty) || qty <= 0) continue;
    map.set(symbol, { qty, rawText: String(rawQty) });
  }
  return map;
}

// ---------------------------------------------------------------------------
// One trading cycle
// ---------------------------------------------------------------------------

export async function runTradingCycle(config, state) {
  const nowIso = new Date().toISOString();

  // 1. Account equity and current spot positions from predicted.gg.
  let equity = 0;
  let cashAvailable = null;
  let positions = new Map();

  if (config.dryRun) {
    // Dry-run evaluates and logs without placing orders. Use live account context when
    // reachable, otherwise fall back to a simulated equity so dry-run works keyless.
    if (config.apiKey) {
      try {
        const [rawAccount, rawPositions] = await Promise.all([
          predictedApi(config, 'GET', '/v1/account'),
          predictedApi(config, 'GET', '/v1/positions'),
        ]);
        const parsedAcct = parseAccountEquity(rawAccount);
        equity = parsedAcct.equity;
        cashAvailable = parsedAcct.cash;
        positions = parseSpotPositions(rawPositions);
      } catch (err) {
        logWarn(`dry-run account snapshot unavailable (${redactSecret(err.message, config.apiKey)}); using simulated equity`);
      }
    }
    if (!(equity > 0)) {
      equity = state.last_equity > 0 ? state.last_equity : DEFAULT_DRY_RUN_EQUITY;
      cashAvailable = equity;
      positions = new Map();
      logInfo(`dry-run using simulated equity=${equity.toFixed(2)}`);
    }
  } else {
    const [rawAccount, rawPositions] = await Promise.all([
      predictedApi(config, 'GET', '/v1/account'),
      predictedApi(config, 'GET', '/v1/positions'),
    ]);
    const parsedAcct = parseAccountEquity(rawAccount);
    equity = parsedAcct.equity;
    cashAvailable = parsedAcct.cash;
    positions = parseSpotPositions(rawPositions);
    if (!Number.isFinite(equity) || equity <= 0) {
      throw new Error(`account equity unavailable or non-positive (${equity})`);
    }
  }

  // 2. High-water mark and drawdown-based risk budget.
  if (!(state.hwm > 0) || equity > state.hwm) state.hwm = equity;
  const drawdown = state.hwm > 0 ? clamp(1 - equity / state.hwm, 0, 1) : 0;
  const budgetScale = drawdownBudgetScale(drawdown);

  // 3. Market data and per-symbol signals. A symbol is skipped on wide spreads,
  //    missing quotes, or missing/insufficient candles.
  const quotes = await fetchKrakenQuotes(config.symbols);
  const symbolStats = [];
  for (const symbol of config.symbols) {
    const quote = quotes.get(symbol);
    if (!quote) {
      logInfo(`${symbol} skipped: no valid Kraken ticker quote`);
      continue;
    }
    if (quote.spreadFraction > MAX_SPREAD_FRACTION) {
      logInfo(`${symbol} skipped: spread ${(quote.spreadFraction * 100).toFixed(3)}% exceeds limit`);
      continue;
    }
    let closes;
    try {
      closes = await fetchKrakenHourlyCloses(symbol);
    } catch (err) {
      logInfo(`${symbol} skipped: candles unavailable (${redactSecret(err.message, config.apiKey)})`);
      continue;
    }
    const signal = computeMomentumSignal(closes);
    if (!signal) {
      logInfo(`${symbol} skipped: insufficient hourly candles (${closes.length})`);
      continue;
    }
    symbolStats.push({ symbol, mid: quote.mid, spreadFraction: quote.spreadFraction, signal });
  }

  const targets = computeTargetWeights(symbolStats, budgetScale);
  const statsBySymbol = new Map(symbolStats.map((s) => [s.symbol, s]));
  const grossTarget = targets.reduce((sum, t) => sum + t.weight, 0);

  logInfo(
    `cycle equity=${equity.toFixed(2)} hwm=${state.hwm.toFixed(2)} dd=${(drawdown * 100).toFixed(2)}% ` +
      `riskScale=${budgetScale} grossTarget=${(grossTarget * 100).toFixed(1)}% | ` +
      (targets.length > 0
        ? targets
            .map((t) => `${t.symbol}:score=${t.score.toFixed(3)},w=${(t.weight * 100).toFixed(2)}%`)
            .join(' ')
        : 'no eligible symbols'),
  );

  // 4. Rebalance toward targets within order size and fee-awareness constraints.
  const maxOrderNotional = Math.min(MAX_ORDER_EQUITY_FRAC, VENUE_ORDER_LIMIT_FRAC) * equity;
  const minRebalanceNotional = Math.max(MIN_REBALANCE_USD, MIN_REBALANCE_EQUITY_FRAC * equity);

  for (const target of targets) {
    const symbol = target.symbol;
    const market = statsBySymbol.get(symbol);
    if (!market) continue;
    const mid = market.mid;
    const held = positions.get(symbol) ?? { qty: 0, rawText: '0' };
    const heldNotional = held.qty * mid;
    const targetNotional = target.weight * equity;
    const deltaNotional = targetNotional - heldNotional;
    const fullExit = target.weight <= 0 && held.qty > 0;

    if (!fullExit && Math.abs(deltaNotional) < minRebalanceNotional) {
      continue; // fee band: change is too small to be worth crossing the spread + taker fee
    }

    let orderBody = null;
    if (fullExit) {
      const qtyText = formatFullExitQty(held);
      if (!(Number(qtyText) > 0) || Number(qtyText) > held.qty) continue;
      orderBody = {
        client_order_id: '',
        symbol,
        asset_class: CRYPTO_ASSET_CLASS,
        side: 'sell',
        type: 'market',
        time_in_force: 'gtc',
        qty: qtyText,
      };
    } else if (deltaNotional > 0) {
      const cashCap = cashAvailable !== null ? Math.max(0, cashAvailable) : maxOrderNotional;
      const clipCap = Math.min(maxOrderNotional, cashCap);
      const notionalText = formatUsdNotionalFloor(deltaNotional, clipCap);
      const notionalValue = Number(notionalText);
      if (!(notionalValue >= MIN_VENUE_NOTIONAL_USD) || notionalValue > maxOrderNotional) {
        continue;
      }
      orderBody = {
        client_order_id: '',
        symbol,
        asset_class: CRYPTO_ASSET_CLASS,
        side: 'buy',
        type: 'market',
        time_in_force: 'gtc',
        notional: notionalText,
      };
    } else if (deltaNotional < 0) {
      const sellNotionalCap = Math.min(-deltaNotional, maxOrderNotional, heldNotional);
      const sellQty = formatPartialSellQty(sellNotionalCap / mid, held.qty);
      if (!(Number(sellQty) > 0) || Number(sellQty) > held.qty) continue;
      orderBody = {
        client_order_id: '',
        symbol,
        asset_class: CRYPTO_ASSET_CLASS,
        side: 'sell',
        type: 'market',
        time_in_force: 'gtc',
        qty: sellQty,
      };
    }

    if (!orderBody) continue;

    state.seq += 1;
    orderBody.client_order_id = `mf1.${config.commit8}.${state.seq}`;
    const sizeDesc = orderBody.notional ? `notional=$${orderBody.notional}` : `qty=${orderBody.qty}`;
    const label = `${orderBody.side} ${symbol} ${sizeDesc} id=${orderBody.client_order_id}`;

    if (config.dryRun) {
      logInfo(`DRY_RUN would send ${label}`);
      state.orders_sent += 1;
      if (orderBody.side === 'buy' && cashAvailable !== null) {
        cashAvailable = Math.max(0, cashAvailable - Number(orderBody.notional));
      }
      continue;
    }

    try {
      const response = await predictedApi(config, 'POST', '/v1/orders', orderBody);
      const status = response?.order?.status ?? response?.status ?? 'submitted';
      const venueOrderId = response?.order?.id ?? response?.id ?? response?.receipt?.order_id ?? '';
      logInfo(`order placed ${label} venueOrder=${venueOrderId} status=${status}`);
      state.orders_sent += 1;
      if (orderBody.side === 'buy' && cashAvailable !== null) {
        cashAvailable = Math.max(0, cashAvailable - Number(orderBody.notional));
      }
    } catch (err) {
      // A refused order (venue limit, insufficient cash, bad qty, etc.) is logged and
      // never aborts the cycle or stops the bot.
      state.orders_refused += 1;
      logWarn(`order refused ${label}: ${redactSecret(err.message, config.apiKey)}`);
    } finally {
      // Persist seq after every live attempt so a restart never reuses a client_order_id.
      saveStateAtomic(config.statePath, state);
    }
  }

  state.last_equity = equity;
  state.last_tick = nowIso;
  state.updated_at = new Date().toISOString();
  saveStateAtomic(config.statePath, state);
}

// ---------------------------------------------------------------------------
// Entrypoint and scheduling loop
// ---------------------------------------------------------------------------

function readConfigFromEnv() {
  const dryRun = envValue('DRY_RUN') === '1';
  const once = envValue('ONCE') === '1';
  const apiKey = envValue('CT_API_KEY') || envValue('PREDICTED_API_KEY');
  const commitRaw = envValue('RACE_COMMIT8');

  if (!dryRun && !apiKey) {
    throw new Error('CT_API_KEY or PREDICTED_API_KEY is required unless DRY_RUN=1');
  }
  if (!dryRun && !commitRaw) {
    throw new Error('RACE_COMMIT8 (8 hex characters) is required unless DRY_RUN=1');
  }
  if (commitRaw && !/^[0-9a-fA-F]{8}$/.test(commitRaw)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hexadecimal characters');
  }

  const pollRaw = Number(envValue('POLL_INTERVAL_SEC'));
  const pollSec = Number.isFinite(pollRaw) && pollRaw > 0 ? Math.max(30, pollRaw) : 300;
  const apiBase = (envValue('PREDICTED_API_URL') || DEFAULT_PREDICTED_BASE).replace(/\/+$/, '');
  const statePath = envValue('BOT_STATE') || join(homedir(), '.makefun-bot', 'predicted-crypto-week-02', 'state.json');

  return {
    config: {
      apiKey,
      apiBase,
      commit8: commitRaw || '00000000',
      symbols: parseSymbolList(envValue('TRADE_SYMBOLS')),
      statePath,
      dryRun,
      once,
    },
    pollSec,
  };
}

async function main() {
  const { config, pollSec } = readConfigFromEnv();
  const state = loadState(config.statePath);

  if (config.once) {
    try {
      await runTradingCycle(config, state);
    } catch (err) {
      logWarn(`ONCE cycle failed: ${redactSecret(err.message, config.apiKey)}`);
      try {
        saveStateAtomic(config.statePath, state);
      } catch {
        // state persistence is best-effort on a failed cycle
      }
      process.exitCode = 1;
    }
    return;
  }

  logInfo(`starting loop: interval=${pollSec}s symbols=${config.symbols.join(',')} dryRun=${config.dryRun}`);
  let consecutiveFailures = 0;
  const baseWaitMs = pollSec * 1000;
  const maxBackoffMs = Math.max(30 * 60 * 1000, baseWaitMs);

  for (;;) {
    try {
      await runTradingCycle(config, state);
      consecutiveFailures = 0;
    } catch (err) {
      consecutiveFailures += 1;
      logWarn(
        `cycle failed (${consecutiveFailures} consecutive): ${redactSecret(err.message, config.apiKey)}`,
      );
      try {
        saveStateAtomic(config.statePath, state);
      } catch {
        // keep loop alive even if state persistence fails
      }
    }

    const waitMs =
      consecutiveFailures === 0
        ? baseWaitMs
        : Math.min(baseWaitMs * 2 ** Math.min(consecutiveFailures, 5), maxBackoffMs);
    await sleep(Math.max(baseWaitMs, waitMs));
  }
}

const isDirectRun =
  Array.isArray(process.argv) &&
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  main().catch((err) => {
    console.error(`fatal: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
