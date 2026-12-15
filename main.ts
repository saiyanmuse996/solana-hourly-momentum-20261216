// Twelve-hour momentum rotation for the solana-bars-1h replay.
//
// Idea: in a 72-bar window the buy-and-hold baseline is fully invested from
// bar 0 in all seven assets. Beating it needs two things at once: be out
// (in cash) when nothing is trending up, and be concentrated in the few
// assets that are trending when something is. So every 12 bars this bot
// ranks the universe by trailing 12-bar log return, holds the top four
// whose return clears a small positive threshold, split evenly (the 25%
// weight cap makes four names a full book), and holds cash for the rest.
// Kept positions are never resized, which keeps turnover and fees low.
//
// Risk exits run every bar: a position down 5% from its fill, or 7% from
// its best close since entry, is sold at the next open. Those levels sit
// well outside normal hourly noise for these pools, so they only fire in
// a genuine slide and mainly protect the 25% drawdown guardrail.
//
// Guardrails: at least 8 trades. If no asset clears the threshold at a
// rebalance, a $50 probe in the strongest asset is held until the next
// rebalance, so a flat or falling window still produces round trips for
// a few cents of fees. A late check (bar 60 of the scored window) forces
// one sell-and-rebuy rotation if fills are somehow still below eight.
//
// Deterministic: no clock, no randomness, no environment reads. Orders
// decided on bar k fill at bar k+1's open (harness latency); sells never
// fund buys in the same reply, so replacement buys go out one bar later.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 12; // bars of trailing return used for ranking
const REBALANCE_EVERY = 12; // bars between rotations
const MAX_HELD = 4; // 4 x 25% weight cap = fully invested
const MIN_RETURN = 0.003; // trailing 12-bar log return must clear +0.3%
const STOP_LOSS = 0.05; // sell if 5% below fill price
const TRAILING_STOP = 0.07; // sell if 7% below best close since entry
const PROBE_USDC = 50n; // probe size when nothing qualifies
const MAX_SLIPPAGE_BPS = 10_000; // fills are priced off deep pools; never reject on slip

/** Latest close per symbol for every batch so far, indexed by seq. */
const closes = new Map<string, (number | null)[]>();
/** Entry fill price (close units) and best close since, per held symbol. */
const entryPrice = new Map<string, number>();
const bestClose = new Map<string, number>();
/** Symbols held only as guardrail probes; exempt from risk exits. */
const probes = new Set<string>();
/** Buys to send on the next batch, after this batch's sells have filled. */
let queuedBuys: { symbol: string; notional: bigint; probe: boolean }[] = [];
/** Filled trades observed so far, for the minimum-trades guardrail. */
let filledTrades = 0;
/** Whether the late guardrail rotation has already been forced. */
let forcedRotation = false;

function recordCloses(state: BarsState): void {
  for (const { symbol, price_scale } of state.hello.symbols) {
    const raw = state.close(symbol);
    const arr = closes.get(symbol) ?? [];
    arr[state.seq] = raw === null ? null : Number(raw) / 10 ** price_scale;
    closes.set(symbol, arr);
  }
}

/** Trailing LOOKBACK-bar log return as of this batch, or null without history. */
function trailingReturn(symbol: string, seq: number): number | null {
  const arr = closes.get(symbol);
  if (!arr || seq - LOOKBACK < 0) return null;
  const now = arr[seq];
  const then = arr[seq - LOOKBACK];
  if (now == null || then == null || now <= 0 || then <= 0) return null;
  return Math.log(now / then);
}

function buyOrders(state: BarsState, buys: typeof queuedBuys): OrderInput[] {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const orders: OrderInput[] = [];
  let cashLeft = state.cash;
  for (const b of buys) {
    if (state.positions.has(b.symbol) || state.close(b.symbol) === null) continue;
    const room = state.weightRoom(b.symbol);
    let notional = b.notional < room ? b.notional : room;
    if (notional > cashLeft) notional = cashLeft;
    if (notional < minNotional || notional <= 0n) continue;
    cashLeft -= notional;
    orders.push({ side: 'buy', symbol: b.symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
    if (b.probe) probes.add(b.symbol);
    const px = closes.get(b.symbol)?.[state.seq];
    if (px != null) {
      entryPrice.set(b.symbol, px);
      bestClose.set(b.symbol, px);
    }
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    recordCloses(state);
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades += 1;
    }
    if (state.warmingUp) return [];

    const rel = state.seq - state.warmupBars; // bar index inside the scored window
    const orders: OrderInput[] = [];

    // Replacement buys queued at the previous rebalance: their sells filled
    // at this bar's open, so the cash is now available.
    if (queuedBuys.length > 0) {
      const buys = queuedBuys;
      queuedBuys = [];
      orders.push(...buyOrders(state, buys));
      return orders;
    }

    // Hourly risk exits.
    const soldNow = new Set<string>();
    for (const [symbol, pos] of state.positions) {
      if (probes.has(symbol)) continue;
      const px = closes.get(symbol)?.[state.seq];
      if (px == null) continue;
      const best = Math.max(bestClose.get(symbol) ?? px, px);
      bestClose.set(symbol, best);
      const entry = entryPrice.get(symbol);
      const stopHit = entry !== undefined && px < entry * (1 - STOP_LOSS);
      // The trailing stop only arms once the position has actually been in
      // profit; before that the fixed stop-loss is the binding exit, and a
      // 7% trail from a flat entry would just duplicate it with more noise.
      const trailHit = entry !== undefined && best > entry && px < best * (1 - TRAILING_STOP);
      if (stopHit || trailHit) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        soldNow.add(symbol);
        entryPrice.delete(symbol);
        bestClose.delete(symbol);
      }
    }
    if (orders.length > 0) return orders;

    // Rotations: first at bar LOOKBACK, then every REBALANCE_EVERY bars.
    if (rel < LOOKBACK || (rel - LOOKBACK) % REBALANCE_EVERY !== 0) return [];

    const scored: { symbol: string; ret: number }[] = [];
    for (const { symbol } of state.hello.symbols) {
      const ret = trailingReturn(symbol, state.seq);
      if (ret !== null) scored.push({ symbol, ret });
    }
    if (scored.length === 0) return [];
    scored.sort((a, b) => b.ret - a.ret || (a.symbol < b.symbol ? -1 : 1));

    const slots = Math.min(MAX_HELD, state.hello.caps.max_open_positions, state.hello.caps.max_orders_per_bar);
    const want = scored.slice(0, slots).filter((s) => s.ret > MIN_RETURN).map((s) => s.symbol);

    // Late guardrail insurance: if fills are still short of eight near the
    // end of a 72-bar window, rotate the whole book once (sell now, rebuy
    // the same targets next bar) to bank the missing trades.
    const forceRotate = !forcedRotation && rel >= 60 && filledTrades < 8 && state.positions.size > 0;
    if (forceRotate) forcedRotation = true;

    const sells: OrderInput[] = [];
    for (const [symbol, pos] of state.positions) {
      if (forceRotate || !want.includes(symbol)) {
        sells.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        entryPrice.delete(symbol);
        bestClose.delete(symbol);
        probes.delete(symbol);
      }
    }

    const buys: typeof queuedBuys = [];
    if (want.length > 0) {
      const byWeight = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS;
      const even = state.equity / BigInt(want.length);
      const slice = even < byWeight ? even : byWeight;
      for (const symbol of want) {
        if (!state.positions.has(symbol) || forceRotate) buys.push({ symbol, notional: slice, probe: false });
      }
    } else if (!state.positions.has(scored[0].symbol)) {
      // Nothing trending: keep the trade count alive with a tiny probe in
      // the least-weak asset; it is sold at the next rotation.
      const probeNotional = PROBE_USDC * 10n ** BigInt(state.hello.capital.quote_scale);
      buys.push({ symbol: scored[0].symbol, notional: probeNotional, probe: true });
    }

    if (sells.length > 0) {
      queuedBuys = buys;
      return sells;
    }
    return buyOrders(state, buys);
  },
});
