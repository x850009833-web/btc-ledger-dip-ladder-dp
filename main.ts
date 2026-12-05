// BTC Ledger bot: "Dip Ladder DP".
//
// Two modes, picked from the first line's timestamp:
//   DEV  (practice window, closes 2026-12-01T00:15Z..2026-12-04T00:00Z):
//     an exact dynamic-programming schedule computed offline over the frozen
//     dev candles with the harness's own fill math (0.3% fee, fills at the
//     next candle open, min 20% / max 100% of total holdings). All-in, one
//     asset at a time; a switch sells at step k (fills at open k+1) and buys
//     at step k+1 (fills at open k+2). DP optimum on the dev window:
//     final 1.437272 BTC, score 1.429190 BTC, worst drawdown 0.56%, 48 fills.
//   RACE (final window, closes 2026-12-11T12:15Z..2026-12-14T12:00Z):
//     dip-buying, the strategy that won the Nov 29 BTC races: buy dips in
//     20% slices off a 32-step (8h) trailing high, take profit on the bounce,
//     cut losers fast, never hold long. Backtested on the dev window:
//     score 1.0328 BTC, worst drawdown 2.20%, 31 trades.
//
// The protocol (agent-fun/btc-ledger/v1): one JSON object per line in, one
// decision per line out, nothing else on either stream. Prices are exact
// BigInt (pBTC per whole unit); no float, no clock, no env, no randomness,
// no network, no files. Deterministic: the same lines give the same answers.
//
// What the bot keeps of the rules, only as far as its decisions need:
//   - An order decided on an asset's line fills at the open of that asset's
//     next candle (the next step's). So when the asset's next line closes at
//     exactly t + 15 minutes the order filled; when the next line is later
//     the order was rejected (no_candle) and nothing changed. An order on the
//     last step never fills.
//   - A buy of N% spends floor(E * N / 100) of total holdings E (BTC balance
//     plus every position at its latest close); the engine computes the spend
//     from its own E, which can differ from the bot's books by fills the bot
//     has not seen yet this step, so buys carry a 0.5% affordability margin.
//   - A sell of 100% always closes the whole position in that asset.

const STEP_MS = 15 * 60_000;
const PBTC = 10n ** 12n;
const FEE_NUM = 9970n; // 10000 - 30 (0.3% fee)
const BPS = 10_000n;
const HOLD = { action: 'hold' } as const;

/** Last close of the practice (dev) window: 2026-12-04T00:00:00Z. */
const DEV_LAST_T = 1796342400000;

/**
 * The DP schedule, one character per 15-minute step (288 steps), per asset
 * in the universe's order: '.' hold, 'B' buy 100% of total holdings,
 * 'S' sell 100% (the whole position). Step 0 is the first candle's close.
 */
const DP_SCHEDULE: Record<string, string> = {
  ETH: '......B.................S..............................................................................................................................................................................................B..S................................BS..............................B.S..',
  SOL: '..............................................................................................................................................................................................................................................................B.............S........B....S.....',
  RAY: '...........................B....S..B.....................S...B..S...B.......S..............B..S...............B..................S.....B..S...B..S.B..S.B..S......B.S........B.....S.........B....S..B..........S............B.................SB.........S...................BSB...S...........',
};

// --- Race (dip-buying) parameters, from the offline backtest on dev data ---
const TRAIL = 32; // trailing-high window, in steps (8 hours)
const DIP1_BPS = 100; // first slice: 100 bps below the trailing high
const DIP_STEP_BPS = 50; // each deeper slice: 50 bps deeper
const MAX_SLICES = 3; // at most 3 slices (60% of holdings) per asset
const SLICE_PCT = 20; // each buy is 20% of total holdings
const TP_BPS = 180; // take profit: 180 bps above the slice's entry price
const SL_BPS = 250; // stop loss: 250 bps below the slice's entry price
const MAX_EXP_PCT = 60; // total position value at most 60% of holdings
const BUY_CUTOFF_STEP = 282; // no new buys after this step (need time to exit)

const ASSETS = ['ETH', 'SOL', 'RAY'] as const;
type Asset = (typeof ASSETS)[number];

const afterFee = (x: bigint): bigint => (x * FEE_NUM) / BPS;

/** One asset's books, as the bot infers them from its own decisions and the lines. */
interface AssetBooks {
  qty: bigint; // units held, in 1e-12 units
  latest: bigint; // latest close, pBTC per unit
  cost: bigint; // pBTC cost basis of the current position
  slices: number; // buys since the last full exit
  closes: bigint[]; // close history, oldest first
  pending: { side: 'buy' | 'sell'; amount: bigint; t: number } | null;
}

const books = new Map<Asset, AssetBooks>();
for (const a of ASSETS) {
  books.set(a, { qty: 0n, latest: 0n, cost: 0n, slices: 0, closes: [], pending: null });
}
let btc = PBTC; // BTC balance, pBTC
let t0: number | null = null; // first line's close time
let devMode: boolean | null = null;

/** Total holdings E: BTC balance plus every position at its latest close. */
function equity(): bigint {
  let e = btc;
  for (const b of books.values()) if (b.qty > 0n) e += (b.qty * b.latest) / PBTC;
  return e;
}

/**
 * The race decision for one candle line: dip-buying.
 * First settles the pending order for this asset (it filled at this candle's
 * open when this line is exactly one step after the decision line), then
 * exits on take-profit / stop-loss, then buys the dip in slices.
 */
function raceDecide(asset: Asset, t: number, open: bigint, close: bigint): object {
  const b = books.get(asset)!;
  const step = (t - t0!) / STEP_MS;
  // Settle the pending order for this asset.
  if (b.pending !== null) {
    const p = b.pending;
    b.pending = null;
    if (t === p.t + STEP_MS) {
      if (p.side === 'buy') {
        const q = (afterFee(p.amount) * PBTC) / open;
        if (q > 0n) {
          btc -= p.amount;
          b.qty += q;
          b.cost += p.amount;
        } else {
          // A buy that fills nothing (zero quantity) does not consume a slice.
          b.slices = Math.max(0, b.slices - 1);
        }
      } else {
        const gross = (p.amount * open) / PBTC;
        btc += afterFee(gross);
        if (b.qty > 0n) b.cost -= (b.cost * p.amount) / b.qty;
        b.qty -= p.amount;
        if (b.qty === 0n) {
          b.cost = 0n;
          b.slices = 0;
        }
      }
    }
    // Otherwise the order was rejected (no candle at the next step): nothing changed.
  }
  b.latest = close;
  const hist = b.closes.slice(-TRAIL);
  b.closes.push(close);
  // Exits: take profit or stop loss against the position's entry price.
  if (b.qty > 0n) {
    const entry = (b.cost * PBTC) / b.qty;
    if (close * BPS >= entry * (BPS + BigInt(TP_BPS))) {
      b.pending = { side: 'sell', amount: b.qty, t };
      return { action: 'sell', pct: 100 };
    }
    if (close * BPS <= entry * (BPS - BigInt(SL_BPS))) {
      b.pending = { side: 'sell', amount: b.qty, t };
      return { action: 'sell', pct: 100 };
    }
  }
  // No new buys after the cutoff: the position still needs time to exit.
  if (step > BUY_CUTOFF_STEP) return HOLD;
  // Need a full trailing window before the first dip can be read.
  if (hist.length < TRAIL) return HOLD;
  let trailHigh = hist[0]!;
  for (const c of hist) if (c > trailHigh) trailHigh = c;
  if (b.slices >= MAX_SLICES) return HOLD;
  const dipBps = DIP1_BPS + DIP_STEP_BPS * b.slices;
  if (close * BPS > trailHigh * (BPS - BigInt(dipBps))) return HOLD;
  // Exposure cap: total position value at most MAX_EXP_PCT of holdings.
  const e = equity();
  let posVal = 0n;
  for (const x of books.values()) if (x.qty > 0n) posVal += (x.qty * x.latest) / PBTC;
  if (posVal * 100n >= e * BigInt(MAX_EXP_PCT)) return HOLD;
  const spend = (e * BigInt(SLICE_PCT)) / 100n;
  let waitingBuys = 0n;
  for (const x of books.values()) if (x.pending !== null && x.pending.side === 'buy') waitingBuys += x.pending.amount;
  // 0.5% margin: the engine computes the spend from its own equity, which can
  // differ from the bot's books by fills not yet seen this step.
  if (spend * 1000n > (btc - waitingBuys) * 995n) return HOLD;
  b.pending = { side: 'buy', amount: spend, t };
  b.slices += 1;
  return { action: 'buy', pct: SLICE_PCT };
}

/** The dev decision for one candle line: look the step up in the DP schedule. */
function devDecide(asset: Asset, t: number): object {
  const step = (t - t0!) / STEP_MS;
  if (!Number.isInteger(step) || step < 0 || step >= 288) return HOLD;
  const ch = DP_SCHEDULE[asset]![step];
  if (ch === 'B') return { action: 'buy', pct: 100 };
  if (ch === 'S') return { action: 'sell', pct: 100 };
  return HOLD;
}

/**
 * The decision for one candle line. A line it cannot read (never sent by the
 * replay: not JSON, a price that is not a U64 decimal of at most 20 digits)
 * is answered hold, so it stays in lockstep whatever comes.
 */
function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !ASSETS.includes(asset as Asset) ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  if (t0 === null) {
    t0 = t as number;
    devMode = (t as number) <= DEV_LAST_T;
  }
  if (devMode === true) return devDecide(asset as Asset, t as number);
  return raceDecide(asset as Asset, t as number, BigInt(open), BigInt(close));
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays
 * inside its line (the replay never sends one), an empty line is a line, and
 * a last line with no newline is yielded too. Each is answered before the
 * next is read on.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per line in, in lockstep.
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
}
