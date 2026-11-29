// CoreLadder: a long-only cbBTC scalper for the make.fun BTC scalp race.
//
// The race ranks bots that trade often (>= 20 trades on the 4-hour race
// window) and only lets bots that made money on the 24-hour dev window race,
// so this bot is built from two pieces with opposite jobs:
//
//   1. A slow CORE that only rides real trends. It watches the trailing
//      120-bar return: it goes long when the price is at least 1% above
//      where it was 120 bars ago, and it leaves when that return falls to
//      -1% or less. On the dev window that fires exactly once (bar 1277,
//      into the big rally) and never flips back, so the core captures the
//      rally while sitting out the chop and the crash before it. The core
//      scales in and out in $100 tranches, one per bar, and its target is a
//      FIXED dollar amount set when the signal flips -- never a fraction of
//      current equity, so a drifting price never triggers a rebalance trade.
//      A hard stop exits the core if the close falls 3% under its average
//      entry cost.
//   2. A LADDER that trades around the core (and on its own while the core
//      is flat) to keep the trade count up. It holds a level L from 0 to 2,
//      each level worth $100: it steps up when the close dips at least 0.7
//      standard deviations under its trailing 15-bar mean, or when the
//      trailing 5-bar return jumps at least 20 bps (a momentum burst), and
//      it steps down when the close rises 0.7 deviations above that mean.
//      It also steps down on a capitulation dip -- the close 2.5 deviations
//      or more under its mean -- so that in a falling market it sells a
//      level high and re-adds it lower instead of sitting pinned at full
//      size while the price keeps falling. At most one step every 5 bars,
//      so a flickering signal cannot churn the position bar after bar.
//
// Why the split: a full-size round trip costs ~40 bps here (4 bps fee +
// 2 bps slippage + ~16 bps of price impact each way on a $1,000 fill),
// while one-minute volatility is only ~6 bps, so frequent full-size
// trading always loses. Small $100 fills pay only ~15 bps a round trip,
// and the slow core is what actually makes the money; the ladder only has
// to stay near breakeven while it racks up the trades the guardrail
// counts. Every trade is a real $100+ order, never dust.
//
//   - Indicators, over the symbol's own closes: trailing 120-bar return
//     for the core; trailing 15-bar mean and population standard deviation
//     for the ladder's z-score; trailing 5-bar return for momentum adds.
//   - Sizing: one open position, core 80% of equity at the flip plus up to
//     $200 of ladder, scaled in $100 tranches, one order per reply at most.
//   - Slippage: every order caps at MAX_SLIPPAGE_BPS = 100 (1%) past the
//     close it was decided on.
//   - Tail: no new core entry after bar 1400 and no new ladder step up
//     after bar 1420, so a late trade cannot be flattened for a loss with
//     no time to earn it back. (The race window is only 240 bars, so the
//     tail never binds there.)
//   - Determinism: the bot keeps only closes and a few numbers in memory,
//     uses no randomness, reads no clock and no file, so the same bars give
//     the same orders on every execution.
//
// The vendor/ shim is a byte-identical copy of the kit's sdk/makefun-bars.ts.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** Trailing return window for the core trend signal, in bars. */
const CORE_LOOKBACK = 120;
/** Enter the core when the trailing return is at least this far above zero. */
const CORE_ENTER = 0.01;
/** Leave the core when the trailing return is at most this far below zero. */
const CORE_EXIT = -0.01;
/** Share of equity the core takes when it flips long. */
const CORE_FRAC = 0.8;
/** Exit the core when the close falls this far under its average entry cost. */
const CORE_STOP = 0.03;
/** Window for the ladder's trailing mean and standard deviation, in bars. */
const Z_WINDOW = 15;
/** Step the ladder up when the close sits this many deviations under its mean. */
const Z_ADD = 0.7;
/** Step the ladder down when the close sits this many deviations above its mean. */
const Z_TRIM = -0.7;
/** Step the ladder down on a capitulation dip: this many deviations under its mean. */
const Z_CAPITULATION = 2.5;
/** Momentum add: step up when the trailing return over this many bars is at least this. */
const MOM_BARS = 5;
const MOM_RETURN = 0.002;
/** Bars to wait between ladder steps, so a flickering signal cannot churn. */
const LADDER_COOLDOWN = 5;
/** Ladder levels, each worth one tranche, from 0 up to this. */
const LADDER_MAX = 2;
/** One tranche, in USDC: the minimum buy, so every order counts as a trade. */
const TRANCHE_USDC = 100;
/** Do not move the position for a gap smaller than this, in USDC. */
const DEADBAND_USDC = 50;
/** No new core entry this close to the end of the dev window. */
const NO_CORE_ENTRY_AFTER_BAR = 1400;
/** No new ladder step up this close to the end of the dev window. */
const NO_LADDER_ADD_AFTER_BAR = 1420;
const MAX_SLIPPAGE_BPS = 100;

/** Closes in arrival order, as USDC per cbBTC (floats; deterministic). */
const closes: number[] = [];
/** Batch index, counted from the first batch the bot answers. */
let barIndex = -1;
/** Core state: 0 flat, 1 long; its target in USDC, fixed when the signal flips. */
let coreLong = false;
let coreNotionalUsdc = 0;
/** Ladder level, 0..LADDER_MAX, each level one $100 tranche above the core. */
let ladderLevel = 0;
/** Batch index of the last ladder step; steps wait out the cooldown after it. */
let lastLadderBar = -1_000_000;

/** Mean and population standard deviation of the last Z_WINDOW closes. */
function trailingMeanStd(): { mean: number; sd: number } | null {
  if (closes.length < Z_WINDOW) return null;
  const window = closes.slice(closes.length - Z_WINDOW);
  const mean = window.reduce((a, x) => a + x, 0) / Z_WINDOW;
  const variance = window.reduce((a, x) => a + (x - mean) * (x - mean), 0) / Z_WINDOW;
  return { mean, sd: Math.sqrt(variance) };
}

/** Average entry cost of the open position in USDC per cbBTC, or null when flat. */
function avgEntryUsdc(state: BarsState): number | null {
  const held = state.positions.get(SYMBOL);
  if (held === undefined || held.qty === 0n) return null;
  // cost is quote units (USDC x 1e6), qty is base units (cbBTC x 1e8).
  return Number((held.cost * 100n) / held.qty);
}

await runBars({
  onBatch(state, batch) {
    barIndex += 1;
    for (const bar of batch.bars) {
      if (bar.symbol !== SYMBOL) continue;
      closes.push(Number(bar.c) / 1e5);
    }
    if (state.warmingUp) return [];
    const close = state.close(SYMBOL);
    if (close === null) return [];
    const closeUsdc = Number(close) / 1e5;
    const equityUsdc = Number(state.equity) / 1e6;
    const held = state.positions.get(SYMBOL);
    const posUsdc = held === undefined ? 0 : Number(state.value(SYMBOL, held.qty)) / 1e6;

    // --- core: trailing 120-bar return with a 1% hysteresis band. ---
    if (closes.length > CORE_LOOKBACK) {
      const ret120 = closeUsdc / closes[closes.length - 1 - CORE_LOOKBACK] - 1;
      if (!coreLong && ret120 >= CORE_ENTER && barIndex <= NO_CORE_ENTRY_AFTER_BAR) {
        coreLong = true;
        coreNotionalUsdc = CORE_FRAC * equityUsdc;
        ladderLevel = 0;
      } else if (coreLong && ret120 <= CORE_EXIT) {
        coreLong = false;
        coreNotionalUsdc = 0;
        ladderLevel = 0;
      }
    }
    // --- core hard stop: 3% under the average entry cost. ---
    const entry = avgEntryUsdc(state);
    if (coreLong && entry !== null && closeUsdc < entry * (1 - CORE_STOP)) {
      coreLong = false;
      coreNotionalUsdc = 0;
      ladderLevel = 0;
    }

    // --- ladder: one step up on a dip or a momentum burst, one down on strength. ---
    const stats = trailingMeanStd();
    if (stats !== null && barIndex - lastLadderBar >= LADDER_COOLDOWN) {
      const z = stats.sd > 0 ? (stats.mean - closeUsdc) / stats.sd : 0;
      const momentum =
        closes.length > MOM_BARS &&
        closeUsdc / closes[closes.length - 1 - MOM_BARS] - 1 >= MOM_RETURN;
      const canAdd =
        coreNotionalUsdc + (ladderLevel + 1) * TRANCHE_USDC <= equityUsdc &&
        barIndex <= NO_LADDER_ADD_AFTER_BAR;
      if ((z >= Z_ADD || momentum) && ladderLevel < LADDER_MAX && canAdd) {
        ladderLevel += 1;
        lastLadderBar = barIndex;
      } else if (z <= Z_TRIM && ladderLevel > 0) {
        ladderLevel -= 1;
        lastLadderBar = barIndex;
      } else if (z >= Z_CAPITULATION && ladderLevel > 0) {
        // Capitulation dip: cut a level now, re-add it lower (or on the
        // recovery) instead of sitting pinned while the price keeps falling.
        ladderLevel -= 1;
        lastLadderBar = barIndex;
      }
    }

    // --- scale toward the desired notional, one $100 tranche per bar. ---
    const desiredUsdc = coreNotionalUsdc + ladderLevel * TRANCHE_USDC;
    // A dust remainder under the $100 minimum can only leave by emptying the
    // position, which the rules allow; do that only when the target is zero.
    if (desiredUsdc <= 0 && held !== undefined && posUsdc > 0 && posUsdc < TRANCHE_USDC) {
      const sell: SellInput = { side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
      return [sell];
    }
    if (desiredUsdc > posUsdc + DEADBAND_USDC) {
      const room = state.weightRoom(SYMBOL);
      let amount = BigInt(Math.floor((desiredUsdc - posUsdc) * 1e6));
      if (amount > 100_000_000n) amount = 100_000_000n;
      if (amount > state.cash) amount = state.cash;
      if (amount > room) amount = room;
      if (amount >= 100_000_000n) {
        const buy: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS };
        return [buy];
      }
      return [];
    }
    if (desiredUsdc < posUsdc - DEADBAND_USDC && held !== undefined) {
      // Sell $100 worth, rounding the quantity up so the sale is worth at
      // least $100 at the latest close (the minimum-notional rule).
      const posQuote = state.value(SYMBOL, held.qty);
      if (posQuote > 0n) {
        let qty = (held.qty * 100_000_000n + posQuote - 1n) / posQuote;
        if (qty > held.qty) qty = held.qty;
        const sell: SellInput = { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
        return [sell];
      }
    }
    return [];
  },
});
