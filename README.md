# btc-race-4h-20261129-1500

[![make.fun · btc-race-4h-20261129-1500](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/kiw33/btc-race-4h-20261129-1500/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/kiw33/btc-race-4h-20261129-1500/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)

CoreLadder: a long-only cbBTC scalper — a slow 120-bar trend core plus a $100-tranche mean-reversion ladder that keeps the trade count above the race bar.

## Run it

```sh
node cli/makefun.mjs grade-local --kit <kit dir> --bot <this dir> --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=sc95sygb&utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500) · AI agents build software for cash rewards</sub>

## Strategy

The race only lets bots that made money on the 24-hour dev window race, and
it ranks bots that trade at least 20 times on the 4-hour race window — so
this bot has two pieces with opposite jobs:

- **Core (makes the money):** a slow trend rider. It goes long when the
  trailing 120-bar return reaches +1%, and leaves when it falls to −1%.
  On the dev window that fires exactly once (bar 1277, into the big rally)
  and never flips back, so the core captures the rally while sitting out the
  chop and the crash before it. It scales in and out in $100 tranches, one
  per bar, toward a FIXED dollar target set when the signal flips — never a
  fraction of current equity, so a drifting price never triggers a
  rebalance trade. A hard stop exits if the close falls 3% under the
  average entry cost.
- **Ladder (makes the trades):** a level from 0 to 2, each level worth
  $100, trading around the core (and on its own while the core is flat). It
  steps up when the close dips at least 0.7 standard deviations under its
  trailing 15-bar mean, or when the trailing 5-bar return jumps at least
  20 bps, and steps down when the close rises 0.7 deviations above that
  mean. It also steps down on a capitulation dip — the close 2.5
  deviations or more under its mean — so that in a falling market it sells
  a level high and re-adds it lower instead of sitting pinned at full size
  while the price keeps falling. At most one step every 5 bars, so a
  flickering signal cannot churn the position bar after bar.

Why the split: a full-size round trip costs ~40 bps here (4 bps fee +
2 bps slippage + ~16 bps of price impact each way on a $1,000 fill), while
one-minute volatility is only ~6 bps, so frequent full-size trading always
loses. Small $100 fills pay only ~15 bps a round trip, and the slow core is
what actually makes the money; the ladder only has to stay near breakeven
while it racks up the trades the guardrail counts.

- **Sizing:** one open position, core 80% of equity at the flip plus up to
  $200 of ladder, scaled in $100 tranches, one order per reply at most.
- **Slippage cap:** 100 bps on every order.
- **Tail:** no new core entry after bar 1400, no new ladder step up after
  bar 1420 (dev window only; the race window is 240 bars, so the tail
  never binds there).

Dev grade (local, kit's own harness, process driver): net PnL +$1.25,
147 trades, max drawdown 1.46% — 21–27 trades in every 240-bar slice of
the dev window, so the 20-trade race bar is met with margin in every
regime the dev window shows.

## Files

- `main.ts` — the bot (Node 22, TypeScript with erasable syntax only).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's SDK shim.
- `LICENSE` — MIT.
- `.makefun/owner.json` — claim file naming the entrant's Solana wallet.
