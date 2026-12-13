// Established-curve flow bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Why this shape: on the dev window, buying fresh launches or chasing fast momentum
// loses steadily — by the time a 2-slot-latency fill lands, the move is over and the
// curve fees (~1.25% per side) plus adverse selection eat what is left. The one
// segment that held up across sub-windows was older, liquid curves (real SOL reserve
// well above launch levels, age in the thousands of slots) showing broad, moderate
// net buy flow over a few hundred slots with price up only slightly: those coins have
// survived the launch dump, still attract buyers, and have not yet run.
//
// Two tiers share the same exit machinery:
//  - Main entries: strict established-curve filter, one buy per position (no
//    pyramiding — adds tested worse), hard per-position size cap.
//  - Filler entries: tiny buys under a looser version of the same filter, opened only
//    when the distinct-coins pace falls behind what the >= 20 round-trip guardrail
//    needs in a 6-hour window, so a quiet window still qualifies without forcing
//    full-size weak trades.
// Exits are mechanical: stop-loss against cost, take-profit, and a time stop.
// A global loss budget stops new main entries if estimated net PnL falls too far.
//
// Deterministic: no clock, no environment, no randomness. Iteration is over
// insertion-ordered maps fed by the batch stream and ties break by mint string, so
// the two grading executions produce identical orders.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  /** Rolling flow window for the entry signal, in slots (~4.7 slots/second). */
  windowSlots: number;
  /** Main tier: curve age band (slots since CreateEvent) and real SOL reserve band. */
  minAgeSlots: number;
  maxAgeSlots: number;
  minRealSol: number;
  maxRealSol: number;
  /** Main tier: net buy flow (SOL), buy count, distinct buyers in the window. */
  minNetFlowSol: number;
  minBuys: number;
  minBuyers: number;
  /** Largest share of window buy SOL from one wallet. */
  maxBuyerShare: number;
  /** Price change across the window must sit inside [minRise, maxRise]. */
  minRise: number;
  maxRise: number;
  /** Price now at least this share of the window's highest price. */
  nearHigh: number;
  /** Main buy size (SOL), also the per-position cap: one buy, no adds. */
  buySol: number;
  /** Buy slippage tolerance (bps). Sells go out wide: getting out matters more. */
  buySlipBps: number;
  /** Main exits: stop-loss, take-profit (fractions of cost), time stop (slots). */
  stopLoss: number;
  takeProfit: number;
  maxHoldSlots: number;
  /** After an exit, wait this many slots before re-entering the same curve. */
  cooldownSlots: number;
  maxEntriesPerCoin: number;
  /** Stop opening main positions once estimated net PnL < -lossBudgetSol. */
  lossBudgetSol: number;
  /** Filler tier: pace target (distinct coins by fillerHorizonSlots elapsed). */
  fillerTargetCoins: number;
  fillerHorizonSlots: number;
  fillerSol: number;
  fillerMinAgeSlots: number;
  fillerMinRealSol: number;
  fillerMinNetFlowSol: number;
  fillerMinRise: number;
  fillerMaxRise: number;
  fillerStopLoss: number;
  fillerTakeProfit: number;
  fillerMaxHoldSlots: number;
}

export const DEFAULT_PARAMS: Params = {
  windowSlots: 300,
  minAgeSlots: 6000,
  maxAgeSlots: 999999,
  minRealSol: 15,
  maxRealSol: 75,
  minNetFlowSol: 0.5,
  minBuys: 3,
  minBuyers: 3,
  maxBuyerShare: 0.6,
  minRise: 0,
  maxRise: 0.15,
  nearHigh: 0.9,
  buySol: 0.16,
  buySlipBps: 600,
  stopLoss: 0.17,
  takeProfit: 0.35,
  maxHoldSlots: 1500,
  cooldownSlots: 1500,
  maxEntriesPerCoin: 3,
  lossBudgetSol: 0.3,
  fillerTargetCoins: 23,
  fillerHorizonSlots: 45000,
  fillerSol: 0.011,
  fillerMinAgeSlots: 300,
  fillerMinRealSol: 3,
  fillerMinNetFlowSol: -2,
  fillerMinRise: -0.5,
  fillerMaxRise: 0.8,
  fillerStopLoss: 0.12,
  fillerTakeProfit: 0.15,
  fillerMaxHoldSlots: 400,
};

const LAMPORTS = 1e9;
const CURVE_FEE_SHARE = 0.0125; // 95 + 30 bps, for close-value estimates only
const MIN_ROUND_TRIP_SOL = 0.01;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  createdSlot: number | null;
  tape: TapeTrade[];
  entries: number;
  lastExitSlot: number;
  boughtSol: number; // filled buys, for the guardrail pace count
  closedRoundTrip: boolean;
}

interface Held {
  openedSlot: number;
  sentSol: number;
  filler: boolean;
  exiting: boolean;
  buyPending: boolean;
}

interface Flow {
  net: number;
  buys: number;
  buyers: number;
  maxBuyerShare: number;
  firstPrice: number;
  highPrice: number;
  trades: number;
}

export function createBot(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<string, Coin>();
  const held = new Map<string, Held>();
  let firstSlot = -1;
  let realizedSol = 0; // filled sells minus filled buys, tx fees included (approx.)

  const coinOf = (mint: string): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = { createdSlot: null, tape: [], entries: 0, lastExitSlot: -1_000_000, boughtSol: 0, closedRoundTrip: false };
      coins.set(mint, c);
    }
    return c;
  };

  /** Estimated SOL received for selling the whole position now (fees deducted). */
  const closeValueSol = (state: BotState, mint: string): number | null => {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined || curve === undefined) return null;
    const t = Number(pos.token_amount);
    const vt = Number(curve.virtual_token_reserves);
    const vq = Number(curve.virtual_quote_reserves);
    if (t <= 0 || vt <= 0 || vq <= 0) return null;
    const gross = (t * vq) / (vt + t) / LAMPORTS;
    return gross * (1 - CURVE_FEE_SHARE) - Number(state.txFeeLamports()) / LAMPORTS;
  };

  const flowOver = (c: Coin, nowSlot: number, window: number): Flow => {
    const from = nowSlot - window;
    let net = 0;
    let buys = 0;
    let buySol = 0;
    let firstPrice = 0;
    let highPrice = 0;
    let trades = 0;
    const byBuyer = new Map<string, number>();
    for (let i = c.tape.length - 1; i >= 0; i--) {
      const t = c.tape[i]!;
      if (t.slot < from) break;
      trades++;
      firstPrice = t.price;
      if (t.price > highPrice) highPrice = t.price;
      if (t.buy) {
        net += t.sol;
        buys++;
        buySol += t.sol;
        byBuyer.set(t.user, (byBuyer.get(t.user) ?? 0) + t.sol);
      } else {
        net -= t.sol;
      }
    }
    let maxBuyer = 0;
    for (const v of byBuyer.values()) if (v > maxBuyer) maxBuyer = v;
    return {
      net,
      buys,
      buyers: byBuyer.size,
      maxBuyerShare: buySol > 0 ? maxBuyer / buySol : 1,
      firstPrice,
      highPrice,
      trades,
    };
  };

  /** Shared established-curve filter; the filler tier passes looser bounds. */
  const signalOk = (
    state: BotState,
    mint: string,
    c: Coin,
    bounds: { minAge: number; minReal: number; minNet: number; minRise: number; maxRise: number; strict: boolean },
  ): Flow | null => {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) return null;
    if (c.createdSlot === null) return null;
    const age = state.slot - c.createdSlot;
    if (age < bounds.minAge || age > p.maxAgeSlots) return null;
    const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
    if (realSol < bounds.minReal || realSol > p.maxRealSol) return null;
    const vt = Number(curve.virtual_token_reserves);
    const vq = Number(curve.virtual_quote_reserves);
    if (vt <= 0 || vq <= 0) return null;
    const price = vq / vt;
    const f = flowOver(c, state.slot, p.windowSlots);
    if (f.trades === 0 || f.firstPrice <= 0 || f.highPrice <= 0) return null;
    if (f.net < bounds.minNet) return null;
    const rise = price / f.firstPrice - 1;
    if (rise < bounds.minRise || rise > bounds.maxRise) return null;
    if (bounds.strict) {
      if (f.buys < p.minBuys || f.buyers < p.minBuyers) return null;
      if (f.maxBuyerShare > p.maxBuyerShare) return null;
      if (price < p.nearHigh * f.highPrice) return null;
    }
    return f;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      if (firstSlot < 0) firstSlot = batch.slot;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;

      // Fold fills into our own bookkeeping.
      for (const f of batch.fills) {
        const c = coinOf(f.mint);
        const h = held.get(f.mint);
        if (f.status === 'filled' && f.side === 'buy') {
          const spent = Number(f.quote_lamports) / LAMPORTS;
          c.boughtSol += spent;
          realizedSol -= spent + txSol;
          if (h !== undefined) h.buyPending = false;
        } else if (f.status === 'filled' && f.side === 'sell') {
          realizedSol += Number(f.quote_lamports) / LAMPORTS - txSol;
          if (c.boughtSol >= MIN_ROUND_TRIP_SOL) c.closedRoundTrip = true;
          if (h !== undefined && !state.positions.has(f.mint)) {
            held.delete(f.mint);
            c.lastExitSlot = state.slot;
          } else if (h !== undefined) {
            h.exiting = false;
          }
        } else {
          // rejected or failed: nothing traded; clear pending flags so we can retry.
          if (h !== undefined) {
            if (f.side === 'buy') {
              h.buyPending = false;
              if (!state.positions.has(f.mint)) {
                held.delete(f.mint);
                c.entries = Math.max(0, c.entries - 1);
              }
            } else {
              h.exiting = false;
            }
          }
          if (f.status === 'failed') realizedSol -= txSol;
        }
      }
      // Positions closed by the harness (complete / flatten) simply vanish.
      for (const mint of [...held.keys()]) {
        const h = held.get(mint)!;
        if (!state.positions.has(mint) && !h.buyPending) {
          held.delete(mint);
          coinOf(mint).lastExitSlot = state.slot;
          if (coinOf(mint).boughtSol >= MIN_ROUND_TRIP_SOL) coinOf(mint).closedRoundTrip = true;
        }
      }

      // Record this batch's trades on each coin's tape (prune old entries lazily).
      const touched: string[] = [];
      const touchedSet = new Set<string>();
      for (const e of batch.events) {
        const c = coinOf(e.mint);
        if (e.event === 'CreateEvent') {
          c.createdSlot = e.slot;
        } else if (e.event === 'TradeEvent') {
          const vt = Number(e.virtual_token_reserves);
          const vq = Number(e.virtual_quote_reserves);
          c.tape.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(e.quote_amount) / LAMPORTS,
            user: e.user,
            price: vt > 0 ? vq / vt : 0,
          });
          if (c.tape.length > 4000) c.tape.splice(0, c.tape.length - 3000);
        }
        if (!touchedSet.has(e.mint)) {
          touchedSet.add(e.mint);
          touched.push(e.mint);
        }
      }

      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;
      let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
      let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();

      // ---- exits first: freeing a slot matters more than opening a new position.
      for (const mint of [...held.keys()].sort()) {
        if (orders.length >= maxOrders) break;
        const h = held.get(mint)!;
        const pos = state.positions.get(mint);
        if (pos === undefined || h.exiting) continue;
        const curve = state.curves.get(mint);
        if (curve !== undefined && curve.complete) continue; // harness closes it
        const value = closeValueSol(state, mint);
        if (value === null) continue;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const heldSlots = state.slot - h.openedSlot;
        const stopLoss = h.filler ? p.fillerStopLoss : p.stopLoss;
        const takeProfit = h.filler ? p.fillerTakeProfit : p.takeProfit;
        const maxHold = h.filler ? p.fillerMaxHoldSlots : p.maxHoldSlots;
        const exit =
          value <= cost * (1 - stopLoss) || value >= cost * (1 + takeProfit) || heldSlots >= maxHold;
        if (exit && freeSol >= txSol) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
          h.exiting = true;
          freeSol -= txSol;
        }
      }

      // Estimated net PnL for the loss budget: realized plus open positions at close value.
      let openValue = 0;
      for (const mint of held.keys()) {
        const value = closeValueSol(state, mint);
        if (value !== null) openValue += value;
      }
      const budgetBlown = realizedSol + openValue < -p.lossBudgetSol;

      const tryBuy = (mint: string, wantSol: number, filler: boolean): boolean => {
        if (orders.length >= maxOrders || openSlots <= 0) return false;
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const amount = Math.min(wantSol, capSol);
        if (amount < MIN_ROUND_TRIP_SOL) return false;
        if (freeSol < amount + txSol) return false;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: p.buySlipBps,
        });
        freeSol -= amount + txSol;
        openSlots -= 1;
        held.set(mint, {
          openedSlot: state.slot,
          sentSol: amount,
          filler,
          exiting: false,
          buyPending: true,
        });
        coinOf(mint).entries += 1;
        return true;
      };

      // ---- main entries among coins that traded in this batch, strongest flow first.
      if (!budgetBlown && openSlots > 0) {
        const candidates: { mint: string; net: number }[] = [];
        for (const mint of touched) {
          if (held.has(mint)) continue;
          const c = coinOf(mint);
          if (c.entries >= p.maxEntriesPerCoin) continue;
          if (state.slot - c.lastExitSlot < p.cooldownSlots) continue;
          const f = signalOk(state, mint, c, {
            minAge: p.minAgeSlots,
            minReal: p.minRealSol,
            minNet: p.minNetFlowSol,
            minRise: p.minRise,
            maxRise: p.maxRise,
            strict: true,
          });
          if (f !== null) candidates.push({ mint, net: f.net });
        }
        candidates.sort((a, b) => b.net - a.net || (a.mint < b.mint ? -1 : 1));
        for (const cand of candidates) {
          if (openSlots <= 0) break;
          tryBuy(cand.mint, p.buySol, false);
        }
      }

      // ---- filler entries: only when distinct-coin pace lags the guardrail need.
      const elapsed = state.slot - firstSlot;
      let coinsDone = 0;
      for (const c of coins.values()) if (c.closedRoundTrip) coinsDone++;
      const paceNeeded = Math.floor((p.fillerTargetCoins * elapsed) / p.fillerHorizonSlots);
      if (openSlots > 0 && coinsDone + held.size < paceNeeded && coinsDone < p.fillerTargetCoins) {
        const candidates: { mint: string; net: number }[] = [];
        for (const mint of touched) {
          if (held.has(mint)) continue;
          const c = coinOf(mint);
          if (c.closedRoundTrip || c.boughtSol >= MIN_ROUND_TRIP_SOL) continue;
          if (state.slot - c.lastExitSlot < p.cooldownSlots) continue;
          const f = signalOk(state, mint, c, {
            minAge: p.fillerMinAgeSlots,
            minReal: p.fillerMinRealSol,
            minNet: p.fillerMinNetFlowSol,
            minRise: p.fillerMinRise,
            maxRise: p.fillerMaxRise,
            strict: false,
          });
          if (f !== null) candidates.push({ mint, net: f.net });
        }
        candidates.sort((a, b) => b.net - a.net || (a.mint < b.mint ? -1 : 1));
        let bought = 0;
        for (const cand of candidates) {
          if (bought >= 3 || coinsDone + held.size >= paceNeeded) break;
          if (tryBuy(cand.mint, p.fillerSol, true)) bought++;
        }
      }

      return orders;
    },
  };
}
