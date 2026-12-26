// Breadth-scaled inverse-volatility trend bot for agent-fun/bars-replay/v1.
//
// The final window is a blind forward 72 hours and a paid place needs net
// PnL above equal-weight buy-and-hold, so participation itself is the main
// decision: stay mostly in cash while the tape falls, be nearly fully
// invested while it rises, and let breadth (how many symbols trend up),
// not a single index print, set the exposure dial between those states.
//
//   - Probe: 2.5% of equity in each major (SOL/WETH/JITOSOL) and 1.5% in
//     each other symbol on the first tradable bar (~15% invested), so an
//     opening rally is partly owned while signal history builds.
//   - Every 12 bars from bar 12 to bar 60 each symbol is scored by
//     4*log(EMA6/EMA36) + log-return(12h)/sqrt(12) - realised vol(24h).
//   - Exposure = 4% + 91% * breadth^1.5, where breadth is the share of
//     symbols scoring positive; a negative median score caps it at 22%.
//   - The book is rebalanced toward inverse-volatility target weights
//     (24% per-symbol cap) over every symbol scoring above -0.002, with
//     a $100 no-trade band so fees are not spent on noise. Exits and
//     trims sell first; buys spending the proceeds go out next bar.
//   - A 15% trailing stop from each position's peak close (8-bar
//     re-entry cooldown) is drawdown-guardrail insurance, and a late
//     $75 top-up keeps the book above the 8-trade minimum.
//
// Deterministic: no clock, no environment, no randomness. Orders carry
// bounded max_slippage_bps. Paper money only.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const MAJORS = new Set(['SOL', 'WETH', 'JITOSOL']);
const PROBE_MAJOR = 0.025;
const PROBE_MINOR = 0.015;
const FIRST_REBALANCE = 12;
const REBALANCE_PERIOD = 12;
const LAST_REBALANCE = 60;
const EMA_FAST = 6;
const EMA_SLOW = 36;
const RETURN_BARS = 12;
const TREND_WEIGHT = 4;
const VOL_WEIGHT = 1;
const SCORE_THRESHOLD = -0.002;
const EXPOSURE_FLOOR = 0.04;
const EXPOSURE_CAP = 0.95;
const BEAR_EXPOSURE_CAP = 0.22;
const SYMBOL_CAP = 0.24;
const BAND_USD = 100;
const TRAILING_STOP = 0.15;
const COOLDOWN_BARS = 8;
const BUY_SLIPPAGE_BPS = 300;
const SELL_SLIPPAGE_BPS = 800;
const QUOTE = 1_000_000; // USDC raw units per dollar (quote_scale 6)

const closes = new Map<string, number[]>();
const peakClose = new Map<string, number>();
const heldSince = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let pendingTargets: Map<string, number> | null = null;
let filledTrades = 0;

function price(state: BarsState, symbol: string): number | null {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (!bar || !meta) return null;
  return Number(BigInt(bar.c)) / 10 ** meta.price_scale;
}

function positionUsd(state: BarsState, symbol: string): number {
  const pos = state.positions.get(symbol);
  if (!pos) return 0;
  return Number(state.value(symbol, pos.qty)) / QUOTE;
}

function ema(values: number[], span: number): number {
  const k = 2 / (span + 1);
  let e = values[0]!;
  for (let i = 1; i < values.length; i++) e = values[i]! * k + e * (1 - k);
  return e;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function buy(symbol: string, usd: number, cashUsd: number): OrderInput | null {
  const spend = Math.min(usd, cashUsd * 0.99);
  if (spend < 1) return null;
  return {
    side: 'buy',
    symbol,
    notional_quote_units: BigInt(Math.floor(spend * QUOTE)),
    max_slippage_bps: BUY_SLIPPAGE_BPS,
  };
}

/** Buys that move the book toward target weights (fractions of equity). */
function buysToward(
  state: BarsState,
  targets: Map<string, number>,
  equityUsd: number,
  cashUsd: number,
  t: number,
): OrderInput[] {
  const orders: OrderInput[] = [];
  let cashLeft = cashUsd;
  for (const [symbol, weight] of targets) {
    if (t <= (cooldownUntil.get(symbol) ?? -1)) continue;
    const need = weight * equityUsd - positionUsd(state, symbol);
    if (need <= BAND_USD) continue;
    const order = buy(symbol, need, cashLeft);
    if (order) {
      orders.push(order);
      cashLeft -= need;
    }
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    const t = batch.seq - state.warmupBars;
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;

    for (const { symbol } of state.hello.symbols) {
      const p = price(state, symbol);
      const hist = closes.get(symbol) ?? [];
      if (p !== null) hist.push(p);
      closes.set(symbol, hist);
      if (state.positions.has(symbol) && p !== null) {
        if (!heldSince.has(symbol)) heldSince.set(symbol, t);
        peakClose.set(symbol, Math.max(peakClose.get(symbol) ?? p, p));
      } else {
        heldSince.delete(symbol);
        peakClose.delete(symbol);
      }
    }
    if (state.warmingUp || t < 0) return [];

    const equityUsd = Number(state.equity) / QUOTE;
    const cashUsd = Number(state.cash) / QUOTE;

    // Trailing stop, checked every bar.
    const stops: OrderInput[] = [];
    for (const [symbol, pos] of state.positions) {
      const p = price(state, symbol);
      const peak = peakClose.get(symbol);
      const since = heldSince.get(symbol) ?? t;
      if (p !== null && peak !== undefined && t - since >= 4 && p < peak * (1 - TRAILING_STOP)) {
        stops.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        cooldownUntil.set(symbol, t + COOLDOWN_BARS);
      }
    }
    if (stops.length > 0) return stops;

    // Opening probe basket.
    if (t === 0) {
      const orders: OrderInput[] = [];
      for (const { symbol } of state.hello.symbols) {
        if (price(state, symbol) === null) continue;
        const weight = MAJORS.has(symbol) ? PROBE_MAJOR : PROBE_MINOR;
        const order = buy(symbol, weight * equityUsd, cashUsd);
        if (order) orders.push(order);
      }
      return orders;
    }

    // Buys funded by last bar's sells.
    if (pendingTargets !== null) {
      const targets = pendingTargets;
      pendingTargets = null;
      return buysToward(state, targets, equityUsd, cashUsd, t);
    }

    const isRebalance =
      t >= FIRST_REBALANCE && t <= LAST_REBALANCE && (t - FIRST_REBALANCE) % REBALANCE_PERIOD === 0;
    if (!isRebalance) {
      // Min-trades guardrail insurance.
      if (t >= 48 && filledTrades < 10 && cashUsd > 200) {
        let best: string | null = null;
        let bestRet = -Infinity;
        for (const { symbol } of state.hello.symbols) {
          const hist = closes.get(symbol)!;
          if (hist.length <= 6) continue;
          const ret = hist[hist.length - 1]! / hist[hist.length - 7]!;
          if (ret > bestRet) {
            bestRet = ret;
            best = symbol;
          }
        }
        if (best !== null) {
          const order = buy(best, 75, cashUsd);
          if (order) return [order];
        }
      }
      return [];
    }

    // Score every symbol: EMA trend + normalised return - volatility.
    const scores = new Map<string, number>();
    const vols = new Map<string, number>();
    for (const { symbol } of state.hello.symbols) {
      const hist = closes.get(symbol)!;
      if (hist.length < 2) continue;
      const trend = Math.log(
        ema(hist.slice(-30), EMA_FAST) / ema(hist.slice(-48), EMA_SLOW),
      );
      const lb = Math.min(RETURN_BARS, hist.length - 1);
      const ret = Math.log(hist[hist.length - 1]! / hist[hist.length - 1 - lb]!);
      const rets: number[] = [];
      for (let i = Math.max(1, hist.length - 24); i < hist.length; i++) {
        rets.push(Math.log(hist[i]! / hist[i - 1]!));
      }
      const mean = rets.reduce((a, b) => a + b, 0) / Math.max(1, rets.length);
      const vol =
        rets.length > 2
          ? Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length)
          : 0.01;
      vols.set(symbol, Math.max(vol, 0.0015));
      scores.set(symbol, TREND_WEIGHT * trend + ret / Math.sqrt(lb) - VOL_WEIGHT * vol);
    }
    if (scores.size === 0) return [];

    const breadth = [...scores.values()].filter((s) => s > 0).length / scores.size;
    let exposure = EXPOSURE_FLOOR + (EXPOSURE_CAP - EXPOSURE_FLOOR) * breadth ** 1.5;
    if (median([...scores.values()]) < 0) exposure = Math.min(exposure, BEAR_EXPOSURE_CAP);

    const ranked = [...scores.entries()].sort(
      (a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1),
    );
    let chosen = ranked.filter(([, s]) => s > SCORE_THRESHOLD).map(([s]) => s);
    if (chosen.length === 0) {
      chosen = ranked.slice(0, 2).map(([s]) => s);
      exposure = Math.min(exposure, BEAR_EXPOSURE_CAP);
    }

    // Inverse-volatility target weights under the per-symbol cap.
    const rawTotal = chosen.reduce((a, s) => a + 1 / vols.get(s)!, 0);
    const targets = new Map<string, number>();
    for (const symbol of chosen) {
      targets.set(symbol, Math.min(SYMBOL_CAP, (exposure / vols.get(symbol)!) / rawTotal));
    }

    // Exits and overweight trims sell first; buys follow next bar.
    const sells: OrderInput[] = [];
    for (const [symbol, pos] of state.positions) {
      const current = positionUsd(state, symbol);
      const target = (targets.get(symbol) ?? 0) * equityUsd;
      if (!targets.has(symbol)) {
        sells.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      } else if (current - target > BAND_USD * 2) {
        const qty = (pos.qty * BigInt(Math.floor(((current - target) / current) * 1e6))) / 1_000_000n;
        if (qty > 0n) {
          sells.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        }
      }
    }
    if (sells.length > 0) {
      pendingTargets = targets;
      return sells;
    }
    return buysToward(state, targets, equityUsd, cashUsd, t);
  },
});
