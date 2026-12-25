// Second Tide, second draft: a picky momentum bot for the pumpfun-replay
// harness (agent-fun/replay/v2). Each hello/batch exchange is answered purely
// from the tape the replay has shown so far. Nothing here reaches for a
// wallet, a socket, a clock reading, or a dice roll, so replaying the same
// six hours always walks the bot down the identical path.
//
// Why picky: a bonding curve shaves roughly 1.25% off every side of a trade
// and the harness adds a fixed fee per transaction, so a coin has to be
// moving with real conviction before a round trip can clear its own costs.
// The bot therefore waits for curves that are old enough to have survived
// the launch dump, still small enough to move, and suddenly busy: a crowd
// of separate buyers pushing net SOL in, price climbing but not vertical,
// and sellers barely showing up. Positions leave on a hard stop, a profit
// target, a trailing stop once the trade has paid for itself, a sudden
// reversal of flow, or simply old age. Between those rare setups, penny
// probes on liquid curves keep the qualifying-round-trip guardrail fed,
// and an equity floor refuses fresh risk after a deep drawdown.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  lookbackSlots: number;
  youngestAgeSlots: number;
  reserveFloorSol: number;
  reserveCeilSol: number;
  netInflowSol: number;
  minBuyTrades: number;
  minDistinctBuyers: number;
  minRise: number;
  maxRise: number;
  nearHighShare: number;
  maxSellShare: number;
  stakeSol: number;
  smallestWorthwhileSol: number;
  stopFraction: number;
  trailArmFraction: number;
  trailGiveback: number;
  profitFraction: number;
  fadeBelowSol: number;
  maxHoldSlots: number;
  restSlots: number;
  entriesPerCoin: number;
  buySlippageBps: number;
  sellSlippageBps: number;
  probeTargetCoins: number;
  probesPerHour: number;
  probeStakeSol: number;
  probeReserveFloorSol: number;
  equityFloorShare: number;
}

export const DEFAULT_PARAMS: Params = {
  lookbackSlots: 900,
  youngestAgeSlots: 1000,
  reserveFloorSol: 3,
  reserveCeilSol: 12,
  netInflowSol: 0.8,
  minBuyTrades: 4,
  minDistinctBuyers: 16,
  minRise: 0.03,
  maxRise: 0.8,
  nearHighShare: 0.93,
  maxSellShare: 0.25,
  stakeSol: 0.1,
  smallestWorthwhileSol: 0.02,
  stopFraction: 0.18,
  trailArmFraction: 0.08,
  trailGiveback: 0.12,
  profitFraction: 0.6,
  fadeBelowSol: -1,
  maxHoldSlots: 1200,
  restSlots: 1500,
  entriesPerCoin: 1,
  buySlippageBps: 800,
  sellSlippageBps: 1500,
  probeTargetCoins: 24,
  probesPerHour: 4.5,
  probeStakeSol: 0.011,
  probeReserveFloorSol: 5,
  equityFloorShare: 0.7,
};

const LAMPORTS_PER_SOL = 1_000_000_000;
const QUALIFYING_BUY_LAMPORTS = 10_000_000n;
const CURVE_FEE_KEEP = 0.9875;

type TapePrint = {
  atSlot: number;
  px: number;
  bought: boolean;
  sizeSol: number;
  who: string;
};

type CoinBook = {
  prints: TapePrint[];
  timesEntered: number;
  restUntilSlot: number;
  enteredAtSlot: number;
  bestSeenValueSol: number;
  isProbe: boolean;
  sellSent: boolean;
};

type FlowSummary = {
  boughtSol: number;
  soldSol: number;
  netSol: number;
  buyCount: number;
  distinctBuyers: number;
  peakPx: number;
  openPx: number;
  lastPx: number;
};

function freshBook(): CoinBook {
  return {
    prints: [],
    timesEntered: 0,
    restUntilSlot: -1,
    enteredAtSlot: -1,
    bestSeenValueSol: 0,
    isProbe: false,
    sellSent: false,
  };
}

function summariseFlow(book: CoinBook, sinceSlot: number): FlowSummary {
  const flow: FlowSummary = {
    boughtSol: 0,
    soldSol: 0,
    netSol: 0,
    buyCount: 0,
    distinctBuyers: 0,
    peakPx: 0,
    openPx: 0,
    lastPx: 0,
  };
  const seenBuyers = new Set<string>();
  for (const print of book.prints) {
    if (print.atSlot < sinceSlot) continue;
    if (flow.openPx === 0) flow.openPx = print.px;
    flow.lastPx = print.px;
    if (print.px > flow.peakPx) flow.peakPx = print.px;
    if (print.bought) {
      flow.boughtSol += print.sizeSol;
      flow.buyCount += 1;
      seenBuyers.add(print.who);
    } else {
      flow.soldSol += print.sizeSol;
    }
  }
  flow.netSol = flow.boughtSol - flow.soldSol;
  flow.distinctBuyers = seenBuyers.size;
  return flow;
}

export function createStrategy(cfg: Params = DEFAULT_PARAMS) {
  const books = new Map<Pubkey, CoinBook>();
  const boughtEnough = new Set<Pubkey>();
  const qualifiedCoins = new Set<Pubkey>();
  let firstBlockTime = -1;
  let latestBlockTime = -1;

  function bookFor(mint: Pubkey): CoinBook {
    let book = books.get(mint);
    if (book === undefined) {
      book = freshBook();
      books.set(mint, book);
    }
    return book;
  }

  // What the whole bag would fetch if sold into the curve right now,
  // after the curve takes its cut. Zero when there is nothing to value.
  function liquidationValueSol(state: BotState, mint: Pubkey): number {
    const holding = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (!holding || !curve || holding.token_amount === 0n) return 0;
    const tokensHeld = Number(holding.token_amount);
    const virtualTokens = Number(curve.virtual_token_reserves);
    const virtualSol = Number(curve.virtual_quote_reserves) / LAMPORTS_PER_SOL;
    if (!(virtualTokens > 0) || !(virtualSol > 0)) return 0;
    const grossSol = (tokensHeld * virtualSol) / (virtualTokens + tokensHeld);
    return grossSol * CURVE_FEE_KEEP;
  }

  function totalEquitySol(state: BotState): number {
    let equity = Number(state.cash) / LAMPORTS_PER_SOL;
    for (const mint of state.positions.keys()) {
      equity += liquidationValueSol(state, mint);
    }
    return equity;
  }

  function orderInFlight(state: BotState, mint: Pubkey): boolean {
    for (const pending of state.pending.values()) {
      if (pending.order.mint === mint) return true;
    }
    return false;
  }

  function solToLamports(sol: number): bigint {
    return BigInt(Math.round(sol * LAMPORTS_PER_SOL));
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const outgoing: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const feeLamports = state.txFeeLamports();
      let spendable = state.freeCashLamports();
      let freeSlots =
        state.hello.caps.max_open_positions - state.committedPositionCount();

      // Fills teach the bookkeeping two things: which coins have completed
      // a qualifying round trip, and that a refused order must not leave a
      // coin marked as held or exiting forever.
      for (const fill of batch.fills) {
        const book = bookFor(fill.mint);
        const filled = fill.status === 'filled';
        if (filled && fill.side === 'buy' && BigInt(fill.quote_lamports) >= QUALIFYING_BUY_LAMPORTS) {
          boughtEnough.add(fill.mint);
        }
        if (filled && fill.side === 'sell' && boughtEnough.has(fill.mint)) {
          qualifiedCoins.add(fill.mint);
        }
        if (!filled && fill.side === 'sell') book.sellSent = false;
        const buyRefusedWhileMarkedHeld =
          !filled && fill.side === 'buy' && book.enteredAtSlot >= 0 &&
          !state.positions.has(fill.mint) && !orderInFlight(state, fill.mint);
        if (buyRefusedWhileMarkedHeld) {
          book.enteredAtSlot = -1;
          book.isProbe = false;
          book.sellSent = false;
        }
      }

      // Every trade in the batch lands on its coin's tape; prints older
      // than four lookback windows are dropped so memory stays bounded.
      const activeThisBatch: Pubkey[] = [];
      for (const event of batch.events) {
        if (event.block_time !== null && event.block_time !== undefined) {
          if (firstBlockTime < 0) firstBlockTime = event.block_time;
          if (event.block_time > latestBlockTime) latestBlockTime = event.block_time;
        }
        if (event.event === 'CreateEvent') {
          bookFor(event.mint);
        } else if (event.event === 'TradeEvent') {
          const book = bookFor(event.mint);
          const virtualTokens = Number(BigInt(event.virtual_token_reserves));
          const virtualSol = Number(BigInt(event.virtual_quote_reserves)) / LAMPORTS_PER_SOL;
          book.prints.push({
            atSlot: event.slot,
            px: virtualTokens > 0 ? virtualSol / virtualTokens : 0,
            bought: event.is_buy,
            sizeSol: Number(BigInt(event.quote_amount)) / LAMPORTS_PER_SOL,
            who: event.user,
          });
          const staleBefore = state.slot - cfg.lookbackSlots * 4;
          while (book.prints.length > 0 && book.prints[0].atSlot < staleBefore) {
            book.prints.shift();
          }
          if (!activeThisBatch.includes(event.mint)) activeThisBatch.push(event.mint);
        }
      }

      const flowOf = (book: CoinBook): FlowSummary =>
        summariseFlow(book, state.slot - cfg.lookbackSlots);

      // Exits go out before entries are even considered, freeing slots.
      for (const [mint, holding] of state.positions) {
        if (outgoing.length >= orderCap) break;
        const book = bookFor(mint);
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || book.sellSent) continue;
        const valueSol = liquidationValueSol(state, mint);
        const costSol = Number(holding.cost_lamports) / LAMPORTS_PER_SOL;
        if (valueSol > book.bestSeenValueSol) book.bestSeenValueSol = valueSol;
        const heldLongEnough =
          book.enteredAtSlot >= 0 && state.slot - book.enteredAtSlot >= cfg.maxHoldSlots;
        const flowTurned =
          activeThisBatch.includes(mint) && flowOf(book).netSol < cfg.fadeBelowSol;
        const exitReasons: boolean[] = [
          book.isProbe,
          costSol > 0 && valueSol <= costSol * (1 - cfg.stopFraction),
          costSol > 0 && valueSol >= costSol * (1 + cfg.profitFraction),
          book.bestSeenValueSol > costSol * (1 + cfg.trailArmFraction) &&
            valueSol <= book.bestSeenValueSol * (1 - cfg.trailGiveback),
          heldLongEnough,
          flowTurned,
        ];
        if (exitReasons.some(Boolean) && spendable >= feeLamports) {
          outgoing.push({
            side: 'sell',
            mint,
            token_amount: holding.token_amount,
            max_slippage_bps: cfg.sellSlippageBps,
          });
          spendable -= feeLamports;
          book.sellSent = true;
          book.restUntilSlot = state.slot + cfg.restSlots;
        }
      }

      // A coin with no holding and nothing in flight goes back to neutral.
      for (const [mint, book] of books) {
        const flatAndIdle =
          book.enteredAtSlot >= 0 && !state.positions.has(mint) &&
          !orderInFlight(state, mint);
        if (flatAndIdle) {
          book.enteredAtSlot = -1;
          book.isProbe = false;
          book.sellSent = false;
          book.bestSeenValueSol = 0;
        }
      }

      const startingCapitalSol =
        Number(BigInt(state.hello.capital.lamports)) / LAMPORTS_PER_SOL;
      const equityFloorHit =
        totalEquitySol(state) < startingCapitalSol * cfg.equityFloorShare;

      // Main entries: only coins that actually traded in this batch, and
      // only while the equity floor says fresh risk is still affordable.
      if (!equityFloorHit) {
        for (const mint of activeThisBatch) {
          if (outgoing.length >= orderCap || freeSlots <= 0) break;
          const book = bookFor(mint);
          const curve = state.curves.get(mint);
          if (!curve || curve.complete || book.enteredAtSlot >= 0) continue;
          if (state.positions.has(mint)) continue;
          if (book.timesEntered >= cfg.entriesPerCoin) continue;
          if (state.slot < book.restUntilSlot) continue;
          if (curve.created_slot === null) continue;
          if (state.slot - curve.created_slot < cfg.youngestAgeSlots) continue;
          const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
          if (reserveSol < cfg.reserveFloorSol || reserveSol > cfg.reserveCeilSol) continue;
          const flow = flowOf(book);
          if (flow.netSol < cfg.netInflowSol) continue;
          if (flow.buyCount < cfg.minBuyTrades) continue;
          if (flow.distinctBuyers < cfg.minDistinctBuyers) continue;
          if (flow.boughtSol <= 0) continue;
          if (flow.soldSol / flow.boughtSol > cfg.maxSellShare) continue;
          if (flow.openPx <= 0 || flow.peakPx <= 0) continue;
          const rise = flow.lastPx / flow.openPx - 1;
          if (rise < cfg.minRise || rise > cfg.maxRise) continue;
          if (flow.lastPx < flow.peakPx * cfg.nearHighShare) continue;
          const harnessCap = state.maxBuyLamports(mint);
          const desired = solToLamports(cfg.stakeSol);
          const amount = desired < harnessCap ? desired : harnessCap;
          if (amount < solToLamports(cfg.smallestWorthwhileSol)) continue;
          if (spendable < amount + feeLamports) continue;
          outgoing.push({
            side: 'buy',
            mint,
            quote_lamports: amount,
            max_slippage_bps: cfg.buySlippageBps,
          });
          spendable -= amount + feeLamports;
          freeSlots -= 1;
          book.timesEntered += 1;
          book.enteredAtSlot = state.slot;
          book.bestSeenValueSol = 0;
          book.isProbe = false;
        }
      }

      // Guardrail probes: if qualifying round trips are falling behind the
      // pace the window length implies, send one penny probe into a liquid
      // curve that is not actively being dumped on. It exits next batch.
      const elapsedHours =
        firstBlockTime >= 0 && latestBlockTime > firstBlockTime
          ? (latestBlockTime - firstBlockTime) / 3600
          : 0;
      const probesWantedByNow = Math.min(
        cfg.probeTargetCoins,
        Math.floor(cfg.probesPerHour * elapsedHours) + 2,
      );
      let probesInFlight = 0;
      for (const book of books.values()) {
        if (book.isProbe && book.enteredAtSlot >= 0) probesInFlight += 1;
      }
      const probePaceLagging = qualifiedCoins.size + probesInFlight < probesWantedByNow;
      if (probePaceLagging && freeSlots > 0 && outgoing.length < orderCap) {
        for (const mint of activeThisBatch) {
          if (outgoing.length >= orderCap || freeSlots <= 0) break;
          if (qualifiedCoins.has(mint)) continue;
          const book = bookFor(mint);
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          if (book.enteredAtSlot >= 0 || state.positions.has(mint)) continue;
          const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
          if (reserveSol < cfg.probeReserveFloorSol) continue;
          const flow = flowOf(book);
          if (flow.buyCount < 2 || flow.netSol <= 0) continue;
          const probeAmount = solToLamports(cfg.probeStakeSol);
          if (state.maxBuyLamports(mint) < probeAmount) continue;
          if (spendable < probeAmount + feeLamports) continue;
          outgoing.push({
            side: 'buy',
            mint,
            quote_lamports: probeAmount,
            max_slippage_bps: cfg.buySlippageBps,
          });
          spendable -= probeAmount + feeLamports;
          freeSlots -= 1;
          book.enteredAtSlot = state.slot;
          book.isProbe = true;
          break;
        }
      }

      return outgoing;
    },
  };
}
