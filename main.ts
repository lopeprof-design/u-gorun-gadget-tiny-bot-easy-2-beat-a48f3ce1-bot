// Sela — a dip-buying bot for the Solana hourly-bars replay.
//
// hello: the harness greets the bot with the universe, capital and caps, then
// sends one batch of bars per hour; the bot answers each batch with orders.
// The idea, in plain words: hourly memecoin bars are choppy — trends that
// look strong at the close usually mean-revert within a few bars, so chasing
// them bleeds. Sharp dips bounce instead. This bot buys a dip and banks a
// small, quick profit:
//   - Entry: a symbol is oversold — its CCI(14) at or under -50, a standard
//     overbought/oversold gauge over the typical price — while its medium
//     trend is still up (EMA(12) above EMA(26)) and it has not fallen more
//     than 10% over the last 48 bars (no catching a collapsing knife).
//   - Exit: take profit at +2% over entry cost, or stop out at -2% under it.
//     No trailing, no re-entry the same bar a symbol was sold on.
//   - Size: at most 5 open positions, each at most 25% of equity (the
//     harness cap), bought from cash on hand only — a sell decided on this
//     bar fills at the next open and never funds a buy in the same reply.
//   - Otherwise sit in USDC. In a falling market that is the whole edge:
//     buy-and-hold bleeds while this bot waits in cash and picks up bounces.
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
interface Batch { type: 'batch'; seq: number; t: number; bars: Bar[]; fills: unknown[]; account: Account }
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: U64; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: U64; max_slippage_bps: number };

// --- strategy parameters ----------------------------------------------------
const FAST_SPAN = 12; // bars for the faster EMA (trend gate)
const SLOW_SPAN = 26; // bars for the slower EMA (trend gate)
const CCI_BARS = 14; // bars for the CCI dip gauge
const CCI_ENTRY_AT_MOST = -50; // oversold: enter at or under this CCI
const CCI_SCALE = 0.015; // Lambert's constant, as the CCI divides by it
const MAX_FALL_48 = -0.10; // skip a symbol down more than 10% in 48 bars
const TAKE_PROFIT = 102n; // exit at 102% of entry cost (+2%): +1% banked too
// little per win on these choppy bars, +3% rarely reached and leaves only 9
// trades on the dev window — +2% is the tested middle.
const STOP_LOSS = 98n; // exit at 98% of entry cost (-2%)
const MAX_POSITIONS = 5; // symbols held at most
const MAX_SLIPPAGE_BPS = 100; // 1% past the close the order was decided on
const BPS = 10_000n;

// --- per-symbol series --------------------------------------------------------
interface Series {
  closes: number[]; // close price in USDC (float), one per bar seen
  typical: number[]; // last CCI_BARS typical prices (h+l+c)/3, oldest first
  fast: number | null; // EMA(FAST_SPAN), seeded as the mean of its first span
  slow: number | null; // EMA(SLOW_SPAN), seeded the same way
  fastWarm: number[];
  slowWarm: number[];
}

const series = new Map<string, Series>();
function getSeries(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { closes: [], typical: [], fast: null, slow: null, fastWarm: [], slowWarm: [] };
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

/** CCI(14) of the symbol's latest bar: (typical - mean) / (0.015 x mean abs deviation). */
function cci(s: Series): number | null {
  if (s.typical.length < CCI_BARS) return null;
  const mean = s.typical.reduce((a, x) => a + x, 0) / CCI_BARS;
  const mad = s.typical.reduce((a, x) => a + Math.abs(x - mean), 0) / CCI_BARS;
  if (mad === 0) return 0;
  return (s.typical[s.typical.length - 1]! - mean) / (CCI_SCALE * mad);
}

// --- bot state ----------------------------------------------------------------
let hello: Hello | null = null;
let warmupBars = 0;
let seq = -1;
let cash = 0n;
let equity = 0n;
const positions = new Map<string, { qty: bigint; cost: bigint }>();
const symbols = new Map<string, HelloSymbol>();
const latestBar = new Map<string, Bar>();
let nextClientId = 1;

function clientId(): string {
  return `o${nextClientId++}`;
}

/** A position's current value in quote units, from its qty and latest close. */
function valueOf(symbol: string): bigint {
  const p = positions.get(symbol);
  const s = symbols.get(symbol);
  const b = latestBar.get(symbol);
  if (p === undefined || s === undefined || b === undefined || hello === null) return 0n;
  const price = BigInt(b.c);
  return (p.qty * price * 10n ** BigInt(hello.capital.quote_scale)) / 10n ** BigInt(s.qty_scale + s.price_scale);
}

/** Decide this batch's orders: exits first, then dip entries from cash on hand. */
function decide(): Order[] {
  if (hello === null || seq < warmupBars) return [];
  const { caps, fees } = hello;
  const orders: Order[] = [];
  const sold = new Set<string>();
  // Exits: bank +2% or cut at -2% of entry cost.
  for (const [symbol, p] of positions) {
    const v = valueOf(symbol);
    if (v * 100n >= p.cost * TAKE_PROFIT || v * 100n <= p.cost * STOP_LOSS) {
      orders.push({ side: 'sell', client_id: clientId(), symbol, qty: p.qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
      sold.add(symbol);
    }
  }
  // Entries: oversold dip, trend still up, no recent collapse.
  let room = Math.min(MAX_POSITIONS, caps.max_open_positions) - positions.size;
  let spendable = cash;
  for (const { symbol } of hello.symbols) {
    if (room <= 0 || orders.length >= caps.max_orders_per_bar) break;
    if (positions.has(symbol) || sold.has(symbol)) continue;
    const s = series.get(symbol);
    if (s === undefined || s.fast === null || s.slow === null || s.fast <= s.slow) continue;
    const c = cci(s);
    if (c === null || c > CCI_ENTRY_AT_MOST) continue;
    if (s.closes.length >= 49) {
      const now = s.closes[s.closes.length - 1]!;
      const then = s.closes[s.closes.length - 49]!;
      if ((now - then) / then < MAX_FALL_48) continue;
    }
    const byWeight = (BigInt(caps.max_weight_bps) * equity) / BPS;
    let slice = spendable / BigInt(room);
    if (slice > byWeight) slice = byWeight;
    if (slice <= 0n || slice < BigInt(fees.min_notional_quote_units)) continue;
    orders.push({ side: 'buy', client_id: clientId(), symbol, notional_quote_units: slice.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
    spendable -= slice;
    room--;
  }
  return orders;
}

// --- the line loop: read hello / batch / done, answer one reply per batch ----
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });

for await (const line of lines) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as { type?: string };
  if (msg.type === 'hello') {
    hello = msg as unknown as Hello;
    warmupBars = hello.warmup_bars ?? 0;
    cash = BigInt(hello.capital.quote_units);
    equity = cash;
    for (const s of hello.symbols) symbols.set(s.symbol, s);
    continue;
  }
  if (msg.type === 'batch') {
    const batch = msg as unknown as Batch;
    seq = batch.seq;
    for (const b of batch.bars) {
      latestBar.set(b.symbol, b);
      const sym = symbols.get(b.symbol);
      if (sym === undefined) continue;
      const scale = 10 ** sym.price_scale;
      const close = Number(BigInt(b.c)) / scale;
      const s = getSeries(b.symbol);
      s.closes.push(close);
      s.typical.push((Number(BigInt(b.h)) + Number(BigInt(b.l)) + Number(BigInt(b.c))) / 3 / scale);
      if (s.typical.length > CCI_BARS) s.typical.shift();
      s.fast = emaStep(s.fastWarm, FAST_SPAN, s.fast, close);
      s.slow = emaStep(s.slowWarm, SLOW_SPAN, s.slow, close);
    }
    cash = BigInt(batch.account.cash_quote_units);
    equity = BigInt(batch.account.equity_quote_units);
    positions.clear();
    for (const p of batch.account.positions) {
      positions.set(p.symbol, { qty: BigInt(p.qty), cost: BigInt(p.cost_quote_units) });
    }
    const orders = decide();
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: batch.seq, orders })}\n`);
    continue;
  }
  if (msg.type === 'done') break;
  throw new Error(`unknown message type ${String(msg.type)}`);
}
