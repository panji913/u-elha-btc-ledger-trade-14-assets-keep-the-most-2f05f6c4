// BTC Ledger bot — make.fun btc-ledger/v1 harness.
//
// Protocol: read one JSON candle line per asset from stdin, answer each line
// with exactly one JSON decision line on stdout, then exit on EOF.
//
//   in:  {"asset":"ETH","t":<close ms>,"open":"…","high":"…","low":"…",
//         "close":"…","volume":"0"}   (prices: pBTC per whole unit, strings)
//   out: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
//        N is a whole number, 20..100, percent of total holdings.
//
// The bot starts with 1.0 BTC of paper money, trades ETH, SOL and RAY
// against BTC on 15-minute candles, pays a 0.3% fee per filled trade, and is
// scored on final BTC times (1 - worst drawdown). It never touches the
// network, never uses the clock or randomness: the same input always yields
// the same answers, byte for byte.
//
// Strategy, in one paragraph: stay in BTC unless an asset shows a confirmed
// uptrend against BTC; ride that trend with a fixed slice of holdings; leave
// at the first sign the trend broke, at a trailing give-back stop, or when
// total equity slips too far below its peak. Everything else is accounting
// so the bot always knows what it owns and what it has already ordered.
//
// Run: node main.ts   (Node 22+, only erasable TypeScript is used)

type Action = "hold" | "buy" | "sell";

interface Candle {
  asset: string;
  t: number;
  open: string;
  high: string;
  low: string;
  close: string;
  volume: string;
}

// ---------------------------------------------------------------------------
// Tunables. Chosen for 15-minute bars over a 72-hour window (288 steps):
// a 12-bar fast average reacts within ~3h, a 48-bar slow one within ~12h,
// so entries wait for a real trend and exits do not fire on every wobble.
// ---------------------------------------------------------------------------
const FAST_SPAN = 12;
const SLOW_SPAN = 48;
const WARMUP_BARS = SLOW_SPAN; // bars of history before an asset may be bought
const BUY_PCT = 30; // percent of total holdings per entry
const MIN_BUY_PCT = 20; // harness minimum; fallback when 30% does not fit
const HARD_STOP = 0.94; // sell when close falls 6% below the entry close
const EQUITY_GUARD_PCT = 97n; // sell everything when equity drops 3% below its peak
const DEFENSIVE_PCT = 95n; // below 5% under the all-time peak: stop trading for good
const COOLDOWN_BARS = 12; // bars to wait before re-entering an asset just sold
const SLOW_RISE_BARS = 12; // slow average must be rising over this many bars
const SLOW_RISE_MIN = 1.002; // ... by at least 0.2%
const CROSS_MARGIN = 1.005; // fast average must clear the slow one by 0.5% to enter
const LAST_BUY_BAR = 270; // stop opening new trades near the end of the window
const BAR_MS = 15 * 60 * 1000;
const FEE_NUM = 9970n; // a fill keeps 99.7% after the 0.3% fee
const FEE_DEN = 10000n;
const PICO = 1000000000000n; // 10^12: pBTC per BTC, price units per whole unit

// ---------------------------------------------------------------------------
// Exact-integer ledger. The engine values everything in integers, so the bot
// mirrors it with BigInt and only uses floating point for trend signals.
// ---------------------------------------------------------------------------
let btcBalance = 1000000000000n; // pBTC; starts at 1.0 BTC
let equityPeak = 1000000000000n; // highest total holdings since the last guard reset
let allTimePeak = 1000000000000n; // highest total holdings ever; never reset
let guardActive = false; // true while the equity guard is unwinding positions
let defensiveMode = false; // true once equity falls 5% under the all-time peak
let barIndex = 0; // counts steps (one step = one line per asset)
let lastStepT = -1;

interface Position {
  qty: bigint; // 10^-12 units of the asset
  entryOpen: bigint; // pBTC per unit paid at the fill
  bestClose: bigint; // highest close seen while holding, in pBTC per unit
}

interface Pending {
  kind: "buy" | "sell";
  spend: bigint; // buy: pBTC committed; sell: unused (qty is fixed instead)
  qty: bigint; // sell: 10^-12 units to sell at the fill
  decidedT: number; // close time of the line the order was decided on
}

interface AssetState {
  closes: number[]; // recent closes as floats, for the averages
  emaFast: number;
  emaSlow: number;
  slowHistory: number[]; // slow average per bar, to test whether it is rising
  bars: number;
  latestClose: bigint;
  position: Position | null;
  pending: Pending | null;
  cooldownUntil: number; // bar index before which no new entry is allowed
}

const assets = new Map<string, AssetState>();

function assetState(asset: string): AssetState {
  let s = assets.get(asset);
  if (!s) {
    s = {
      closes: [],
      emaFast: 0,
      emaSlow: 0,
      slowHistory: [],
      bars: 0,
      latestClose: 0n,
      position: null,
      pending: null,
      cooldownUntil: 0,
    };
    assets.set(asset, s);
  }
  return s;
}

function valueOf(qty: bigint, price: bigint): bigint {
  return (qty * price) / PICO;
}

// Total holdings E: BTC balance plus every position at its latest close.
function totalHoldings(): bigint {
  let e = btcBalance;
  for (const s of assets.values()) {
    if (s.position) e += valueOf(s.position.qty, s.latestClose);
  }
  return e;
}

// BTC still free to commit: balance minus spends of buys waiting to fill.
function freeBtc(): bigint {
  let reserved = 0n;
  for (const s of assets.values()) {
    if (s.pending && s.pending.kind === "buy") reserved += s.pending.spend;
  }
  return btcBalance - reserved;
}

// ---------------------------------------------------------------------------
// Fills. An order decided on one line fills at the next candle's open for
// the same asset, before that step's lines are answered. When the next line
// for the asset arrives, settle the pending order against this line's open.
// An order whose asset has no candle at the next step never fills: if the
// line that arrives is later than the very next step, the order is dropped.
// ---------------------------------------------------------------------------
function settlePending(s: AssetState, line: Candle): void {
  const p = s.pending;
  if (!p) return;
  s.pending = null;
  const open = BigInt(line.open);
  if (line.t !== p.decidedT + BAR_MS) {
    // Not the immediately following candle: the order never filled.
    return;
  }
  if (p.kind === "buy") {
    const afterFee = (p.spend * FEE_NUM) / FEE_DEN;
    const qty = (afterFee * PICO) / open;
    if (qty === 0n) return; // rejected at the fill, no BTC taken
    btcBalance -= p.spend;
    s.position = { qty, entryOpen: open, bestClose: open };
  } else {
    const qty = p.qty > 0n ? p.qty : 0n;
    if (qty === 0n || !s.position) return;
    const held = s.position.qty;
    const sold = qty >= held ? held : qty;
    const proceeds = (valueOf(sold, open) * FEE_NUM) / FEE_DEN;
    btcBalance += proceeds;
    const left = held - sold;
    s.position = left === 0n ? null : { ...s.position, qty: left };
  }
}

// ---------------------------------------------------------------------------
// Trend signals. Exponential averages of the close, seeded on the first
// close and updated once per line. Averages are only trusted after the
// warm-up bars have passed.
// ---------------------------------------------------------------------------
function updateTrend(s: AssetState, closeNum: number): void {
  s.bars += 1;
  s.closes.push(closeNum);
  if (s.closes.length > SLOW_SPAN * 2) s.closes.shift();
  if (s.bars === 1) {
    s.emaFast = closeNum;
    s.emaSlow = closeNum;
  } else {
    const aFast = 2 / (FAST_SPAN + 1);
    const aSlow = 2 / (SLOW_SPAN + 1);
    s.emaFast += aFast * (closeNum - s.emaFast);
    s.emaSlow += aSlow * (closeNum - s.emaSlow);
  }
  s.slowHistory.push(s.emaSlow);
  if (s.slowHistory.length > SLOW_RISE_BARS + 1) s.slowHistory.shift();
}

// Is the slow average genuinely rising? In chop the fast average crosses the
// slow one constantly while the slow one goes nowhere; requiring a rising
// slow average keeps the bot out of those noise trades.
function slowRising(s: AssetState): boolean {
  if (s.slowHistory.length <= SLOW_RISE_BARS) return false;
  const then = s.slowHistory[0];
  return s.emaSlow > then * SLOW_RISE_MIN;
}

// ---------------------------------------------------------------------------
// One decision for one line. The order of work matters: settle the fill
// first (it changes what we own), then refresh the signal, then decide.
// ---------------------------------------------------------------------------
function decide(line: Candle): { action: Action; pct?: number } {
  if (line.t !== lastStepT) {
    lastStepT = line.t;
    barIndex += 1;
  }
  const s = assetState(line.asset);
  settlePending(s, line);

  const close = BigInt(line.close);
  const closeNum = Number(line.close);
  s.latestClose = close;
  updateTrend(s, closeNum);

  // Track the position's best close for the trailing stop.
  if (s.position && close > s.position.bestClose) s.position.bestClose = close;

  // Equity guard: if total holdings fell below the peak by the guard
  // threshold, unwind everything and stop opening new trades until flat.
  // The guard peak re-baselines after each unwind, so one bad episode does
  // not block the rest of the window — but the all-time peak never resets:
  // once equity is 5% under it, the bot goes defensive for good, which caps
  // the worst drawdown the score can suffer.
  const equity = totalHoldings();
  if (equity > equityPeak) equityPeak = equity;
  if (equity > allTimePeak) allTimePeak = equity;
  if (!defensiveMode && equity * 100n < allTimePeak * DEFENSIVE_PCT) {
    defensiveMode = true;
    guardActive = true;
  }
  if (!guardActive && equity * 100n < equityPeak * EQUITY_GUARD_PCT) guardActive = true;
  if (guardActive) {
    const flat = [...assets.values()].every(
      (a) => !a.position && !a.pending,
    );
    if (flat) {
      guardActive = false;
      equityPeak = equity;
    }
  }

  const holding = s.position !== null;
  const warmedUp = s.bars >= WARMUP_BARS;

  // --- Exits (checked before entries so a sell and a buy never collide) ---
  if (holding && !s.pending) {
    const pos = s.position as Position;
    const trendBroken = warmedUp && s.emaFast < s.emaSlow;
    const trailHit = close * 100n < pos.bestClose * 96n; // 4% below best close
    const hardStopHit = close * 100n < pos.entryOpen * 94n;
    if (guardActive || trendBroken || trailHit || hardStopHit) {
      // Sell the whole position: asking for 100% always closes it, even if
      // the position has shrunk below the 20% minimum.
      const qty = pos.qty;
      s.pending = { kind: "sell", spend: 0n, qty, decidedT: line.t };
      s.cooldownUntil = barIndex + COOLDOWN_BARS;
      return { action: "sell", pct: 100 };
    }
  }

  // --- Entries ---
  // All four confirmations must hold: warmed up, fast clearly above slow,
  // price above fast, and the slow average itself rising. The last two are
  // the chop filter: they keep the bot out of sideways markets where
  // average crosses fire on noise and fees eat the ledger.
  if (
    !holding &&
    !s.pending &&
    warmedUp &&
    !guardActive &&
    !defensiveMode &&
    barIndex <= LAST_BUY_BAR &&
    barIndex >= s.cooldownUntil &&
    s.emaFast > s.emaSlow * CROSS_MARGIN &&
    closeNum > s.emaFast &&
    slowRising(s)
  ) {
    const e = totalHoldings();
    for (const pct of [BUY_PCT, MIN_BUY_PCT]) {
      const spend = (e * BigInt(pct)) / 100n;
      if (spend > 0n && spend <= freeBtc()) {
        s.pending = { kind: "buy", spend, qty: 0n, decidedT: line.t };
        return { action: "buy", pct };
      }
    }
  }

  return { action: "hold" };
}

// ---------------------------------------------------------------------------
// Line loop. Buffer stdin, answer each complete line, never write anything
// except decision lines to stdout. A malformed line is answered with a hold
// so the run never stalls on bad input.
// ---------------------------------------------------------------------------
let buffer = "";
let out: string[] = [];

function flushOut(): void {
  if (out.length === 0) return;
  process.stdout.write(out.join("\n") + "\n");
  out = [];
}

function handleLine(raw: string): void {
  if (raw.trim() === "") return;
  let decision: { action: Action; pct?: number } = { action: "hold" };
  try {
    const line = JSON.parse(raw) as Candle;
    if (
      typeof line.asset === "string" &&
      typeof line.t === "number" &&
      typeof line.open === "string" &&
      typeof line.close === "string"
    ) {
      decision = decide(line);
    }
  } catch {
    decision = { action: "hold" };
  }
  out.push(
    decision.pct === undefined
      ? `{"action":"${decision.action}"}`
      : `{"action":"${decision.action}","pct":${decision.pct}}`,
  );
  // Answer promptly: the harness sends the next line only after this one.
  flushOut();
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let idx = buffer.indexOf("\n");
  while (idx !== -1) {
    const raw = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    handleLine(raw.replace(/\r$/, ""));
    idx = buffer.indexOf("\n");
  }
});
process.stdin.on("end", () => {
  if (buffer.trim() !== "") handleLine(buffer);
  flushOut();
});
