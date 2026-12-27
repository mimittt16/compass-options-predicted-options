// Compass Options: live options paper bot for predicted-options-all-week-01.
// Node 22, standard library only. Runs on our own infrastructure against
// https://api.predicted.gg; contract quotes and greeks come from
// Deribit's public API (predicted.gg serves no quotes). Paper only.
//
// Strategy (designed with Devin, 2026-12-28; MPPM gamma=10): Deribit
// only, long one slightly in-the-money BTC or ETH option (delta about
// 0.65, 29JAN27 expiry so theta stays small past the deadline) in the
// direction of a confirmed 2h+8h trend. Premium at risk is capped at
// 2% of equity per position and $3,000 of total buys for the race, so
// the worst case is bounded and liquidation is impossible on a fully
// paid long. US listed options are skipped: without an OPRA feed we
// cannot price them safely, and one fill would move the whole entry
// onto the NYSE grid. Exits on premium stop, take-profit, trailing
// give-back, trend flip, max hold, a UTC day-stop, and a flat book
// before the deadline.
//
// Env: CT_API_KEY, RACE_COMMIT8 (required); PREDICTED_API_URL/CT_API_URL,
// BOT_STATE_FILE, POLL_INTERVAL_SEC, ONCE=1, DRY_RUN=1 (optional).

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const UNDERLYINGS = [
  { coin: 'BTC', kraken: 'XBTUSD', prefix: 'BTC_USDC', step: 0.01, decimals: 2,
    thr2: 0.0065, thr8: 0.015, ivMax: 90 },
  { coin: 'ETH', kraken: 'ETHUSD', prefix: 'ETH_USDC', step: 0.1, decimals: 1,
    thr2: 0.0085, thr8: 0.020, ivMax: 115 },
];
export const EXPIRY = '29JAN27';
export const DELTA_TARGET = 0.65;
export const PREMIUM_FRAC = 0.02;      // max premium per position, fraction of equity
export const TOTAL_BUY_CAP = 3000;     // max total premium bought in the race, USD
export const STOP = -0.22;             // exit at -22% on premium (bid vs debit)
export const TAKE_PROFIT = 0.45;       // exit at +45%
export const TRAIL_ARM = 0.25;         // trailing arms after +25%
export const TRAIL_GIVEBACK = 0.12;    // exit 12 points below the peak return
export const MAX_HOLD_MS = 36 * 3600_000;
export const COOLDOWN_MS = 4 * 3600_000;
export const DAY_STOP = -0.0065;       // flatten + pause for the UTC day at -0.65%
export const DEADLINE_MS = Date.parse('2027-01-04T21:30:00Z');
export const NO_ENTRY_MS = Date.parse('2027-01-04T12:00:00Z');
export const FALLBACK_MS = Date.parse('2027-01-02T12:00:00Z');

/** Signed trend direction from hourly closes (oldest first), or 0. */
export function trendDirection(closes, spec) {
  if (!closes || closes.length < 9) return 0;
  const last = closes.at(-1);
  const r2 = last / closes.at(-3) - 1;
  const r8 = last / closes.at(-9) - 1;
  if (r2 >= spec.thr2 && r8 >= spec.thr8) return 1;
  if (r2 <= -spec.thr2 && r8 <= -spec.thr8) return -1;
  return 0;
}

/** 2h/8h returns from hourly closes, for ranking and flips. */
export function returns(closes) {
  if (!closes || closes.length < 9) return { r2: 0, r8: 0 };
  const last = closes.at(-1);
  return { r2: last / closes.at(-3) - 1, r8: last / closes.at(-9) - 1 };
}

/** Premium return exit check: stop, take-profit, then trailing. */
export function exitReason(entry, bid) {
  if (!entry || !(bid > 0)) return null;
  const ret = bid / entry.debit - 1;
  if (ret <= STOP) return 'premium-stop';
  if (ret >= TAKE_PROFIT) return 'take-profit';
  if (entry.peak >= TRAIL_ARM && ret <= entry.peak - TRAIL_GIVEBACK) return 'trailing';
  return null;
}

/** Quantity in coin steps that a premium budget buys at the ask. */
export function qtyForBudget(budget, ask, spec) {
  if (!(ask > 0) || !(budget > 0)) return 0;
  const steps = Math.floor(budget / ask / spec.step + 1e-9);
  return Number((steps * spec.step).toFixed(spec.decimals));
}

/** Split a quantity into staged orders of whole steps. */
export function splitQty(qty, spec, parts = 3) {
  const steps = Math.round(qty / spec.step);
  if (steps <= 0) return [];
  const n = Math.min(parts, steps);
  const base = Math.floor(steps / n);
  const out = [];
  let left = steps;
  for (let i = 0; i < n; i += 1) {
    const take = i === n - 1 ? left : base;
    out.push(Number((take * spec.step).toFixed(spec.decimals)));
    left -= take;
  }
  return out.filter((q) => q > 0);
}

function loadState(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return { seq: Math.floor(Date.now() / 1000), day: '', dayStartEquity: 0,
      stoodDownDay: '', entry: null, cooldownUntil: 0, confirm: {},
      ordersPlaced: 0, totalBought: 0 };
  }
}

function saveState(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(state, null, 1));
}

async function fetchJson(url, init = {}, timeoutMs = 20_000) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).host}: ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

function api(ctx, path, init = {}) {
  return fetchJson(`${ctx.baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    headers: { accept: 'application/json', 'content-type': 'application/json',
      authorization: `Bearer ${ctx.apiKey}`, ...(init.headers ?? {}) },
  }, 30_000);
}

/** Kraken hourly closes for the underlying spot trend. */
async function hourlyCloses(spec) {
  const doc = await fetchJson(
    `https://api.kraken.com/0/public/OHLC?assetVersion=1&pair=${spec.kraken}&interval=60`);
  if (!doc.result) throw new Error(`Kraken OHLC: ${(doc.error ?? []).join(', ')}`);
  const rows = Object.values(doc.result)[0] ?? [];
  return rows.map((r) => Number(r[4])).filter((x) => Number.isFinite(x) && x > 0);
}

/** Deribit ticker for one contract: bid, ask, mark, IV, delta, index. */
async function deribitTicker(symbol) {
  const doc = await fetchJson(
    `https://www.deribit.com/api/v2/public/ticker?instrument_name=${encodeURIComponent(symbol)}`);
  const r = doc.result ?? {};
  return {
    bid: Number(r.best_bid_price), ask: Number(r.best_ask_price),
    mark: Number(r.mark_price), iv: Number(r.mark_iv),
    delta: Number(r.greeks?.delta), index: Number(r.index_price),
  };
}

/**
 * Pick the 29JAN27 contract nearest delta 0.65 for a direction: scan
 * strikes around the moneyness a 0.65 delta implies, keep the liquid
 * one with the tightest spread inside the delta band.
 */
async function pickContract(spec, dir, spot) {
  const kind = dir > 0 ? 'C' : 'P';
  const doc = await fetchJson(
    'https://www.deribit.com/api/v2/public/get_instruments?currency=USDC&kind=option&expired=false',
    {}, 30_000);
  const names = (doc.result ?? []).map((i) => i.instrument_name)
    .filter((n) => n.startsWith(`${spec.prefix}-${EXPIRY}-`) && n.endsWith(`-${kind}`));
  const strikes = names.map((n) => ({ name: n, strike: Number(n.split('-')[2]) }))
    .filter((s) => Number.isFinite(s.strike))
    .sort((a, b) => Math.abs(a.strike / spot - (dir > 0 ? 0.93 : 1.07)) -
      Math.abs(b.strike / spot - (dir > 0 ? 0.93 : 1.07)))
    .slice(0, 6);
  let best = null;
  for (const cand of strikes) {
    try {
      const t = await deribitTicker(cand.name);
      if (!(t.bid > 0) || !(t.ask > t.bid)) continue;
      const mid = (t.bid + t.ask) / 2;
      if ((t.ask - t.bid) / mid > 0.03) continue;          // spread cap 3% of mid
      if (Number.isFinite(t.iv) && t.iv > spec.ivMax) continue;
      const delta = Math.abs(t.delta);
      if (!(delta >= 0.50 && delta <= 0.80)) continue;
      const score = Math.abs(delta - DELTA_TARGET) + (t.ask - t.bid) / mid;
      if (!best || score < best.score) best = { symbol: cand.name, ...t, score };
    } catch { /* one bad ticker does not kill the scan */ }
  }
  return best;
}

async function placeOrder(ctx, order) {
  ctx.state.seq += 1;
  ctx.state.ordersPlaced = (ctx.state.ordersPlaced ?? 0) + 1;
  const clientOrderId = `mf1.${ctx.commit8}.${ctx.state.seq}`;
  const body = { client_order_id: clientOrderId, asset_class: 'option', type: 'market',
    time_in_force: 'day', ...order };
  saveState(ctx.statePath, ctx.state); // persist seq before sending: never reuse an id
  if (ctx.dryRun) {
    console.log(`[dry] ${JSON.stringify(body)}`);
    return { order: { status: 'dry' } };
  }
  const accepted = await api(ctx, '/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  console.log(`[${new Date().toISOString()}] ${body.side} ${body.qty} ${body.symbol} ` +
    `id=${clientOrderId} status=${accepted.order?.status ?? 'accepted'}`);
  return accepted;
}

async function closeEntry(ctx, pos, why) {
  const spec = UNDERLYINGS.find((u) => pos.symbol.startsWith(u.prefix)) ?? UNDERLYINGS[0];
  for (const qty of splitQty(Math.abs(pos.qty), spec, 2)) {
    await placeOrder(ctx, { symbol: pos.symbol, side: 'sell',
      qty: qty.toFixed(spec.decimals), position_effect: 'close' });
  }
  ctx.state.entry = null;
  ctx.state.cooldownUntil = Date.now() + COOLDOWN_MS;
  console.log(`[${new Date().toISOString()}] closed ${pos.symbol} (${why})`);
}

async function tick(ctx) {
  const [account, posList] = await Promise.all([
    api(ctx, '/v1/account'), api(ctx, '/v1/positions')]);
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('equity unavailable');
  const positions = (posList.items ?? [])
    .map((p) => ({ symbol: String(p.symbol), qty: Number(p.qty ?? 0) }))
    .filter((p) => p.qty !== 0);
  const now = Date.now();

  const today = new Date(now).toISOString().slice(0, 10);
  if (ctx.state.day !== today) {
    ctx.state.day = today;
    ctx.state.dayStartEquity = equity;
  }
  const dayPnl = equity / ctx.state.dayStartEquity - 1;
  if (dayPnl <= DAY_STOP && ctx.state.stoodDownDay !== today) {
    ctx.state.stoodDownDay = today;
    console.log(`[${new Date().toISOString()}] day stop (${(dayPnl * 100).toFixed(2)}%), flattening`);
  }
  const flattening = now >= DEADLINE_MS - 45 * 60_000;
  const standDown = flattening || ctx.state.stoodDownDay === today;

  const closes = {};
  for (const spec of UNDERLYINGS) closes[spec.coin] = await hourlyCloses(spec);
  console.log(`[${new Date().toISOString()}] equity=${equity.toFixed(2)} ` +
    `day=${(dayPnl * 100).toFixed(2)}% open=${positions.length} ` +
    `orders=${ctx.state.ordersPlaced ?? 0} bought=$${(ctx.state.totalBought ?? 0).toFixed(0)}` +
    `${standDown ? ' STAND-DOWN' : ''}`);

  // Manage the open position first; one position at a time.
  if (positions.length > 0) {
    const pos = positions[0];
    const entry = ctx.state.entry;
    try {
      const t = await deribitTicker(pos.symbol);
      if (entry && t.bid > 0) {
        entry.peak = Math.max(entry.peak ?? 0, t.bid / entry.debit - 1);
      }
      const spec = UNDERLYINGS.find((u) => pos.symbol.startsWith(u.prefix));
      const { r2 } = spec ? returns(closes[spec.coin]) : { r2: 0 };
      const flipped = entry && Math.sign(r2) !== Math.sign(entry.side) && Math.abs(r2) >= 0.005;
      const aged = entry && now - entry.openedAt >= MAX_HOLD_MS;
      const why = standDown ? 'flatten' : exitReason(entry, t.bid) ??
        (flipped ? 'trend-flip' : aged ? 'max-hold' : null);
      if (why) await closeEntry(ctx, pos, why);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] ${pos.symbol} manage failed: ${err.message}`);
    }
    saveState(ctx.statePath, ctx.state);
    return;
  }
  if (standDown || now >= NO_ENTRY_MS || now < (ctx.state.cooldownUntil ?? 0)) {
    saveState(ctx.statePath, ctx.state);
    return;
  }

  // Entries: strongest confirmed trend wins the single slot.
  const candidates = [];
  for (const spec of UNDERLYINGS) {
    const dir = trendDirection(closes[spec.coin], spec);
    const { r8 } = returns(closes[spec.coin]);
    const prev = ctx.state.confirm[spec.coin] ?? 0;
    ctx.state.confirm[spec.coin] = dir !== 0 && dir === Math.sign(prev) ? prev + dir : dir;
    const confirmed = Math.abs(ctx.state.confirm[spec.coin]) >= 2;
    // Fill-count fallback: late with almost no orders, follow the 8h
    // drift at reduced premium rather than risk ineligibility.
    const fallback = now >= FALLBACK_MS && (ctx.state.ordersPlaced ?? 0) < 6 &&
      Math.abs(r8) >= spec.thr8 / 2;
    if ((dir !== 0 && confirmed) || fallback) {
      candidates.push({ spec, dir: dir || Math.sign(r8),
        strength: Math.abs(r8) / spec.thr8, fallback: fallback && !confirmed });
    }
  }
  candidates.sort((a, b) => b.strength - a.strength);
  const cand = candidates[0];
  if (!cand) { saveState(ctx.statePath, ctx.state); return; }

  const spot = closes[cand.spec.coin].at(-1);
  const contract = await pickContract(cand.spec, cand.dir, spot);
  if (!contract) {
    console.log(`[${new Date().toISOString()}] no liquid ${cand.spec.coin} contract, skipping`);
    saveState(ctx.statePath, ctx.state);
    return;
  }
  const budget = Math.min(equity * PREMIUM_FRAC * (cand.fallback ? 0.75 : 1),
    TOTAL_BUY_CAP - (ctx.state.totalBought ?? 0));
  const qty = qtyForBudget(budget, contract.ask, cand.spec);
  if (!(qty >= cand.spec.step)) { saveState(ctx.statePath, ctx.state); return; }
  try {
    for (const part of splitQty(qty, cand.spec, 3)) {
      await placeOrder(ctx, { symbol: contract.symbol, side: 'buy',
        qty: part.toFixed(cand.spec.decimals), position_effect: 'open' });
    }
    ctx.state.totalBought = (ctx.state.totalBought ?? 0) + qty * contract.ask;
    ctx.state.entry = { symbol: contract.symbol, debit: contract.ask, peak: 0,
      side: cand.dir, openedAt: now };
    ctx.state.confirm[cand.spec.coin] = 0;
    console.log(`[${new Date().toISOString()}] opened ${contract.symbol} qty=${qty} ` +
      `ask=${contract.ask} delta=${contract.delta?.toFixed(2)} iv=${contract.iv?.toFixed(0)}`);
  } catch (err) {
    console.error(`[${new Date().toISOString()}] entry failed: ${err.message}`);
  }
  saveState(ctx.statePath, ctx.state);
}

async function main() {
  const apiKey = process.env.CT_API_KEY?.trim();
  const commit8 = process.env.RACE_COMMIT8?.trim().toLowerCase();
  if (!apiKey) throw new Error('CT_API_KEY required');
  if (!/^[0-9a-f]{8}$/.test(commit8 ?? '')) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  const ctx = {
    apiKey, commit8,
    baseUrl: process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() ||
      'https://api.predicted.gg',
    statePath: process.env.BOT_STATE_FILE?.trim() || resolve('bot-state.json'),
    dryRun: process.env.DRY_RUN === '1',
  };
  ctx.state = loadState(ctx.statePath);
  const pollSec = Math.max(60, Number(process.env.POLL_INTERVAL_SEC) || 300);
  console.log(`Compass Options starting commit8=${commit8} poll=${pollSec}s dry=${ctx.dryRun}`);
  while (true) {
    try {
      await tick(ctx);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] tick error: ${err.message}`);
    }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
