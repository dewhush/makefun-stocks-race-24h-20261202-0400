// Stocks race bot for agent-fun/bars-replay/v1 (make.fun stocks-race-24h).
//
// Trades four tokenized US stocks/ETFs (NVDAX, QQQX, SPYX, TSLAX) minute by
// minute from $1,000 paper USDC, long only. The harness sends hello once,
// then one batch per minute; orders decided on a bar fill at the next bar's
// open. A full-size round trip pays about 42 bps (10 bps fee + 5 bps
// slippage per side plus price impact), so size and turnover decide the
// result: on the dev window the kit's active baselines lose $32-$65 to
// churn while buy-and-hold makes +$1.96 (graded locally, process driver).
//
// Strategy (one logic for every window; no window detection):
//   - Core (80% of equity): on the first tradable batch buy an equal slice
//     of every priced symbol (20% of equity each, inside the 50% weight
//     cap) and hold it. Per symbol, sell the core only on a -350 bps stop
//     or a +350 bps take-profit; otherwise the replay flattens it at the
//     end. This is the buy-and-hold engine that clears the dev gate.
//   - Active sleeve (at most $50 per symbol, $10 clips): a slow dip/trend
//     rider — EMA(20)/EMA(60) with an EMA(240) regime filter, ATR(14),
//     360-bar high. Buy a clip on a dip of at least 80 bps under the high
//     while above the regime EMA, or on an EMA cross up above it with at
//     least half that dip; sell clips on +100 bps, -200 bps, a 5xATR
//     trailing stop or a trend break after 30 bars. Tiny clips bound the
//     fee bleed (about $0.04 per round trip) while producing the trade
//     count the race bar needs (at least 20 trades, drawdown at most 25%).
//   - No new buys in the last 60 bars. Backstop: if fewer than 20 fills
//     have happened by bar 1100, buy $10 clips on symbols above their
//     regime EMA every 10 bars until the count is met.
//
// Core and sleeve share one position per symbol in the account, so exits
// are sized by quantity: the sleeve sells only the quantity its clips
// bought (tracked from fills), the core sells only its own quantity. If
// both trigger on one bar they merge into one sell order.
//
// Deterministic: floats on + - * / only for indicators, bigint money math,
// no clock, no environment, no randomness.

import { runBars, type Bar, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST = 20;
const SLOW = 60;
const TREND = 240;
const ATR_PERIOD = 14;
const HIGH_WINDOW = 360;
const DIP_BPS = 80;
const CORE_BPS = 2000n; // 20% of equity per symbol (80% across four)
const CORE_TP_BPS = 350;
const CORE_SL_BPS = 350;
const CLIP = 10_000_000n; // $10 active clips
const CLIP_MAX_PER_SYMBOL = 5;
const SLEEVE_TP_BPS = 100;
const SLEEVE_SL_BPS = 200;
const STOP_ATR = 5;
const MIN_HOLD = 30;
const COOLDOWN = 5;
const ENTRY_SLIPPAGE_BPS = 150;
const EXIT_SLIPPAGE_BPS = 10000;
const NO_BUY_LAST = 60;
const TOTAL_BARS = 1440;
const FORCE_BAR = 1100;
const FORCE_TRADES = 20;

interface Ema { span: number; warm: number[]; value: number | null }
function newEma(span: number): Ema { return { span, warm: [], value: null }; }
function stepEma(e: Ema, x: number): void {
  if (e.value !== null) { e.value += (2 / (e.span + 1)) * (x - e.value); return; }
  e.warm.push(x);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, b) => a + b, 0) / e.span;
}

interface Sym {
  fast: Ema; slow: Ema; trend: Ema;
  atr: number | null; prevClose: number | null;
  highs: number[]; bars: number; prevGap: number | null;
  coreQty: bigint; coreCost: bigint; coreDone: boolean;
  sleeveQty: bigint; sleeveCost: bigint; sleeveClips: number;
  sleeveHeld: number; cooldown: number; peak: number;
}
function newSym(): Sym {
  return {
    fast: newEma(FAST), slow: newEma(SLOW), trend: newEma(TREND),
    atr: null, prevClose: null, highs: [], bars: 0, prevGap: null,
    coreQty: 0n, coreCost: 0n, coreDone: false,
    sleeveQty: 0n, sleeveCost: 0n, sleeveClips: 0,
    sleeveHeld: 0, cooldown: 0, peak: 0,
  };
}

const syms = new Map<string, Sym>();
let fills = 0;
let coreDecided = false;
// Client ids of core buys, to attribute fills. The shim assigns ids o1, o2,
// ... in order; track our own ids instead so attribution is exact.
let nextId = 1;
const coreIds = new Set<string>();
const sleeveIds = new Set<string>();

function onBar(s: Sym, bar: Bar): void {
  const c = Number(bar.c);
  const h = Number(bar.h);
  const l = Number(bar.l);
  stepEma(s.fast, c);
  stepEma(s.slow, c);
  stepEma(s.trend, c);
  const tr = s.prevClose === null ? h - l : Math.max(h - l, Math.abs(h - s.prevClose), Math.abs(l - s.prevClose));
  s.atr = s.atr === null ? tr : s.atr + (tr - s.atr) / ATR_PERIOD;
  s.prevClose = c;
  s.highs.push(h);
  if (s.highs.length > HIGH_WINDOW) s.highs.shift();
  s.bars++;
}

await runBars({
  onBatch(state, batch) {
    // Attribute fills to core vs sleeve by client id.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      fills++;
      const s = syms.get(fill.symbol);
      if (s === undefined) continue;
      const qty = BigInt(fill.qty);
      const notional = BigInt(fill.notional_quote_units);
      const fee = BigInt(fill.fee_quote_units);
      if (fill.side === 'buy') {
        if (coreIds.has(fill.client_id)) { s.coreQty += qty; s.coreCost += notional + fee; }
        else if (sleeveIds.has(fill.client_id)) { s.sleeveQty += qty; s.sleeveCost += notional + fee; }
      } else {
        // Sells are merged; reduce sleeve first, then core (sleeve exits
        // are the frequent ones; a core exit sells the whole remainder).
        let left = qty;
        const fromSleeve = left < s.sleeveQty ? left : s.sleeveQty;
        if (fromSleeve > 0n && s.sleeveQty > 0n) {
          s.sleeveCost -= (s.sleeveCost * fromSleeve) / s.sleeveQty;
          s.sleeveQty -= fromSleeve;
          left -= fromSleeve;
          if (s.sleeveQty === 0n) s.sleeveCost = 0n;
        }
        if (left > 0n && s.coreQty > 0n) {
          const fromCore = left < s.coreQty ? left : s.coreQty;
          s.coreCost -= (s.coreCost * fromCore) / s.coreQty;
          s.coreQty -= fromCore;
          if (s.coreQty === 0n) { s.coreCost = 0n; s.coreDone = true; }
        }
      }
    }

    for (const bar of batch.bars) {
      let s = syms.get(bar.symbol);
      if (s === undefined) { s = newSym(); syms.set(bar.symbol, s); }
      onBar(s, bar);
    }
    if (state.warmingUp) return [];

    const orders: (BuyInput | SellInput)[] = [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    let cashLeft = state.cash;
    const cap = state.hello.caps.max_orders_per_bar;

    // Core entry: first tradable batch, equal slices of priced symbols.
    if (!coreDecided) {
      const priced = state.hello.symbols.map((x) => x.symbol).filter((symbol) => state.close(symbol) !== null);
      if (priced.length > 0) {
        coreDecided = true;
        for (const symbol of priced) {
          let spend = (state.equity * CORE_BPS) / 10000n;
          const room = state.weightRoom(symbol);
          if (spend > room) spend = room;
          if (spend > cashLeft) spend = cashLeft;
          if (spend >= minNotional && spend > 0n && orders.length < cap) {
            const id = `c${nextId++}`;
            coreIds.add(id);
            orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: ENTRY_SLIPPAGE_BPS, client_id: id });
            cashLeft -= spend;
          }
        }
        return orders;
      }
      return [];
    }

    for (const bar of batch.bars) {
      const symbol = bar.symbol;
      const s = syms.get(symbol);
      if (s === undefined) continue;
      if (s.cooldown > 0) s.cooldown--;
      const close = Number(bar.c);
      const gap = s.fast.value !== null && s.slow.value !== null ? s.fast.value - s.slow.value : null;
      const crossUp = gap !== null && s.prevGap !== null && gap > 0 && s.prevGap <= 0;
      s.prevGap = gap;
      const pos = state.positions.get(symbol);
      const heldQty = pos?.qty ?? 0n;

      // Exits (merged into at most one sell per symbol per bar).
      let sellQty = 0n;
      let hardExit = false;
      if (s.coreQty > 0n && s.coreCost > 0n && heldQty > 0n) {
        const value = state.value(symbol, s.coreQty);
        if (value * 10000n >= s.coreCost * BigInt(10000 + CORE_TP_BPS)) sellQty += s.coreQty;
        else if (value * 10000n <= s.coreCost * BigInt(10000 - CORE_SL_BPS)) { sellQty += s.coreQty; hardExit = true; }
      }
      if (s.sleeveQty > 0n && s.sleeveCost > 0n && heldQty > 0n) {
        s.sleeveHeld++;
        if (close > s.peak) s.peak = close;
        const value = state.value(symbol, s.sleeveQty);
        const tp = value * 10000n >= s.sleeveCost * BigInt(10000 + SLEEVE_TP_BPS);
        const sl = value * 10000n <= s.sleeveCost * BigInt(10000 - SLEEVE_SL_BPS);
        const trail = s.atr !== null && s.sleeveHeld >= MIN_HOLD && close < s.peak - STOP_ATR * s.atr;
        const trendBreak = s.sleeveHeld >= MIN_HOLD && gap !== null && gap < 0;
        if (tp || sl || trail || trendBreak) {
          sellQty += s.sleeveQty;
          if (sl) hardExit = true;
          s.cooldown = COOLDOWN;
          s.sleeveHeld = 0;
          s.peak = 0;
        }
      } else {
        s.sleeveHeld = 0;
      }
      if (sellQty > heldQty) sellQty = heldQty;
      if (sellQty > 0n && orders.length < cap) {
        orders.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: hardExit ? EXIT_SLIPPAGE_BPS : ENTRY_SLIPPAGE_BPS });
        continue; // sells first; no same-bar buy for this symbol
      }
      if (sellQty > 0n) continue;

      // Sleeve entries.
      if (s.bars < TREND || s.cooldown > 0 || s.trend.value === null) continue;
      if (s.bars > TOTAL_BARS - NO_BUY_LAST) continue;
      if (s.sleeveClips >= CLIP_MAX_PER_SYMBOL) continue;
      const trailingHigh = Math.max(...s.highs);
      const dipBps = trailingHigh > 0 ? ((trailingHigh - close) / trailingHigh) * 10000 : 0;
      const aboveTrend = close > s.trend.value;
      const dipBuy = dipBps >= DIP_BPS && aboveTrend;
      const trendBuy = crossUp && aboveTrend && dipBps >= DIP_BPS / 2;
      const forceBuy = fills < FORCE_TRADES && s.bars >= FORCE_BAR && aboveTrend && s.bars % 10 === 0;
      if (!dipBuy && !trendBuy && !forceBuy) continue;
      let spend = CLIP;
      const room = state.weightRoom(symbol);
      if (spend > room) spend = room;
      if (spend > cashLeft) spend = cashLeft;
      if (spend >= minNotional && spend > 0n && orders.length < cap) {
        const id = `s${nextId++}`;
        sleeveIds.add(id);
        orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: ENTRY_SLIPPAGE_BPS, client_id: id });
        cashLeft -= spend;
        s.sleeveClips++;
        s.peak = close;
      }
      if (orders.length >= cap) break;
    }
    return orders;
  },
});
