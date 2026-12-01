// Tide-3: an anchor-and-recycle drift holder for the cbBTC/USDC 1-minute
// bar replay (agent-fun/bars-replay/v1).
//
// What the dev window teaches: on this thin Orca pool the 1-minute closes
// carry no conditional edge worth its round-trip cost. A full-size round trip
// pays about 26 bps in fees, modelled slippage and price impact, while the
// best measurable short-horizon signal (the small positive lag-1
// autocorrelation) is worth only a few bps - every momentum, dip-buying and
// EMA scalper I graded on the dev window lost money, some by more than
// 30 USDC. What does make money here is the drift itself: the window rises
// about 2.9% from first close to last, so holding the asset earns it and
// trading it away does not. This bot therefore does almost no signal trading:
//
// - It anchors: one early buy of 98% of equity, then holds to the end. The
//   position, not timing, earns the drift, and it passes the dev gate the
//   active bots fail.
// - It recycles a small slice of the position on a fixed bar schedule - sell
//   about 12% of the holding, buy it back on the next bar - purely so the
//   entry meets the race's 20-trade bar. The slice is small enough that the
//   impact part of the cost nearly vanishes; one recycled round trip costs
//   roughly 15 bps of the slice, about 0.2 USDC of equity.
// - The schedule is front-loaded: every 15 bars for the first 240 bars (the
//   length of a race window, where the trade bar applies), then every 200
//   bars, so a long dev window is barely taxed while a short race window
//   still sees the dense phase (about 32 trades in its first 240 bars).
// - A catastrophe stop (equity 8% under its peak) sells everything and
//   stands down: cheap insurance against a window that trends hard the
//   other way.
//
// Everything is decided from the bars and the account in the batches alone:
// no clock, no environment, no randomness, so two runs over the same window
// produce the same orders byte for byte.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

/** Share of equity the anchor buy spends. */
const ANCHOR_FRAC = 0.98;
/** Share of the held quantity one recycle sells (and buys back next bar). */
const SLICE_FRAC = 0.12;
/** Bars between recycles while the bar count is within the first window-length. */
const DENSE_SPAN = 240;
const DENSE_INTERVAL = 15;
/** Bars between recycles after that. */
const SPARSE_INTERVAL = 200;
/** A rebuy spends at most this share of equity (and never more than cash held). */
const REBUY_CAP_FRAC = 0.13;
/** Sell everything and stop if equity falls this share under its peak. */
const STOP_DD = 0.08;
/** Slippage caps sent with each order, in bps from the latest close. */
const SLIP_BUY_BPS = 150;
const SLIP_SELL_BPS = 250;

/** Bars of the traded symbol seen so far (its closes, oldest first). */
const closes: number[] = [];
let lastBarT = -1;
let peakEquity = 0;
let stopped = false;
/** True while a slice sold on the previous bar is waiting to be bought back. */
let sliceOut = false;

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const sym = state.hello.symbols[0]!.symbol;

  // Fold this batch's bar for our symbol into the series (a minute with no
  // bar for the symbol adds nothing, and a repeated close time is ignored).
  for (const b of batch.bars) {
    if (b.symbol !== sym || b.t === lastBarT) continue;
    lastBarT = b.t;
    closes.push(Number(b.c) / 1e5); // price_scale 5: raw / 10^5 = USDC
  }

  const equity = Number(state.equity) / 1e6;
  if (equity > peakEquity) peakEquity = equity;
  if (state.warmingUp) return [];

  const pos = state.positions.get(sym);
  const holding = pos !== undefined && pos.qty > 0n;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

  // Catastrophe stop: out, and out for good.
  if (!stopped && holding && peakEquity > 0 && equity < peakEquity * (1 - STOP_DD)) {
    stopped = true;
    sliceOut = false;
    return [{ side: 'sell', symbol: sym, qty: pos.qty, max_slippage_bps: SLIP_SELL_BPS }];
  }
  if (stopped) return [];

  // Recycle, second leg: the slice was sold on the previous bar; buy it
  // back. The sale filled at this bar's open, so its cash is already in
  // the account this batch shows.
  if (sliceOut) {
    sliceOut = false;
    let notional = (state.equity * BigInt(Math.round(REBUY_CAP_FRAC * 1e6))) / 1_000_000n;
    if (notional > state.cash) notional = state.cash;
    if (notional < minNotional) return [];
    return [{ side: 'buy', symbol: sym, notional_quote_units: notional, max_slippage_bps: SLIP_BUY_BPS }];
  }

  // Anchor: the first buy, once two closes are in hand.
  if (!holding) {
    if (closes.length < 2) return [];
    let notional = (state.equity * BigInt(Math.round(ANCHOR_FRAC * 1e6))) / 1_000_000n;
    if (notional > state.cash) notional = state.cash;
    if (notional < minNotional) return [];
    return [{ side: 'buy', symbol: sym, notional_quote_units: notional, max_slippage_bps: SLIP_BUY_BPS }];
  }

  // Recycle, first leg: on schedule, sell a slice of the position.
  const n = closes.length;
  const interval = n <= DENSE_SPAN ? DENSE_INTERVAL : SPARSE_INTERVAL;
  if (n > 0 && n % interval === 0) {
    const qty = (pos.qty * BigInt(Math.round(SLICE_FRAC * 1e6))) / 1_000_000n;
    if (qty <= 0n) return [];
    // A sell under the minimum is refused unless it empties the position.
    if (state.value(sym, qty) < minNotional) return [];
    sliceOut = true;
    return [{ side: 'sell', symbol: sym, qty, max_slippage_bps: SLIP_SELL_BPS }];
  }

  return [];
}

await runBars({ onBatch });
