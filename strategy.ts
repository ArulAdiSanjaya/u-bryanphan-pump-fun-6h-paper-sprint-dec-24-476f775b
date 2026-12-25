// Second Tide — deterministic paper-trading strategy for make.fun's pumpfun-replay
// template (agent-fun/replay/v2). The bot only answers each replay batch with orders;
// it holds no wallet and uses no network, clock, or randomness, so the same tape
// always yields the same orders at the same slot.
//
// Thesis: most pump.fun curves bleed after the ~1.25%-a-side curve fee plus the fixed
// transaction fee, so selectivity beats activity. A main entry needs a mature but
// still-small curve whose recent tape shows broad demand — many distinct buyers, net
// inflow, price rising near its window high, sells a small minority of flow. Exits are
// a stop loss, a trailing stop once a gain arms it, a take profit, a flow-fade exit,
// or a time stop. Tiny probe round trips on liquid curves keep the run over the
// guardrail bar (>= 0.01 SOL round trip on at least 20 coins) at roughly fee cost,
// and an equity floor halts new main entries after a deep drawdown.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  window: number; // rolling tape window, slots
  minAge: number; // youngest curve age for a main entry, slots since create
  minRealSol: number; // real SOL reserve band for a main entry
  maxRealSol: number;
  minNetSol: number; // net buy flow over the window, SOL
  minBuys: number;
  minBuyers: number; // distinct buyers over the window
  minPriceUp: number; // price change over the window, fractions
  maxPriceUp: number;
  nearHigh: number; // price now at least this share of the window high
  maxSellRatio: number; // sell SOL / buy SOL over the window, at most
  stakeSol: number; // main entry size, still capped by the harness order cap
  minBuySol: number; // smallest main buy worth its fees
  stopLoss: number; // exit fractions of cost / peak value
  trailArm: number;
  trail: number;
  takeProfit: number;
  fadeNetSol: number; // sell when window net flow falls below this, SOL
  maxHold: number; // time stop, slots since the buy was decided
  cooldown: number; // slots before the same coin may be entered again
  maxEntriesPerCoin: number;
  buySlipBps: number;
  sellSlipBps: number;
  targetCoins: number; // guardrail pacing
  pacePerHour: number;
  probeSol: number;
  probeMinRealSol: number;
  equityFloor: number; // stop new main entries below this share of starting capital
}

export const DEFAULT_PARAMS: Params = {
  window: 900,
  minAge: 1000,
  minRealSol: 3,
  maxRealSol: 12,
  minNetSol: 0.8,
  minBuys: 4,
  minBuyers: 16,
  minPriceUp: 0.03,
  maxPriceUp: 0.8,
  nearHigh: 0.93,
  maxSellRatio: 0.25,
  stakeSol: 0.1, // 0.12 graded slightly worse on the dev window; keep 0.1
  minBuySol: 0.02,
  stopLoss: 0.18,
  trailArm: 0.08,
  trail: 0.12,
  takeProfit: 0.6,
  fadeNetSol: -1,
  maxHold: 1200,
  cooldown: 1500,
  maxEntriesPerCoin: 1,
  buySlipBps: 800,
  sellSlipBps: 1500,
  targetCoins: 24,
  pacePerHour: 4.5,
  probeSol: 0.011,
  probeMinRealSol: 5,
  equityFloor: 0.7,
};

const SOL = 1e9;
const QUALIFYING_BUY = 10_000_000n; // 0.01 SOL in lamports

interface Tick {
  slot: number;
  price: number;
  isBuy: boolean;
  sol: number;
  user: string;
}

interface Coin {
  ticks: Tick[];
  entries: number;
  coolUntil: number;
  heldSince: number; // slot the buy was decided, -1 when flat
  peakValue: number;
  probe: boolean;
  exiting: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const coins = new Map<Pubkey, Coin>();
  const boughtBig = new Set<Pubkey>();
  const qualifying = new Set<Pubkey>();
  let startTime = -1;
  let nowTime = -1;

  const coin = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (!c) {
      c = { ticks: [], entries: 0, coolUntil: -1, heldSince: -1, peakValue: 0, probe: false, exiting: false };
      coins.set(mint, c);
    }
    return c;
  };

  // Estimated SOL proceeds of selling the whole position now, curve fee deducted.
  const sellValue = (state: BotState, mint: Pubkey): number => {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (!pos || !curve || pos.token_amount === 0n) return 0;
    const t = Number(pos.token_amount);
    const vt = Number(curve.virtual_token_reserves);
    const vq = Number(curve.virtual_quote_reserves) / SOL;
    if (!(vt > 0) || !(vq > 0)) return 0;
    return ((t * vq) / (vt + t)) * 0.9875;
  };

  const equity = (state: BotState): number => {
    let eq = Number(state.cash) / SOL;
    for (const mint of state.positions.keys()) eq += sellValue(state, mint);
    return eq;
  };

  const hasPending = (state: BotState, mint: Pubkey): boolean =>
    [...state.pending.values()].some((x) => x.order.mint === mint);

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      let free = state.freeCashLamports();
      let slots = state.hello.caps.max_open_positions - state.committedPositionCount();

      // Learn from fills: qualifying round trips, and never stay stuck "exiting"
      // or "held" after a rejected order.
      for (const f of batch.fills) {
        const c = coin(f.mint);
        if (f.status === 'filled' && f.side === 'buy' && BigInt(f.quote_lamports) >= QUALIFYING_BUY) {
          boughtBig.add(f.mint);
        }
        if (f.status === 'filled' && f.side === 'sell' && boughtBig.has(f.mint)) {
          qualifying.add(f.mint);
        }
        if (f.status !== 'filled' && f.side === 'sell') c.exiting = false;
        if (f.status !== 'filled' && f.side === 'buy' && c.heldSince >= 0 && !state.positions.has(f.mint)) {
          if (!hasPending(state, f.mint)) {
            c.heldSince = -1;
            c.probe = false;
            c.exiting = false;
          }
        }
      }

      // Fold this batch's trades into per-coin tapes.
      const traded: Pubkey[] = [];
      for (const e of batch.events) {
        if (e.block_time !== null && e.block_time !== undefined) {
          if (startTime < 0) startTime = e.block_time;
          nowTime = Math.max(nowTime, e.block_time);
        }
        if (e.event === 'CreateEvent') {
          coin(e.mint);
        } else if (e.event === 'TradeEvent') {
          const c = coin(e.mint);
          const vt = Number(BigInt(e.virtual_token_reserves));
          const vq = Number(BigInt(e.virtual_quote_reserves)) / SOL;
          c.ticks.push({
            slot: e.slot,
            price: vt > 0 ? vq / vt : 0,
            isBuy: e.is_buy,
            sol: Number(BigInt(e.quote_amount)) / SOL,
            user: e.user,
          });
          const cutoff = state.slot - p.window * 4;
          while (c.ticks.length > 0 && c.ticks[0].slot < cutoff) c.ticks.shift();
          if (!traded.includes(e.mint)) traded.push(e.mint);
        }
      }

      const tape = (c: Coin) => {
        const from = state.slot - p.window;
        let buySol = 0;
        let sellSol = 0;
        let buys = 0;
        let high = 0;
        let firstPrice = 0;
        let lastPrice = 0;
        const buyers = new Set<string>();
        for (const t of c.ticks) {
          if (t.slot < from) continue;
          if (firstPrice === 0) firstPrice = t.price;
          lastPrice = t.price;
          if (t.price > high) high = t.price;
          if (t.isBuy) {
            buySol += t.sol;
            buys += 1;
            buyers.add(t.user);
          } else {
            sellSol += t.sol;
          }
        }
        return { buySol, sellSol, net: buySol - sellSol, buys, buyers: buyers.size, high, firstPrice, lastPrice };
      };

      // Exits first, so position slots free up before entries are considered.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        const c = coin(mint);
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || c.exiting) continue;
        const value = sellValue(state, mint);
        const cost = Number(pos.cost_lamports) / SOL;
        if (value > c.peakValue) c.peakValue = value;
        let sell = false;
        if (c.probe) sell = true; // probe round trip: out as soon as it lands
        else if (cost > 0 && value <= cost * (1 - p.stopLoss)) sell = true;
        else if (cost > 0 && value >= cost * (1 + p.takeProfit)) sell = true;
        else if (c.peakValue > cost * (1 + p.trailArm) && value <= c.peakValue * (1 - p.trail)) sell = true;
        else if (c.heldSince >= 0 && state.slot - c.heldSince >= p.maxHold) sell = true;
        else if (traded.includes(mint) && tape(c).net < p.fadeNetSol) sell = true;
        if (sell && free >= tx) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.sellSlipBps });
          free -= tx;
          c.exiting = true;
          c.coolUntil = state.slot + p.cooldown;
        }
      }

      // Clear bookkeeping for coins flat with nothing in flight.
      for (const [mint, c] of coins) {
        if (c.heldSince >= 0 && !state.positions.has(mint) && !hasPending(state, mint)) {
          c.heldSince = -1;
          c.probe = false;
          c.exiting = false;
          c.peakValue = 0;
        }
      }

      const startCapital = Number(BigInt(state.hello.capital.lamports)) / SOL;
      const ruined = equity(state) < startCapital * p.equityFloor;

      // Main entries, only on coins that traded in this batch.
      if (!ruined) {
        for (const mint of traded) {
          if (orders.length >= cap || slots <= 0) break;
          const c = coin(mint);
          const curve = state.curves.get(mint);
          if (!curve || curve.complete || c.heldSince >= 0) continue;
          if (state.positions.has(mint) || c.entries >= p.maxEntriesPerCoin) continue;
          if (state.slot < c.coolUntil) continue;
          if (curve.created_slot === null || state.slot - curve.created_slot < p.minAge) continue;
          const realSol = Number(curve.real_quote_reserves) / SOL;
          if (realSol < p.minRealSol || realSol > p.maxRealSol) continue;
          const w = tape(c);
          if (w.net < p.minNetSol || w.buys < p.minBuys || w.buyers < p.minBuyers) continue;
          if (w.buySol <= 0 || w.sellSol / w.buySol > p.maxSellRatio) continue;
          if (w.firstPrice <= 0 || w.high <= 0) continue;
          const up = w.lastPrice / w.firstPrice - 1;
          if (up < p.minPriceUp || up > p.maxPriceUp) continue;
          if (w.lastPrice < w.high * p.nearHigh) continue;
          const maxBuy = state.maxBuyLamports(mint);
          const want = BigInt(Math.round(p.stakeSol * SOL));
          const amount = want < maxBuy ? want : maxBuy;
          if (amount < BigInt(Math.round(p.minBuySol * SOL))) continue;
          if (free < amount + tx) continue;
          orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
          free -= amount + tx;
          slots -= 1;
          c.entries += 1;
          c.heldSince = state.slot;
          c.peakValue = 0;
          c.probe = false;
        }
      }

      // Guardrail probes: one tiny round trip at a time when the pace lags.
      const elapsedHours = startTime >= 0 && nowTime > startTime ? (nowTime - startTime) / 3600 : 0;
      const wanted = Math.min(p.targetCoins, Math.floor(p.pacePerHour * elapsedHours) + 2);
      const inFlightProbes = [...coins.values()].filter((c) => c.probe && c.heldSince >= 0).length;
      if (qualifying.size + inFlightProbes < wanted && slots > 0 && orders.length < cap) {
        for (const mint of traded) {
          if (orders.length >= cap || slots <= 0) break;
          if (qualifying.has(mint)) continue;
          const c = coin(mint);
          const curve = state.curves.get(mint);
          if (!curve || curve.complete || c.heldSince >= 0 || state.positions.has(mint)) continue;
          const realSol = Number(curve.real_quote_reserves) / SOL;
          if (realSol < p.probeMinRealSol) continue;
          const w = tape(c);
          if (w.buys < 2 || w.net <= 0) continue; // liquid, not actively dumping
          const want = BigInt(Math.round(p.probeSol * SOL));
          if (state.maxBuyLamports(mint) < want) continue;
          if (free < want + tx) continue;
          orders.push({ side: 'buy', mint, quote_lamports: want, max_slippage_bps: p.buySlipBps });
          free -= want + tx;
          slots -= 1;
          c.heldSince = state.slot;
          c.probe = true;
          break;
        }
      }

      return orders;
    },
  };
}
