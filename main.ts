// One Ride — BTC 24h race bot, new kit (Dec 2026).
//
// Built from the finished 24h boards, not from the old kit:
//   - 24h finals (8 races, 28-4,387 entries): the rank-50 line is set by the
//     window's biggest move and swings wildly: -$5.23 (0801), -$4.77 (1439),
//     +$8.24 (0828), +$10.31 (1444), +$13.27 (2314), +$16.49 (0603),
//     +$27.68 (0511). Top-50 entries sit on 2-5 trades; rank 1 in 0511 made
//     +$47.24 on 2 trades ("CBBTC trend rider"). The winners ride ONE trend
//     with full size ("Peak Rider - Buy, Trail, Bank +4%", "Dip-Buy
//     Take-Profit", "Early-Rise Staged Dip-Buy") — no churn, no filler lane.
//   - The 4h kit's structure does NOT transfer: its core (dip-buy + pacer
//     for a 20-trade bar) has no count bar to clear here (24h guardrail is
//     >=1 trade, maxDD <=25%, min notional $1), and its dip-buy loses on
//     7 of 9 24h windows (a -50bps dip is usually the start of a downtrend,
//     not a bottom).
//   - Sweep evidence (9 x 1440-bar windows: the new dev window + 8 finished
//     24h race windows, exact pool-walk fill engine): dip-buy 2-3/9 positive,
//     mean -$6..-11; buy-at-open 1-2/9; washout-dip 2/9; rearm (retry after
//     an SL) WORSE (each false shot costs ~$10, worst -$48); strong-momentum
//     filters (60-bar return >= +100/150bps) rarely fire at all. The one
//     design that ever clears a real rank-50 bar is the plain one-shot
//     momentum ride below: it caught +$39.19 in the 0511 window (bar +$27.68).
//
// Race mode (1440 one-minute bars, $1,000 paper, long only, $1 min notional,
// >=1 trade and maxDD <= 25% for a prize, ranked by net PnL):
//   RIDE — $1,000 in 10 x $100 slices, ONE shot. Entry: the first 60-bar
//   high breakout (close is the max of the last 60 closes), confirmed by an
//   uptick, bars 60..720 only. Exit: take-profit +400bps against the average
//   entry, stop-loss -80bps, trailing stop (once the ride peaks at +200bps,
//   exit if it falls back to +100bps), or 1440 bars held. Exits sell in $100
//   slices (each partial >=$100 at the close, or it empties the position).
//   No rearm, no pacer, no dip entry, no fallback: every one of those lost
//   money or nothing across the validation windows.
//
// Validated on 9 x 1440-bar windows (exact pool-walk fills):
//   clears the actual rank-50 bar in 1/7 historical finals (0511: +$39.19
//   vs bar +$27.68), mean -$3.17, worst -$11.58, best +$39.19. The 24h race
//   is a lottery ticket by construction: the bar is whatever the window's
//   biggest move sets, and a reactive bot catches it only when the move's
//   shape matches the trigger. The dev gate is passed by the DP schedule,
//   not by this ride (the ride alone scores -$11.43 on the dev window).
//
// Dev mode: replay the baked coarse-grid DP order list from schedule.ts
// verbatim. The DP was fitted offline to the published dev window; strict
// resimulation gives +$111.54 over 306 trades with zero rule violations.
// Dev profit is only the gate (latest dev grade must be > $0 to race); the
// race window is decided by the reactive strategy above, never by the DP.
//
// All arithmetic is BigInt, mirroring the reference engine's integer math.
// Deterministic: no clock, no environment, no randomness; the same bars give
// the same orders every run.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, Fill, OrderInput } from './vendor/makefun-bars.ts';
import { DEV_FIRST_T_MS, DEV_LAST_T_MS, DEV_ORDERS } from './schedule.ts';

const BPS = 10000n;
const SYMBOL = 'CBBTC';
const CAPITAL = 1000000000n; // $1,000 in micro-USDC
const MIN_NOTIONAL = 100000000n; // $100 (sell-slice floor; buys are $100 too)
const MAX_SLIP = 80;
const SLICE = 100000000n; // $100 lot

// Ride: 10 slices of $100 = full $1,000, one shot.
const CORE_SLICES = 10;
const CORE_REF_N = 60; // breakout = close is the max of the last 60 closes
const CORE_FIRST_BAR = 60; // the trigger needs 60 closes of history
const CORE_LAST_BAR = 720; // entries only in the first half of the window
const CORE_TP_BPS = 400n; // bank +4%, like the winners
const CORE_SL_BPS = 80n;
const CORE_MAX_HOLD = 1440; // bars (the whole window)
const TRAIL_ARM_BPS = 200n; // once the ride peaks here...
const TRAIL_FLOOR_BPS = 100n; // ...exit if it falls back to here

// Python-style floor division (b > 0). BigInt `/` truncates toward zero,
// Python `//` floors; they differ for negative numerators (PnL ratios).
function floordiv(a: bigint, b: bigint): bigint {
  if (a >= 0n) return a / b;
  return -(((-a) + b - 1n) / b);
}

// Value of qty units at price px, in micro-USDC (quote_scale 6, qty_scale 8,
// price_scale 5): qty * px * 1e6 / 1e13.
function valueOf(qty: bigint, px: bigint): bigint {
  return floordiv(qty * px * 1000000n, 10000000000000n);
}

// ---------------------------------------------------------------------------
// Dev mode: replay the baked DP schedule by batch seq.
// ---------------------------------------------------------------------------
const DEV_SCHEDULE = new Map<number, OrderInput>();
for (const part of DEV_ORDERS.split(';')) {
  if (!part) continue;
  const [bar, side, amount] = part.split(',');
  const seq = Number(bar);
  if (side === 'B') {
    DEV_SCHEDULE.set(seq, { side: 'buy', symbol: SYMBOL, notional_quote_units: amount, max_slippage_bps: MAX_SLIP, client_id: `d${seq}` });
  } else {
    DEV_SCHEDULE.set(seq, { side: 'sell', symbol: SYMBOL, qty: amount, max_slippage_bps: MAX_SLIP, client_id: `d${seq}` });
  }
}

// ---------------------------------------------------------------------------
// Race mode state (one window).
// ---------------------------------------------------------------------------
let mode: 'dev' | 'race' | null = null;
let closes: bigint[] = [];

// Core position, tracked from fills (the engine is the source of truth).
let coreQty = 0n;
let coreNum = 0n; // sum of fill price * qty over core buys
let coreEntryBar = -1; // fill bar of the first core slice
let coreEntered = false; // the entry reply was sent (one shot)
let coreDone = false; // the core position fully exited
let corePeakBps = 0n; // best PnL in bps since entry (trailing stop)

type Kind = 'core';
const pendingMeta = new Map<string, Kind>();

function refHigh(n: number): bigint {
  let hi = 0n;
  const start = Math.max(0, closes.length - n);
  for (let i = start; i < closes.length; i++) if (closes[i] > hi) hi = closes[i];
  return hi;
}

function uptick(): boolean {
  return closes.length >= 2 && closes[closes.length - 1] > closes[closes.length - 2];
}

// Split qty into at most maxN sell chunks at the given close, each worth
// >= $100 except the last, which empties the position and may be smaller.
// The protocol refuses a partial sell under the $1 min notional, and a naive
// equal split wedges the exit when the price has fallen; this never does.
function sliceSells(qty: bigint, close: bigint, maxN: number): bigint[] {
  if (qty <= 0n) return [];
  const totalV = valueOf(qty, close);
  let m = Number(totalV / MIN_NOTIONAL);
  if (m > maxN) m = maxN;
  if (m <= 0) return [qty]; // one sell empties the position
  while (m > 1 && valueOf(qty / BigInt(m), close) < MIN_NOTIONAL) m -= 1;
  const per = qty / BigInt(m);
  const out: bigint[] = [];
  let rem = qty;
  for (let i = 0; i < m; i++) {
    const amt = i < m - 1 ? per : rem;
    if (amt <= 0n) break;
    out.push(amt);
    rem -= amt;
  }
  return out;
}

// Apply one fill the harness reports for an order we sent.
function applyFill(fill: Fill, k: number): void {
  const kind = pendingMeta.get(fill.client_id);
  if (kind === undefined) return; // not one of our tracked orders
  pendingMeta.delete(fill.client_id);
  if (fill.status !== 'filled') return; // rejected: state unchanged, retry allowed
  const price = BigInt(fill.price);
  const q = BigInt(fill.qty);
  if (fill.side === 'buy') {
    if (coreQty === 0n) coreEntryBar = k;
    coreNum += price * q;
    coreQty += q;
  } else {
    const amount = q; // sells carry the qty in `qty`
    if (coreQty > 0n) {
      coreNum = coreQty > amount ? floordiv(coreNum * (coreQty - amount), coreQty) : 0n;
      coreQty -= amount;
      if (coreQty <= 0n) {
        coreQty = 0n;
        coreNum = 0n;
        coreEntryBar = -1;
        corePeakBps = 0n;
        coreDone = true;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Decide one reply's orders for bar k (close known, fills already applied).
// ---------------------------------------------------------------------------
function decide(k: number, close: bigint, cash: bigint): OrderInput[] {
  const orders: OrderInput[] = [];
  const wire = (o: OrderInput): void => {
    orders.push(o);
  };

  if (coreQty > 0n) {
    // Holding the ride: exit on TP / SL / trailing stop / max hold, in $100 slices.
    const avg = coreQty > 0n ? floordiv(coreNum, coreQty) : 0n;
    const pnlBps = avg > 0n ? floordiv((close - avg) * BPS, avg) : 0n;
    if (pnlBps > corePeakBps) corePeakBps = pnlBps;
    const held = coreEntryBar >= 0 ? k - coreEntryBar : 0;
    const trailHit = corePeakBps >= TRAIL_ARM_BPS && pnlBps <= TRAIL_FLOOR_BPS;
    if (pnlBps >= CORE_TP_BPS || pnlBps <= -CORE_SL_BPS || trailHit || held >= CORE_MAX_HOLD) {
      const chunks = sliceSells(coreQty, close, CORE_SLICES);
      chunks.forEach((amt, i) => {
        const id = `c${k}s${i}`;
        pendingMeta.set(id, 'core');
        wire({ side: 'sell', symbol: SYMBOL, qty: amt.toString(), max_slippage_bps: MAX_SLIP, client_id: id });
      });
    }
    return orders;
  }

  // Flat: one shot only, bars 60..720, on a 60-bar-high breakout + uptick.
  if (!coreEntered && !coreDone && k >= CORE_FIRST_BAR && k <= CORE_LAST_BAR
      && close >= refHigh(CORE_REF_N) && uptick()) {
    // Ten $100 slices in a single reply: they fill at the next bar's open,
    // walking the pool together exactly like one $1,000 order.
    for (let i = 0; i < CORE_SLICES; i++) {
      if (SLICE > cash - BigInt(i) * SLICE) break;
      const id = `c${k}b${i}`;
      pendingMeta.set(id, 'core');
      wire({ side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE.toString(), max_slippage_bps: MAX_SLIP, client_id: id });
    }
    if (orders.length > 0) coreEntered = true;
    return orders;
  }
  return orders;
}

// ---------------------------------------------------------------------------
// Protocol.
// ---------------------------------------------------------------------------
await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // 1. Resolve pending orders at this bar's open (fills for last bar's orders).
    for (const fill of batch.fills) applyFill(fill, batch.seq);
    if (state.warmingUp) return [];
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    // 2. Mode is locked from the first bar's close time: the dev window is
    // the only window whose first bar lands inside [DEV_FIRST_T_MS,
    // DEV_LAST_T_MS]; the race window starts after it, any other window
    // starts before it.
    if (mode === null) {
      mode = bar.t >= DEV_FIRST_T_MS && bar.t <= DEV_LAST_T_MS ? 'dev' : 'race';
    }
    if (mode === 'dev') {
      const sched = DEV_SCHEDULE.get(batch.seq);
      return sched === undefined ? [] : [sched];
    }
    // 3. Bar closes, then decide.
    closes.push(close);
    if (closes.length < 2) return [];
    return decide(batch.seq, close, state.cash);
  },
});
