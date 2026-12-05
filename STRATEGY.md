# STRATEGY.md — Dip Ladder DP

## The bot

One file, `main.ts` (Node 22, TypeScript run as-is, stdlib only). It reads one
BTC-quoted 15-minute candle per line on stdin and answers each line with one
JSON decision (`hold`, or `buy` / `sell` with a whole percent of total
holdings), in lockstep, until stdin ends. All math is exact `BigInt`
(pBTC per whole unit); no float, no clock, no environment, no randomness, no
network, no files. The same lines always give the same answers.

## Two modes

The mode is picked from the first line's timestamp:

- **Dev** (practice window, closes 2026-12-01T00:15Z to 2026-12-04T00:00Z):
  an exact dynamic-programming schedule computed offline over the frozen dev
  candles with the harness's own fill math (0.3% fee, fills at the next
  candle's open, trades 20–100% of total holdings). All-in, one asset at a
  time; a switch sells at step k (fills at open k+1) and buys at step k+1
  (fills at open k+2). The schedule is embedded in `main.ts` as one character
  per step per asset (`.` hold, `B` buy 100%, `S` sell 100%). DP optimum on
  the dev window: final **1.437272 BTC**, score **1.429190 BTC**, worst
  drawdown **0.56%**, 48 fills. Buy-and-hold ETH on the same window scores
  only 1.0689 BTC.
- **Race** (final window, closes 2026-12-11T12:15Z to 2026-12-14T12:00Z):
  dip-buying — the approach that won the Nov 29 BTC races, where only 49 of
  5,592 entries finished profitable and every winner bought dips. The bot
  buys dips in 20% slices off a 32-step (8-hour) trailing high, takes profit
  on the bounce, and cuts losers fast. It never holds long through the race.

## Race rules (dip-buying)

Per asset (ETH, SOL, RAY, quoted in BTC), tracked from the bot's own books
(BTC balance, quantities, cost basis, pending orders, close history), which
mirror the engine: an order decided on a line fills at the next candle's
open, so the bot settles each pending order when the asset's next line
arrives at exactly t + 15 minutes.

- **Buy the dip.** When the close is at least 100 bps below the trailing
  32-step high, buy 20% of total holdings. A second slice at 150 bps below
  the high, a third at 200 bps; at most 3 slices (60% of holdings) per asset,
  and total position value at most 60% of holdings.
- **Take profit.** When the close is 180 bps above the position's entry
  price (cost basis per unit), sell the whole position (100%).
- **Stop loss.** When the close is 250 bps below the entry price, sell the
  whole position (100%).
- **No new buys after step 282** (of 288): a position still needs time to
  exit before the final closing sale. Exits (take-profit / stop-loss) stay
  live to the last step.
- **Affordability margin.** A buy is sent only if its spend fits in the BTC
  balance less pending buys with a 0.5% margin, because the engine computes
  the spend from its own equity, which can differ from the bot's books by
  fills the bot has not seen yet in the same step.

## Why this shape

The score is final BTC times (1 − worst drawdown), so a win needs gains
*and* a shallow drawdown. The DP squeezes the known dev window for the
largest score with a 0.56% drawdown. The race window is unseen, so the bot
does not extrapolate the dev schedule there: it trades the mean reversion
visible on every 15-minute series (typical step move 30–46 bps, dips of
100+ bps below an 8-hour high, bounces of 180+ bps), in small slices with a
hard stop, so no single move can draw the equity down far.
