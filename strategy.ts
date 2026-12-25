// Countertide: a fully-invested contrarian rotation bot for make.fun's solana-bars-1h replay.
//
// Why this shape: a placement prize needs Net PnL above equal-weight buy-and-hold on an unseen
// 72-hour final window. Sitting in cash or running a neutral book forfeits that race in any
// uptrend, so the book stays essentially 100% long at all times. The edge has to come from
// *which* tokens carry the weight, not from exposure timing.
//
// Score per symbol, recomputed every 12 bars from hourly closes (warm-up bars included):
//   score = -z(3h return) + 1.5 * z(48h return)
// The first term is the contrarian leg: within the universe, the names that just dipped over
// the last 3 hours get overweight — hourly Solana memecoin/DeFi bars mean-revert at that
// horizon more often than they trend. The second term keeps that dip-buying honest: a name in
// a persistent 48h downtrend is falling for a reason, so long-horizon relative strength
// gates how much contrarian weight it may take. Pure contrarian (no trend gate) and pure
// momentum were both backtested on the dev window and both lost to this blend; see README.
//
// Weights are softmax(score) with a 24% cap (under the harness 25% max-weight cap, leaving
// room for the fill bar's drift) and a 4% floor, so all seven names always carry weight and
// the book never concentrates into one falling knife. Rebalance only when some weight is at
// least 2 points from target, which keeps fee+slippage drag (15 bps a side) small against
// the rotation edge. Sells go out on the rebalance bar; buys follow on the next bar, because
// a sell's proceeds cannot fund a buy in the same reply.
//
// Deterministic: no clock, no randomness, no network; standard library only via the vendored
// make.fun bars SDK.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SHORT_BARS = 3; // contrarian lookback, hours
const LONG_BARS = 48; // trend-gate lookback, hours
const TREND_WEIGHT = 1.5;
const SOFTMAX_BETA = 1.5;
const REBALANCE_EVERY = 12; // bars between target recomputations
const BAND = 0.02; // minimum weight drift that justifies paying fees
const CAP = 0.24;
const FLOOR = 0.04;
const CASH_BUFFER = 0.005; // keep 0.5% cash so buys never bounce off the cash check
const MAX_SLIPPAGE_BPS = 2000;
// Only the last LONG_BARS + 1 closes are ever read (see computeTargets), so keep a
// bounded tail with headroom instead of letting history grow for the whole replay.
// Trimming from the front preserves every from-the-end index computeTargets uses.
const MAX_HISTORY = LONG_BARS * 2;
const CAP_FLOOR_PASSES = 30; // cap/floor renormalisation passes until weights stabilise
const QTY_SCALE = 1e6; // fixed-point scale for fractional sell quantities

const closes = new Map<string, number[]>();
let targets: Map<string, number> | null = null;
let started = false;

function zScores(values: Map<string, number>): Map<string, number> {
  const xs = [...values.values()];
  // Defence in depth: computeTargets already rejects non-finite closes, but a
  // non-finite return/score reaching here must not poison every weight with NaN.
  // Neutral zeros make softmax fall back toward equal weight instead.
  if (xs.length === 0 || !xs.every((v) => Number.isFinite(v))) {
    return new Map([...values.keys()].map((s) => [s, 0]));
  }
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  const sd = Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / xs.length) || 1e-12;
  if (!Number.isFinite(mean) || !Number.isFinite(sd) || sd <= 0) {
    return new Map([...values.keys()].map((s) => [s, 0]));
  }
  return new Map([...values].map(([s, v]) => [s, (v - mean) / sd]));
}

function computeTargets(symbols: string[]): Map<string, number> | null {
  const shortRet = new Map<string, number>();
  const longRet = new Map<string, number>();
  for (const s of symbols) {
    const h = closes.get(s) ?? [];
    if (h.length <= LONG_BARS) return null; // not enough history yet: stay equal-weight
    const last = h[h.length - 1];
    const shortBase = h[h.length - 1 - SHORT_BARS];
    const longBase = h[h.length - 1 - LONG_BARS];
    // A non-finite or non-positive close would poison every z-score; fall back to
    // equal-weight for this rebalance instead of trading on garbage weights.
    if (![last, shortBase, longBase].every((v) => Number.isFinite(v) && v > 0)) return null;
    shortRet.set(s, last / shortBase - 1);
    longRet.set(s, last / longBase - 1);
  }
  const zShort = zScores(shortRet);
  const zLong = zScores(longRet);
  const score = new Map(symbols.map((s) => [s, -zShort.get(s)! + TREND_WEIGHT * zLong.get(s)!]));
  const z = zScores(score);
  let w = new Map(symbols.map((s) => [s, Math.exp(SOFTMAX_BETA * z.get(s)!)]));
  const total = [...w.values()].reduce((a, b) => a + b, 0);
  if (!Number.isFinite(total) || total <= 0) return null; // caller falls back to equal weight
  w = new Map([...w].map(([s, v]) => [s, v / total]));
  // Cap/floor, renormalising until stable.
  for (let i = 0; i < CAP_FLOOR_PASSES; i++) {
    w = new Map([...w].map(([s, v]) => [s, Math.min(CAP, Math.max(FLOOR, v))]));
    const t = [...w.values()].reduce((a, b) => a + b, 0);
    if (!Number.isFinite(t) || t <= 0) return null;
    w = new Map([...w].map(([s, v]) => [s, v / t]));
    const vs = [...w.values()];
    if (Math.max(...vs) <= CAP + 1e-9 && Math.min(...vs) >= FLOOR - 1e-9) break;
  }
  return w;
}

function currentWeights(state: BarsState, symbols: string[]): Map<string, number> {
  const equity = Number(state.equity);
  const w = new Map<string, number>();
  for (const s of symbols) {
    const pos = state.positions.get(s);
    const raw = pos && Number.isFinite(equity) && equity > 0 ? Number(state.value(s, pos.qty)) / equity : 0;
    // A weight is a share of equity: clamp garbage (NaN, negative, >100%) into
    // range so drift/deficit maths downstream always sees a sane number.
    w.set(s, Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0);
  }
  return w;
}

export async function main(): Promise<void> {
  await runBars({
    onBatch(state, batch) {
      const symbols = state.hello.symbols.map((s) => s.symbol);
      for (const bar of batch.bars) {
        const h = closes.get(bar.symbol) ?? [];
        h.push(Number(bar.c));
        if (h.length > MAX_HISTORY) h.splice(0, h.length - MAX_HISTORY);
        closes.set(bar.symbol, h);
      }
      if (state.warmingUp) return [];

      const tradeBar = state.seq - state.warmupBars;
      const equity = Number(state.equity);
      if (!Number.isFinite(equity) || equity <= 0) return [];

      if (!started || tradeBar % REBALANCE_EVERY === 0) {
        targets =
          computeTargets(symbols) ?? new Map(symbols.map((s) => [s, 1 / symbols.length]));
      }
      if (!targets) return [];

      const weights = currentWeights(state, symbols);
      const drift = Math.max(...symbols.map((s) => Math.abs(targets!.get(s)! - weights.get(s)!)));
      const firstBuy = !started;
      started = true;
      // Trade only on a rebalance bar (sells + buys from cash) and the bar after it
      // (buys funded by those sells). Trading every bar just pays fees to chase drift.
      const phase = tradeBar % REBALANCE_EVERY;
      if (!firstBuy && phase > 1) return [];
      if (!firstBuy && phase === 0 && drift < BAND) return [];

      const orders: OrderInput[] = [];
      const minNotional = Number(state.hello.fees.min_notional_quote_units);

      // Sells first: trim every overweight name back to target.
      for (const s of symbols) {
        const pos = state.positions.get(s);
        if (!pos || pos.qty === 0n) continue;
        const value = Number(state.value(s, pos.qty));
        const excess = value - targets.get(s)! * equity * (1 - CASH_BUFFER);
        if (excess <= minNotional) continue;
        const frac = Math.min(1, excess / value);
        const qty = (pos.qty * BigInt(Math.floor(frac * QTY_SCALE))) / BigInt(QTY_SCALE);
        if (qty > 0n) orders.push({ side: 'sell', symbol: s, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }

      // Buys with cash on hand (sell proceeds land next bar and top up then):
      // fill underweight names pro-rata to their deficit.
      const cash = Number(state.cash);
      const spendable = Math.max(0, cash - CASH_BUFFER * equity);
      if (spendable > minNotional) {
        const deficits = symbols
          .map((s) => ({
            s,
            deficit: targets!.get(s)! * equity * (1 - CASH_BUFFER) - weights.get(s)! * equity,
          }))
          .filter((d) => d.deficit > minNotional);
        const totalDeficit = deficits.reduce((a, d) => a + d.deficit, 0);
        for (const d of deficits) {
          let notional = Math.min(d.deficit, (spendable * d.deficit) / Math.max(totalDeficit, spendable));
          notional = Math.min(notional, Number(state.weightRoom(d.s)));
          if (notional > minNotional) {
            orders.push({
              side: 'buy',
              symbol: d.s,
              notional_quote_units: BigInt(Math.floor(notional)),
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            });
          }
        }
      }
      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    },
  });
}
