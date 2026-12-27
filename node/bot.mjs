// Langit Merah Week Perps — live crypto perpetuals bot for predicted-perps-week-01.
// Node 22+, standard library only. Runs on the entrant's own machine against
// https://api.predicted.gg (paper money), tagging every race order
// client_order_id "mf1.<commit8>.<n>".
//
// Strategy (built for MPPM gamma=10, which punishes variance hard):
//   - Universe: BTC / ETH / SOL perpetuals only (<BASE>-PERP.HYPERLIQUID,
//     asset_class "crypto"). No spot orders ever, so out_of_class_fills stays 0
//     (the resting BTC-USD bind order at $1 never fills).
//   - Signal: fast (4) vs slow (12) moving-average spread on one-minute
//     Hyperliquid public mids, gathered by this bot (predicted.gg sends no
//     market prices). Long-or-flat only; no shorts, no leverage chase.
//   - Tiny steady sizing: at most MAX_POSITION_FRAC (default 4%) of equity
//     per symbol, half of that while the tape is neutral, flat while it falls.
//     Total notional therefore stays <= 12% of equity (<< 1x, far from the 5x
//     cap and from any liquidation), which keeps daily swings small.
//   - Beta gate: while BTC's own signal is bearish, ETH/SOL targets are
//     halved, so the book leans defensive when the market leader falls.
//   - Drawdown guard (revision after the first live hours): track peak
//     equity; past 0.5% drawdown every target halves, past 1.5% the book
//     goes flat, because MPPM gamma=10 punishes a deepening drawdown far
//     more than it rewards staying invested through one.
//   - Price-feed resilience (same revision): the public mids endpoint
//     rate-limits (HTTP 429) roughly every third minute, so a failed fetch
//     retries once after a short pause and then falls back to the last
//     good prices for a few minutes instead of skipping the whole cycle.
//     Stale prices never enter the signal history, so a repeated cached
//     price cannot fake a flat tape.
//   - Tranche entries/exits: each tick moves at most TRANCHE_FRAC (default 1%
//     of equity) per symbol toward its target, with a small rebalance band,
//     so fills accumulate steadily instead of one lumpy order.
//
// Required environment (never commit keys):
//   CT_API_KEY        API key for the bound predicted.gg agent
//   RACE_COMMIT8      First 8 hex chars of the submitted git commit SHA
// Optional: PREDICTED_API_URL / CT_API_URL (default https://api.predicted.gg),
//   TRADE_SYMBOLS, POLL_INTERVAL_SEC (60), MAX_POSITION_FRAC (0.04),
//   NEUTRAL_FRAC (0.5), TRANCHE_FRAC (0.01), REBALANCE_BAND_FRAC (0.0025),
//   SIGNAL_THRESHOLD (0.0015), PRICE_FEED_URL, REFERENCE_PRICES,
//   REFERENCE_PRICE, ONCE=1 for a single cycle.

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const ASSET_CLASS = 'crypto';
const TIME_IN_FORCE = 'gtc';
const QTY_DECIMALS = 6;

function requiredEnv(names) {
  for (const name of names) {
    const val = process.env[name]?.trim();
    if (val) return val;
  }
  throw new Error(`Missing required environment variable: ${names.join(' or ')}`);
}

function envFrac(name, fallback, min, max) {
  const n = Number(process.env[name] ?? fallback);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 400)}`);
  return JSON.parse(body);
}

async function fetchJson(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}

function parseReferencePrices() {
  const out = new Map();
  const raw = process.env.REFERENCE_PRICES?.trim();
  if (!raw) return out;
  if (raw.startsWith('{')) {
    for (const [k, v] of Object.entries(JSON.parse(raw))) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) out.set(k.trim(), n);
    }
    return out;
  }
  for (const pair of raw.split(',')) {
    const [sym, val] = pair.split('=');
    const n = Number(val);
    if (sym?.trim() && Number.isFinite(n) && n > 0) out.set(sym.trim(), n);
  }
  return out;
}

async function ownPrice(state, symbol) {
  if (state.priceFeedUrl) {
    const doc = await fetchJson(state.priceFeedUrl.replaceAll('{symbol}', encodeURIComponent(symbol)));
    const candidate = Number(doc?.[symbol] ?? doc?.mid ?? doc?.last ?? doc?.price ?? doc?.bid);
    if (Number.isFinite(candidate) && candidate > 0) return candidate;
  }
  return state.referencePrices.get(symbol) ?? state.referencePrice;
}

/** Hyperliquid public mids: BTC-PERP.HYPERLIQUID is its coin BTC. */
async function fetchPublicPrices(symbols) {
  let mids;
  try {
    mids = await fetchJson('https://api.hyperliquid.xyz/info', {
      method: 'POST',
      body: JSON.stringify({ type: 'allMids' }),
    });
  } catch (err) {
    // The public endpoint rate-limits in bursts; one short retry usually
    // lands, and the caller still has the last-good cache behind this.
    if (!/HTTP 429/.test(err.message)) throw err;
    await new Promise((r) => setTimeout(r, 2500));
    mids = await fetchJson('https://api.hyperliquid.xyz/info', {
      method: 'POST',
      body: JSON.stringify({ type: 'allMids' }),
    });
  }
  const prices = new Map();
  for (const symbol of symbols) {
    const coin = symbol.match(/^(.+)-PERP\.HYPERLIQUID$/)?.[1];
    const mid = Number(mids[coin]);
    if (Number.isFinite(mid) && mid > 0) prices.set(symbol, mid);
  }
  return prices;
}

/** Fast-vs-slow average spread; null until 12 prices are gathered. */
function computeSignal(closes, threshold) {
  if (closes.length < 12) return null;
  const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const diff = (mean(closes.slice(-4)) - mean(closes.slice(-12))) / mean(closes.slice(-12));
  if (diff > threshold) return 1;
  if (diff < -threshold) return -1;
  return 0;
}

function floorQty(qty) {
  const scale = 10 ** QTY_DECIMALS;
  return (Math.floor(qty * scale + 1e-9) / scale).toFixed(QTY_DECIMALS);
}

async function step(state) {
  const [account, posList] = await Promise.all([
    apiJson(state.baseUrl, state.apiKey, '/v1/account'),
    apiJson(state.baseUrl, state.apiKey, '/v1/positions'),
  ]);
  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('Account equity unavailable or non-positive');
  // Drawdown guard: halve every target past 0.5% below peak equity, go
  // flat past 1.5%. Peak only ratchets up, so recovery re-arms sizing.
  state.peakEquity = Math.max(state.peakEquity ?? equity, equity);
  const drawdown = 1 - equity / state.peakEquity;
  const ddScale = drawdown > 0.015 ? 0 : drawdown > 0.005 ? 0.5 : 1;
  const positions = new Map(
    (posList.items ?? []).map((p) => [String(p.symbol), { qty: Number(p.qty ?? 0), qtyText: String(p.qty ?? '0') }]),
  );

  let publicPrices = null;
  let pricesStale = false;
  if (state.usePublicPrices) {
    try {
      publicPrices = await fetchPublicPrices(state.symbols);
      state.lastPrices = { at: Date.now(), prices: publicPrices };
    } catch (err) {
      const cached = state.lastPrices;
      if (cached && Date.now() - cached.at <= 5 * state.pollSec * 1000) {
        // Trade on the last good mids for a few minutes rather than sit
        // out whole cycles; the stale flag keeps them out of the signal
        // history below.
        publicPrices = cached.prices;
        pricesStale = true;
        console.warn(
          `[${new Date().toISOString()}] price source failed (${err.message}), using cached mids ` +
            `${Math.round((Date.now() - cached.at) / 1000)}s old`,
        );
      } else {
        console.error(`[${new Date().toISOString()}] price source failed, cycle skipped: ${err.message}`);
        return;
      }
    }
  }

  // First pass: gather prices and signals for every symbol, so the BTC beta
  // gate can see the leader before any order is sized.
  const view = new Map();
  for (const symbol of state.symbols) {
    let price;
    let why = 'no price';
    try {
      price = publicPrices ? publicPrices.get(symbol) : await ownPrice(state, symbol);
    } catch (err) {
      why = `price feed failed (${err.message})`;
    }
    if (!price) {
      console.warn(`[${new Date().toISOString()}] ${symbol} skipped this cycle: ${why}`);
      continue;
    }
    const last = state.history.get(symbol);
    const hist = last && Date.now() - last.at <= 4 * state.pollSec * 1000 ? last.prices : [];
    if (!pricesStale) {
      hist.push(price);
      if (hist.length > 32) hist.shift();
      state.history.set(symbol, { at: Date.now(), prices: hist });
    }
    view.set(symbol, { price, signal: computeSignal(hist, state.signalThreshold), samples: hist.length });
  }

  const btcSignal = view.get('BTC-PERP.HYPERLIQUID')?.signal ?? null;
  const summary = [];

  for (const symbol of state.symbols) {
    const v = view.get(symbol);
    if (!v) continue;
    const pos = positions.get(symbol) ?? { qty: 0, qtyText: '0' };
    const currentValue = pos.qty * v.price;
    if (v.signal === null) {
      summary.push(`${symbol} warming ${v.samples}/12 px=${v.price}`);
      continue; // Hold what is open until a signal exists.
    }
    let targetFrac = v.signal > 0 ? state.maxPosFrac : v.signal === 0 ? state.maxPosFrac * state.neutralFrac : 0;
    if (btcSignal === -1 && symbol !== 'BTC-PERP.HYPERLIQUID') targetFrac *= 0.5;
    targetFrac *= ddScale;
    const targetNotional = equity * targetFrac;
    let delta = targetNotional - currentValue;
    summary.push(
      `${symbol} px=${v.price} sig=${v.signal} held=$${currentValue.toFixed(0)} target=$${targetNotional.toFixed(0)}`,
    );
    if (Math.abs(delta) < equity * state.bandFrac) continue;
    // Tranche cap: move at most TRANCHE_FRAC of equity per tick per symbol.
    const cap = equity * state.trancheFrac;
    delta = Math.max(-cap, Math.min(cap, delta));

    state.seq += 1;
    const clientOrderId = `mf1.${state.commit8}.${state.seq}`;
    let orderRequest;
    if (delta > 0) {
      orderRequest = {
        client_order_id: clientOrderId,
        symbol,
        asset_class: ASSET_CLASS,
        side: 'buy',
        type: 'market',
        notional: delta.toFixed(2),
        time_in_force: TIME_IN_FORCE,
      };
    } else {
      const closing = targetNotional === 0 && Math.abs(delta) >= currentValue - 1e-9;
      const sellQty = closing ? pos.qtyText : floorQty(Math.min(pos.qty, Math.abs(delta) / v.price));
      if (!(Number(sellQty) > 0)) continue;
      orderRequest = {
        client_order_id: clientOrderId,
        symbol,
        asset_class: ASSET_CLASS,
        side: 'sell',
        type: 'market',
        qty: sellQty,
        time_in_force: TIME_IN_FORCE,
      };
    }

    let accepted;
    try {
      accepted = await apiJson(state.baseUrl, state.apiKey, '/v1/orders', {
        method: 'POST',
        body: JSON.stringify(orderRequest),
      });
    } catch (err) {
      console.error(`[${new Date().toISOString()}] ${symbol} order refused: ${err.message}`);
      continue;
    }
    const orderStatus = accepted.order?.status ?? 'accepted';
    const orderId = accepted.receipt?.order_id ?? accepted.order?.id ?? '';
    const sizeDesc = orderRequest.notional ? `$${orderRequest.notional}` : orderRequest.qty;
    console.log(
      `[${new Date().toISOString()}] ${orderRequest.side} ${sizeDesc} ${symbol} id=${clientOrderId} order=${orderId} status=${orderStatus}`,
    );
  }
  console.log(
    `[${new Date().toISOString()}] equity=$${equity.toFixed(2)} dd=${(drawdown * 100).toFixed(2)}% ` +
      `ddScale=${ddScale}${pricesStale ? ' stalePrices=1' : ''} ${summary.join(' | ')}`,
  );
}

async function main() {
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = requiredEnv(['CT_API_KEY']);
  const commit8 = requiredEnv(['RACE_COMMIT8']).toLowerCase();
  if (!COMMIT8_RE.test(commit8)) throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from your submitted commit SHA');
  const symbols = (process.env.TRADE_SYMBOLS ?? 'BTC-PERP.HYPERLIQUID,ETH-PERP.HYPERLIQUID,SOL-PERP.HYPERLIQUID')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const priceFeedUrl = process.env.PRICE_FEED_URL?.trim() || '';
  const referencePrices = parseReferencePrices();
  const refSingle = Number(process.env.REFERENCE_PRICE ?? '');
  const referencePrice = Number.isFinite(refSingle) && refSingle > 0 ? refSingle : null;

  const state = {
    baseUrl,
    apiKey,
    commit8,
    symbols,
    pollSec: Math.max(10, Number(process.env.POLL_INTERVAL_SEC) || 60),
    maxPosFrac: envFrac('MAX_POSITION_FRAC', 0.04, 0.005, 0.25),
    neutralFrac: envFrac('NEUTRAL_FRAC', 0.5, 0, 1),
    trancheFrac: envFrac('TRANCHE_FRAC', 0.01, 0.001, 0.25),
    bandFrac: envFrac('REBALANCE_BAND_FRAC', 0.0025, 0.0001, 0.05),
    signalThreshold: envFrac('SIGNAL_THRESHOLD', 0.0015, 0.0001, 0.05),
    usePublicPrices: !priceFeedUrl && !process.env.REFERENCE_PRICES?.trim() && referencePrice === null,
    priceFeedUrl,
    referencePrices,
    referencePrice,
    // Clock-based start so a restarted bot never reuses a client_order_id.
    seq: Math.floor(Date.now() / 1000),
    history: new Map(),
    lastPrices: null,
    peakEquity: null,
  };
  console.log(
    `Starting Langit Merah Week Perps bot (symbols=${symbols.join(',')}, commit8=${commit8}, ` +
      `maxPosFrac=${state.maxPosFrac}, trancheFrac=${state.trancheFrac}, poll=${state.pollSec}s)`,
  );

  while (true) {
    try {
      await step(state);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
    }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, state.pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
