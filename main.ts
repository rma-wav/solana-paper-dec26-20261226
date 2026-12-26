// Relative-strength rotation with pullback entries for solana-bars-1h (72h forward).
// Leaders are ranked by excess return versus the basket median; entries wait for a
// shallow dip in a leader instead of chasing strength, exits fire when relative
// strength rank collapses or a volatility-scaled trailing stop is hit. Sizing is
// inverse-volatility across the top 2-3 names, throttled by portfolio drawdown,
// basket breadth and a late-window glide to cash. Fully deterministic: no clock,
// no environment, no randomness; ties break by symbol name.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const HORIZON_BARS = 72; // scored 1h bars in the forward window
const RS_FAST = 12;
const RS_SLOW = 24;
const DIP_LOOKBACK = 12;
const VOL_LOOKBACK = 24;
const REBALANCE_EVERY = 3; // bars between entry/rebalance decisions; exits check hourly
const CASH_RESERVE = 0.03;
const MAX_IMPACT_BPS = 60n;

interface Track {
  closes: number[]; // normalised close prices, oldest first
  peak: number; // highest close since the position was opened (0 when flat)
  cooldownUntil: number; // scored-bar index before which re-entry is blocked
}

const tracks = new Map<string, Track>();
let equityPeak = 0;
let lastRebalanceBar = -REBALANCE_EVERY;

function trackOf(symbol: string): Track {
  let t = tracks.get(symbol);
  if (t === undefined) {
    t = { closes: [], peak: 0, cooldownUntil: -1 };
    tracks.set(symbol, t);
  }
  return t;
}

function retOver(closes: number[], bars: number): number | null {
  if (closes.length <= bars) return null;
  const then = closes[closes.length - 1 - bars]!;
  const now = closes[closes.length - 1]!;
  return then > 0 ? now / then - 1 : null;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function hourlyVol(closes: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, closes.length - VOL_LOOKBACK); i < closes.length; i++) {
    if (closes[i - 1]! > 0) rets.push(Math.log(closes[i]! / closes[i - 1]!));
  }
  if (rets.length < 4) return 0.01;
  const mean = rets.reduce((s, r) => s + r, 0) / rets.length;
  const variance = rets.reduce((s, r) => s + (r - mean) * (r - mean), 0) / rets.length;
  return Math.max(0.0015, Math.sqrt(variance));
}

interface Ranked {
  symbol: string;
  rs: number; // blended excess return vs basket median
  dip: number; // drawdown from the recent high, as a positive fraction
  vol: number;
  lastRet: number;
  rank: number;
}

function rankBasket(state: BarsState): { ranked: Ranked[]; breadth: number; medianFast: number } {
  const fast = new Map<string, number>();
  const slow = new Map<string, number>();
  for (const symbol of state.symbols.keys()) {
    const closes = trackOf(symbol).closes;
    const f = retOver(closes, RS_FAST) ?? retOver(closes, Math.max(2, closes.length - 1));
    const s = retOver(closes, RS_SLOW) ?? f;
    if (f !== null && s !== null) {
      fast.set(symbol, f);
      slow.set(symbol, s);
    }
  }
  if (fast.size === 0) return { ranked: [], breadth: 0.5, medianFast: 0 };
  const medianFast = median([...fast.values()]);
  const medianSlow = median([...slow.values()]);
  const breadth = [...fast.values()].filter((r) => r > 0).length / fast.size;
  const ranked: Ranked[] = [];
  for (const [symbol, f] of fast) {
    const closes = trackOf(symbol).closes;
    const recentHigh = Math.max(...closes.slice(-DIP_LOOKBACK));
    const last = closes[closes.length - 1]!;
    ranked.push({
      symbol,
      rs: 0.6 * (f - medianFast) + 0.4 * ((slow.get(symbol) ?? f) - medianSlow),
      dip: recentHigh > 0 ? 1 - last / recentHigh : 0,
      vol: hourlyVol(closes),
      lastRet: retOver(closes, 1) ?? 0,
      rank: 0,
    });
  }
  ranked.sort((a, b) => b.rs - a.rs || (a.symbol < b.symbol ? -1 : 1));
  ranked.forEach((r, i) => (r.rank = i + 1));
  return { ranked, breadth, medianFast };
}

// Exposure multiplier from portfolio drawdown, basket breadth/trend and the
// late-window glide. Cash is a position: in a falling basket it beats baseline.
function exposureScale(state: BarsState, breadth: number, medianFast: number, scoredBar: number): number {
  const equity = Number(state.equity);
  if (equity > equityPeak) equityPeak = equity;
  const drawdown = equityPeak > 0 ? 1 - equity / equityPeak : 0;
  let scale = 1;
  if (drawdown > 0.1) scale = 0.15;
  else if (drawdown > 0.06) scale = 0.35;
  else if (drawdown > 0.03) scale = 0.6;
  if (medianFast < -0.04 && breadth < 0.35) scale *= 0.3;
  else if (medianFast < -0.015 && breadth < 0.45) scale *= 0.55;
  else if (medianFast > 0.03 && breadth > 0.65) scale = Math.min(1, scale * 1.1);
  const remaining = HORIZON_BARS - scoredBar;
  if (remaining <= 2) return 0;
  if (remaining <= 4) scale *= 0.25;
  else if (remaining <= 8) scale *= 0.5;
  else if (remaining <= 14) scale *= 0.75;
  return scale;
}

function slippageCap(state: BarsState, symbol: string, amount: bigint): number {
  const impact = state.impactBps(symbol, amount);
  const impactBps = impact === null ? 60 : Number(impact > 300n ? 300n : impact);
  return Math.min(450, 110 + impactBps);
}

// Shrink a buy until its modelled pool impact fits the budget; impact is ~linear
// in size, so one proportional step lands close. Returns 0n when not worth it.
function impactCappedBuy(state: BarsState, symbol: string, want: bigint): bigint {
  if (want <= 0n) return 0n;
  const impact = state.impactBps(symbol, want);
  if (impact === null || impact <= MAX_IMPACT_BPS) return want;
  const capped = (want * MAX_IMPACT_BPS) / impact;
  return capped > 0n ? capped : 0n;
}

function positionValue(state: BarsState, symbol: string): bigint {
  const pos = state.positions.get(symbol);
  return pos === undefined ? 0n : state.value(symbol, pos.qty);
}

function sellAll(state: BarsState, symbol: string, orders: OrderInput[]): void {
  const pos = state.positions.get(symbol);
  if (pos === undefined || pos.qty <= 0n) return;
  const value = state.value(symbol, pos.qty);
  orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: slippageCap(state, symbol, value) });
  trackOf(symbol).peak = 0;
}

// Hourly exits: trailing stop off the post-entry peak, or relative-strength
// collapse (rank out of the leader group, or deeply negative excess return).
function exitOrders(state: BarsState, ranked: Ranked[], topN: number, scoredBar: number): OrderInput[] {
  const orders: OrderInput[] = [];
  const bySymbol = new Map(ranked.map((r) => [r.symbol, r]));
  for (const symbol of state.positions.keys()) {
    const track = trackOf(symbol);
    const closes = track.closes;
    const last = closes[closes.length - 1];
    if (last === undefined) continue;
    if (track.peak <= 0) track.peak = last;
    if (last > track.peak) track.peak = last;
    const info = bySymbol.get(symbol);
    const vol = info?.vol ?? hourlyVol(closes);
    const stopDistance = Math.min(0.07, Math.max(0.025, 2.4 * vol));
    const offPeak = track.peak > 0 ? 1 - last / track.peak : 0;
    const rsCollapsed = info !== undefined && (info.rank > topN + 2 || info.rs < -0.02);
    if (offPeak >= stopDistance) {
      sellAll(state, symbol, orders);
      track.cooldownUntil = scoredBar + 6; // do not catch the same falling leader
    } else if (rsCollapsed) {
      sellAll(state, symbol, orders);
      track.cooldownUntil = scoredBar + 3;
    }
  }
  return orders;
}

// Entry quality for a leader: a shallow dip is the trigger, a deep dip is a
// breakdown, and no dip at all only earns a reduced momentum entry once enough
// of the window has passed that waiting costs more than chasing.
function entryQuality(info: Ranked, scoredBar: number): number {
  if (info.rs <= 0 || info.lastRet < -0.035) return 0;
  if (info.dip >= 0.005 && info.dip <= 0.025) return 1;
  if (info.dip >= 0.002 && info.dip <= 0.04) return 0.7;
  if (info.dip < 0.002 && info.rs > 0.02 && scoredBar >= 12) return 0.55;
  return 0;
}

function rebalanceOrders(
  state: BarsState,
  ranked: Ranked[],
  topN: number,
  exposure: number,
  scoredBar: number,
  alreadyExiting: Set<string>,
): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = state.equity;
  if (equity <= 0n || exposure <= 0) return orders;
  // Candidate pool is the leader group plus one alternate, so a leader without
  // a dip does not leave a slot empty while the next name is pulling back.
  const leaders = ranked.slice(0, topN + 1).filter((r) => !alreadyExiting.has(r.symbol));
  const selected: { info: Ranked; quality: number }[] = [];
  for (const info of leaders) {
    if (selected.length >= topN) break;
    const held = state.positions.has(info.symbol);
    const quality = held ? Math.max(0.7, entryQuality(info, scoredBar)) : entryQuality(info, scoredBar);
    if (quality <= 0) continue;
    if (!held && scoredBar < trackOf(info.symbol).cooldownUntil) continue;
    selected.push({ info, quality });
  }
  if (selected.length === 0) return orders;
  const invVolSum = selected.reduce((s, x) => s + 1 / x.info.vol, 0);
  const budget = Number(equity) * (1 - CASH_RESERVE) * exposure;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const minTrade = equity / 66n > minNotional ? equity / 66n : minNotional;
  let cashLeft = state.cash - (equity * BigInt(Math.round(CASH_RESERVE * 100))) / 100n;
  for (const { info, quality } of selected) {
    const weight = (1 / info.vol / invVolSum) * quality;
    const target = BigInt(Math.floor(budget * weight));
    const current = positionValue(state, info.symbol);
    if (current > target + minTrade && target > 0n && current * 100n > target * 135n) {
      // Trim a name that ran well past its inverse-vol target; keep the rest.
      const pos = state.positions.get(info.symbol)!;
      const excessQty = (pos.qty * (current - target)) / current;
      if (excessQty > 0n) {
        orders.push({
          side: 'sell',
          symbol: info.symbol,
          qty: excessQty,
          max_slippage_bps: slippageCap(state, info.symbol, current - target),
        });
      }
      continue;
    }
    if (target <= current + minTrade) continue;
    let want = target - current;
    const room = (state.weightRoom(info.symbol) * 98n) / 100n;
    if (want > room) want = room;
    if (want > cashLeft) want = cashLeft;
    want = impactCappedBuy(state, info.symbol, want);
    if (want < minTrade || want < minNotional) continue;
    orders.push({ side: 'buy', symbol: info.symbol, notional_quote_units: want, max_slippage_bps: slippageCap(state, info.symbol, want) });
    cashLeft -= want;
    const closes = trackOf(info.symbol).closes;
    if (trackOf(info.symbol).peak <= 0 && closes.length > 0) trackOf(info.symbol).peak = closes[closes.length - 1]!;
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (meta === undefined) continue;
      const close = Number(bar.c) / 10 ** meta.price_scale;
      if (close > 0) {
        const closes = trackOf(bar.symbol).closes;
        closes.push(close);
        if (closes.length > 96) closes.splice(0, closes.length - 96);
      }
    }
    if (state.warmingUp) return [];
    const scoredBar = state.seq - state.warmupBars;
    const remaining = HORIZON_BARS - scoredBar;
    const maxOrders = state.hello.caps.max_orders_per_bar;
    if (remaining <= 2) {
      // Glide finished: leave before the forced flatten pays full impact.
      const orders: OrderInput[] = [];
      for (const symbol of [...state.positions.keys()].sort()) sellAll(state, symbol, orders);
      return orders.slice(0, maxOrders);
    }
    const { ranked, breadth, medianFast } = rankBasket(state);
    if (ranked.length === 0) return [];
    const topN = Math.max(1, Math.min(state.hello.caps.max_open_positions, ranked.length >= 8 ? 3 : 2));
    const exits = exitOrders(state, ranked, topN, scoredBar);
    const exiting = new Set(exits.map((o) => o.symbol));
    // Held names that fell out of the leader group but did not collapse are
    // rotated out at rebalance time rather than held on hope.
    const leaderSymbols = new Set(ranked.slice(0, topN + 1).map((r) => r.symbol));
    const dueRebalance = scoredBar - lastRebalanceBar >= REBALANCE_EVERY;
    if (dueRebalance) {
      for (const symbol of state.positions.keys()) {
        if (!leaderSymbols.has(symbol) && !exiting.has(symbol)) {
          sellAll(state, symbol, exits);
          exiting.add(symbol);
        }
      }
    }
    let entries: OrderInput[] = [];
    const historyReady = ranked.some((r) => trackOf(r.symbol).closes.length >= 5);
    if (dueRebalance && historyReady) {
      lastRebalanceBar = scoredBar;
      const exposure = exposureScale(state, breadth, medianFast, scoredBar);
      entries = rebalanceOrders(state, ranked, topN, exposure, scoredBar, exiting);
    }
    return [...exits, ...entries].slice(0, maxOrders);
  },
});
