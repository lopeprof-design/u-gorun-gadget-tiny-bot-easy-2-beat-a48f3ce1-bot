// Sela — a tiny momentum-rotation bot for the Solana hourly-bars replay.
//
// hello: the harness greets the bot with the universe, capital and caps, then
// sends one batch of bars per hour; the bot answers each batch with orders.
// Strategy, in plain words:
//   - Follow the trend: hold only symbols whose fast EMA sits above its slow
//     EMA and whose trailing 24-bar return is positive.
//   - Rank the qualifying symbols by that 24-bar return and hold the best 3,
//     rebalancing every 8 bars, long only, never more than 25% of equity in
//     any one symbol (the harness cap).
//   - Cut losers fast: sell a position that falls 6% under its entry cost,
//     8% under its peak value since entry, or whose fast EMA drops under its
//     slow EMA. A sell's proceeds never fund a buy in the same reply, so buys
//     wait for the next batch after any sell.
//   - Otherwise sit in USDC. In a falling market that is the whole edge:
//     buy-and-hold bleeds while this bot waits in cash.
// Everything is deterministic: no clock, no randomness, no environment, no
// network — the same bars always give the same orders, run after run.

import { createInterface } from 'node:readline';

// --- wire types (agent-fun/bars-replay/v1, as the harness speaks it) --------
type U64 = string;
interface HelloSymbol { symbol: string; mint: string; price_scale: number; qty_scale: number }
interface Hello {
  type: 'hello'; protocol: string; seed: U64; symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: U64 };
  bar_interval: string; first_close_ms: number;
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: U64 };
  latency_bars: number; warmup_bars?: number;
}
interface Bar { symbol: string; t: number; o: U64; h: U64; l: U64; c: U64; v: U64 | null; o_depth: U64[]; c_depth: U64[] }
interface Position { symbol: string; qty: U64; cost_quote_units: U64 }
interface Account { cash_quote_units: U64; positions: Position[]; equity_quote_units: U64 }
interface Fill { client_id: string; symbol: string; side: string; status: string; reason: string | null; decided_bar: number; fill_bar: number; price: U64; qty: U64; notional_quote_units: U64; fee_quote_units: U64 }
interface Batch { type: 'batch'; seq: number; t: number; bars: Bar[]; fills: Fill[]; account: Account }
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: U64; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: U64; max_slippage_bps: number };

// --- strategy parameters ----------------------------------------------------
const FAST_SPAN = 8; // bars for the fast EMA
const SLOW_SPAN = 21; // bars for the slow EMA
const LOOKBACK = 24; // bars for the momentum ranking
const TOP_N = 3; // symbols held at most
const REBALANCE_EVERY = 8; // bars between rotations
const STOP_FROM_COST_BPS = 600; // sell at -6% from entry cost
const STOP_FROM_PEAK_BPS = 800; // sell at -8% from the peak value held
const MAX_SLIPPAGE_BPS = 100; // 1% past the close the order was decided on
const BPS = 10_000n;

// --- per-symbol series --------------------------------------------------------
interface Series {
  closes: number[]; // close price in USDC (float), one per bar seen
  fast: number | null; // EMA(FAST_SPAN), seeded as the mean of its first span
  slow: number | null; // EMA(SLOW_SPAN), seeded the same way
  fastWarm: number[];
  slowWarm: number[];
  peak: bigint; // highest position value seen since entry, quote units
}

const series = new Map<string, Series>();
function getSeries(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { closes: [], fast: null, slow: null, fastWarm: [], slowWarm: [], peak: 0n };
    series.set(symbol, s);
  }
  return s;
}

function emaStep(warm: number[], span: number, value: number | null, close: number): number | null {
  if (value !== null) return value + (2 / (span + 1)) * (close - value);
  warm.push(close);
  if (warm.length === span) return warm.reduce((a, x) => a + x, 0) / span;
  return null;
}

// --- bot state ----------------------------------------------------------------
let hello: Hello | null = null;
let warmupBars = 0;
let seq = -1;
let cash = 0n;
let equity = 0n;
const positions = new Map<string, { qty: bigint; cost: bigint }>();
const symbols = new Map<string, HelloSymbol>();
let nextRebalance = LOOKBACK;
let pendingBuys: string[] | null = null;
let nextClientId = 1;

function clientId(): string {
  return `o${nextClientId++}`;
}

/** A position's current value in quote units, from its qty and latest close. */
function valueOf(symbol: string): bigint {
  const p = positions.get(symbol);
  const s = symbols.get(symbol);
  const ser = series.get(symbol);
  if (p === undefined || s === undefined || ser === undefined || ser.closes.length === 0) return 0n;
  const lastBar = latestBar.get(symbol);
  if (lastBar === undefined) return 0n;
  const price = BigInt(lastBar.c);
  const quoteScale = hello!.capital.quote_scale;
  return (p.qty * price * 10n ** BigInt(quoteScale)) / 10n ** BigInt(s.qty_scale + s.price_scale);
}

const latestBar = new Map<string, Bar>();

/** Trailing 24-bar return as a cross-multiplied comparison: a over b wins when a.now*a.then... (see rank). */
function rankedTargets(): string[] {
  const ranked: { symbol: string; now: number; then: number }[] = [];
  for (const [symbol, s] of series) {
    if (s.closes.length <= LOOKBACK) continue;
    if (s.fast === null || s.slow === null || s.fast <= s.slow) continue;
    const now = s.closes[s.closes.length - 1]!;
    const then = s.closes[s.closes.length - 1 - LOOKBACK]!;
    if (now <= then) continue; // momentum must be positive
    ranked.push({ symbol, now, then });
  }
  ranked.sort((a, b) => {
    const l = a.now / a.then;
    const r = b.now / b.then;
    if (l !== r) return r - l; // best return first
    return a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0;
  });
  return ranked.slice(0, TOP_N).map((x) => x.symbol);
}

function buyOrders(want: readonly string[]): Order[] {
  if (hello === null) return [];
  const { caps, fees } = hello;
  const room = Math.min(TOP_N, caps.max_open_positions, caps.max_orders_per_bar) - positions.size;
  const coming = want.filter((s) => !positions.has(s) && latestBar.has(s)).slice(0, Math.max(room, 0));
  if (coming.length === 0 || cash <= 0n) return [];
  const even = cash / BigInt(coming.length);
  const byWeight = (BigInt(caps.max_weight_bps) * equity) / BPS;
  const slice = even < byWeight ? even : byWeight;
  if (slice <= 0n || slice < BigInt(fees.min_notional_quote_units)) return [];
  return coming.map((symbol): Order => ({
    side: 'buy', client_id: clientId(), symbol,
    notional_quote_units: slice.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS,
  }));
}

function sellAll(symbol: string): Order | null {
  const p = positions.get(symbol);
  if (p === undefined || p.qty <= 0n) return null;
  return { side: 'sell', client_id: clientId(), symbol, qty: p.qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS };
}

/** Decide this batch's orders. Sells first; buys wait a batch after any sell. */
function decide(): Order[] {
  if (hello === null || seq < warmupBars) return [];
  // Pending buys from a rebalance whose sells filled last bar.
  if (pendingBuys !== null) {
    const want = pendingBuys.filter((s) => {
      const ser = series.get(s);
      return ser !== undefined && ser.fast !== null && ser.slow !== null && ser.fast > ser.slow;
    });
    pendingBuys = null;
    return buyOrders(want);
  }
  // Exits: stop-loss from cost, trailing stop from peak, EMA trend break.
  const exits: Order[] = [];
  for (const [symbol, p] of positions) {
    const ser = series.get(symbol);
    const v = valueOf(symbol);
    if (ser !== undefined && v > ser.peak) ser.peak = v;
    const trendBroken = ser !== undefined && ser.fast !== null && ser.slow !== null && ser.fast < ser.slow;
    const underCost = v * BPS < p.cost * (BPS - BigInt(STOP_FROM_COST_BPS));
    const underPeak = ser !== undefined && ser.peak > 0n && v * BPS < ser.peak * (BPS - BigInt(STOP_FROM_PEAK_BPS));
    if (trendBroken || underCost || underPeak) {
      const o = sellAll(symbol);
      if (o !== null) exits.push(o);
    }
  }
  if (exits.length > 0) return exits;
  // Rotation, every REBALANCE_EVERY bars once history is long enough.
  if (seq < nextRebalance) return [];
  nextRebalance = seq + REBALANCE_EVERY;
  const want = rankedTargets();
  const sells: Order[] = [];
  for (const [symbol] of positions) {
    if (!want.includes(symbol)) {
      const o = sellAll(symbol);
      if (o !== null) sells.push(o);
    }
  }
  if (sells.length > 0) {
    pendingBuys = want;
    return sells;
  }
  return buyOrders(want);
}

// --- the line loop: read hello / batch / done, answer one reply per batch ----
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
const out = process.stdout;

for await (const line of lines) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as { type?: string };
  if (msg.type === 'hello') {
    hello = msg as unknown as Hello;
    warmupBars = hello.warmup_bars ?? 0;
    cash = BigInt(hello.capital.quote_units);
    equity = cash;
    for (const s of hello.symbols) symbols.set(s.symbol, s);
    nextRebalance = Math.max(LOOKBACK, warmupBars);
    continue;
  }
  if (msg.type === 'batch') {
    const batch = msg as unknown as Batch;
    seq = batch.seq;
    for (const b of batch.bars) {
      latestBar.set(b.symbol, b);
      const s = getSeries(b.symbol);
      const sym = symbols.get(b.symbol);
      if (sym === undefined) continue;
      const close = Number(BigInt(b.c)) / 10 ** sym.price_scale;
      s.closes.push(close);
      s.fast = emaStep(s.fastWarm, FAST_SPAN, s.fast, close);
      s.slow = emaStep(s.slowWarm, SLOW_SPAN, s.slow, close);
    }
    cash = BigInt(batch.account.cash_quote_units);
    equity = BigInt(batch.account.equity_quote_units);
    positions.clear();
    for (const p of batch.account.positions) {
      positions.set(p.symbol, { qty: BigInt(p.qty), cost: BigInt(p.cost_quote_units) });
      const ser = getSeries(p.symbol);
      if (ser.peak === 0n) ser.peak = valueOf(p.symbol);
    }
    const orders = decide();
    const reply = JSON.stringify({ type: 'reply', seq: batch.seq, orders });
    out.write(`${reply}\n`);
    continue;
  }
  if (msg.type === 'done') break;
  throw new Error(`unknown message type ${String(msg.type)}`);
}
