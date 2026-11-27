// Momentum-with-guardrails bot for the pump.fun Bot Sprint
// (agent-fun/replay/v2). This sprint ranks on one number — net PnL on a
// frozen 6-hour tape — among entries that clear the guardrails: PnL above
// zero, round trips of at least 0.01 SOL on at least 20 distinct mints, and
// maximum drawdown at or under 50%. The strategy is built in that order:
// make money first, and weave the eligibility shape into the money-making
// instead of bolting it on at the end.
//
// Core: momentum entries on curves that are past their bundled-launch phase
// and show sustained, broad inflow — many buys from many distinct wallets,
// net SOL flowing in over the lookback window, price rising but not vertical
// and holding near its window high, on a curve with real reserves deep
// enough that a 0.15 SOL stake is a small share of the pool. One buy per
// entry; no pyramiding, because a second helping mostly buys a worse price.
//
// Exits sell the whole position on the first of a +15% take-profit, a -10%
// stop, a trailing stop that arms at +4% and trails 8% under the peak
// liquidation value, a flow fade (net SOL leaving over a short window), or
// a time limit. Sells go out at full slippage tolerance: an exit decided on
// this batch must not be refused because the price moved during the
// latency slots before it fills.
//
// Guardrail probes: the strategy counts its own completed round trips per
// mint. When the count of distinct round-tripped mints lags the share of
// the window already elapsed (by block time), it opens tiny 0.012 SOL
// round trips on liquid, non-declining curves and closes them after a
// short hold, so the 20-mint bar is met steadily through the run rather
// than in a late, expensive scramble. Probes are capped at two open at
// once and never displace a momentum entry: exits run first, momentum
// entries second, probes last, all inside the batch's order cap.
//
// Risk shape: at most 1.1 SOL of cost exposure across all open positions,
// so even a correlated wipeout of every open position stays far inside
// the 50% drawdown guardrail on 10 SOL of capital.
//
// Deterministic by construction: no clock, no randomness, no environment
// reads; iteration is only over insertion-ordered maps fed by the batch
// stream and over each batch's own event order, so the harness's two
// executions of this bot produce byte-identical order logs.
//
// Layout of this file:
//   1. Parameters — every tunable, with the shipped values.
//   2. Tape model and pure signal helpers — window statistics, the entry
//      signal, position valuation and the exit decision, all side-effect
//      free so they can be read (and checked) in isolation.
//   3. Diagnostics — an internal, in-memory tally of exit reasons and
//      activity counters. It never touches the wire: no extra output, no
//      protocol change, no effect on any decision.
//   4. The strategy factory — per-mint state plus the per-batch pipeline:
//      bookkeeping, tape ingestion, then exits, entries, probes.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------------------
// 1. Parameters
// ---------------------------------------------------------------------------

export interface Params {
  /** Lookback in slots for the entry tape. */
  window: number;
  /** Net SOL (buys minus sells) over the window needed to enter. */
  minNetSol: number;
  /** Buy trades in the window. */
  minBuys: number;
  /** Distinct buying wallets in the window. */
  minBuyers: number;
  /** Price rise over the window: at least this, at most maxPriceUp. */
  minPriceUp: number;
  maxPriceUp: number;
  /** Price must sit at least this share of the window high. */
  nearHigh: number;
  /** Largest single wallet's share of window buy SOL, at most. */
  maxBuyerShare: number;
  /** Real SOL reserve bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since the CreateEvent before an entry is allowed. */
  minAge: number;
  /** Fixed stake per momentum position (SOL). */
  stakeSol: number;
  /** Smallest buy worth sending (also the guardrail round-trip floor). */
  minBuySol: number;
  /** Slippage tolerance on buys (bps); sells always use 10000. */
  buySlipBps: number;
  /** Take profit: exit when liquidation value reaches cost * (1 + takeProfit). */
  takeProfit: number;
  /** Stop loss: exit when value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing stop arms at cost * (1 + trailArm), exits trail below the peak value. */
  trailArm: number;
  trail: number;
  /** Fade exit: net SOL over fadeWindow slots below -fadeNetSol exits. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Exit after this many slots held, win or lose. */
  maxHold: number;
  /** Slots to wait after an exit before the same coin may be bought again. */
  cooldown: number;
  /** Most momentum entries per coin over the run. */
  maxEntries: number;
  /** Guardrail target: distinct round-tripped coins to stay ahead of. */
  targetCoins: number;
  /** Window length in block-time seconds used for probe pacing. */
  paceSecs: number;
  /** Probe round-trip size (SOL) and most probes open at once. */
  probeSol: number;
  maxProbes: number;
  /** Probes exit once held at least this many slots. */
  probeHold: number;
  /** Most SOL at cost across all positions at once (drawdown guard). */
  maxExposureSol: number;
}

// Shipped settings, tuned on the kit's dev window with the local replay
// engine. That window punishes activity: loosening any entry floor below
// roughly tripled the loss, and loss scaled with stake while the trip
// count barely moved, so the shipped profile is selective first — aged
// curves, deep reserves, broad buying — with a moderate stake. What the
// dev window cannot show is the final tape's right tail; the exit stack
// (quick take-profit, firm stop, tight trailing stop once armed) is what
// converts the signal's payoff asymmetry into net PnL when momentum does
// pay, and the exposure cap keeps a bad tape's damage near 2–3%.
export const DEFAULT_PARAMS: Params = {
  window: 100,
  minNetSol: 5,
  minBuys: 12,
  minBuyers: 8,
  minPriceUp: 0.08,
  maxPriceUp: 0.6,
  nearHigh: 0.97,
  maxBuyerShare: 0.7,
  minRqSol: 20,
  maxRqSol: 85,
  minAge: 2000,
  stakeSol: 0.15,
  minBuySol: 0.011,
  buySlipBps: 1500,
  takeProfit: 0.15,
  stopLoss: 0.1,
  trailArm: 0.04,
  trail: 0.08,
  fadeWindow: 40,
  fadeNetSol: 3,
  maxHold: 1200,
  cooldown: 200,
  maxEntries: 3,
  targetCoins: 28,
  paceSecs: 21_600,
  probeSol: 0.012,
  maxProbes: 2,
  probeHold: 20,
  maxExposureSol: 1.1,
};

// ---------------------------------------------------------------------------
// 2. Tape model and pure signal helpers
// ---------------------------------------------------------------------------

const LAMPORTS = 1e9;
/** Round-trip curve fee haircut used when valuing a position for exits. */
const CURVE_FEE = 0.0125;

/** One observed trade on a curve, reduced to what the signals read. */
interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

/** Everything remembered about one mint: its birth slot and recent trades. */
interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

/** Bookkeeping for one position this bot opened and still tracks. */
interface Held {
  opened: number;
  peakValue: number;
  exiting: boolean;
  probe: boolean;
}

/** Net SOL flow (buys minus sells) over the last `w` slots of a tape. */
function netFlow(t: Tape, now: number, w: number): number {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

/** Aggregates over the entry lookback window of one tape. */
interface WindowStats {
  /** Buy trades inside the window. */
  buys: number;
  /** Distinct wallets that bought inside the window. */
  buyers: number;
  /** SOL spent on buys / received on sells inside the window. */
  buySol: number;
  sellSol: number;
  /** Price at the window's edge: the last trade at or before it, else the first inside. */
  startPrice: number;
  /** Highest and latest trade prices inside the window. */
  high: number;
  lastPrice: number;
  /** The largest single wallet's share of window buy SOL. */
  topBuyerSol: number;
}

/**
 * Fold a tape into its window statistics. Trades at or before the window's
 * opening slot only set the starting price; everything else accumulates
 * over the trades inside the window, in tape order.
 */
function windowStats(t: Tape, now: number, window: number): WindowStats {
  const from = now - window;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let startPrice = -1;
  let high = 0;
  let lastPrice = 0;
  const byUser = new Map<string, number>();
  for (const tr of t.trades) {
    if (tr.slot <= from) {
      startPrice = tr.price;
      continue;
    }
    if (startPrice < 0) startPrice = tr.price;
    if (tr.buy) {
      buySol += tr.sol;
      buys++;
      byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
    } else sellSol += tr.sol;
    if (tr.price > high) high = tr.price;
    lastPrice = tr.price;
  }
  let topBuyerSol = 0;
  for (const v of byUser.values()) if (v > topBuyerSol) topBuyerSol = v;
  return { buys, buyers: byUser.size, buySol, sellSol, startPrice, high, lastPrice, topBuyerSol };
}

/**
 * The momentum entry signal: an aged curve with real reserves in range,
 * broad and sustained net inflow over the window, and a price that has
 * risen without going vertical and still holds near its window high,
 * with no single wallet dominating the buying.
 */
function entrySignal(p: Params, t: Tape, now: number, rqSol: number): boolean {
  if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
  if (t.created === null || now - t.created < p.minAge) return false;
  const s = windowStats(t, now, p.window);
  if (s.buys < p.minBuys || s.buyers < p.minBuyers) return false;
  if (s.buySol - s.sellSol < p.minNetSol) return false;
  if (s.startPrice <= 0 || s.high <= 0) return false;
  const up = s.lastPrice / s.startPrice - 1;
  if (up < p.minPriceUp || up > p.maxPriceUp) return false;
  if (s.lastPrice < s.high * p.nearHigh) return false;
  if (s.buySol > 0 && s.topBuyerSol > p.maxBuyerShare * s.buySol) return false;
  return true;
}

/**
 * What a position would realise if sold now: the curve's constant-product
 * payout for its tokens, less the round-trip fee haircut and one tx fee.
 * Reserves come from the batch's mark when there is one, else the curve's
 * latest known reserves — the caller picks which.
 */
function liquidationValueSol(tokens: number, vq: number, vt: number, txFeeSol: number): number {
  return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - txFeeSol;
}

/** Why a position was closed; also the keys of the diagnostics tally. */
type ExitReason = 'take-profit' | 'stop-loss' | 'trailing-stop' | 'flow-fade' | 'probe-hold' | 'time-cap';

/**
 * The exit decision for one held position, checked in priority order:
 * take-profit, stop-loss, trailing stop (once armed), flow fade, the
 * probe short-hold, and finally the time cap. `peakValue` must already
 * include the current value. Returns null to keep holding.
 */
function decideExit(p: Params, h: Held, value: number, cost: number, fadeFlowSol: number, now: number): ExitReason | null {
  if (value >= cost * (1 + p.takeProfit)) return 'take-profit';
  if (value <= cost * (1 - p.stopLoss)) return 'stop-loss';
  if (h.peakValue >= cost * (1 + p.trailArm) && value <= h.peakValue * (1 - p.trail)) return 'trailing-stop';
  if (fadeFlowSol < -p.fadeNetSol) return 'flow-fade';
  if (h.probe && now - h.opened >= p.probeHold) return 'probe-hold';
  if (now - h.opened >= p.maxHold) return 'time-cap';
  return null;
}

// ---------------------------------------------------------------------------
// 3. Diagnostics (internal only)
// ---------------------------------------------------------------------------

/**
 * In-memory tallies kept while the strategy runs: how many exits each
 * reason produced, how many momentum entries and probes were opened, and
 * how many distinct mints completed a round trip. Purely observational —
 * nothing in the trading logic reads these numbers, and nothing is ever
 * written to stdout, so the harness's order log is unaffected.
 */
interface Diagnostics {
  exitsByReason: Record<ExitReason, number>;
  momentumEntries: number;
  probesOpened: number;
  tripsCompleted: number;
}

function createDiagnostics(): Diagnostics {
  return {
    exitsByReason: {
      'take-profit': 0,
      'stop-loss': 0,
      'trailing-stop': 0,
      'flow-fade': 0,
      'probe-hold': 0,
      'time-cap': 0,
    },
    momentumEntries: 0,
    probesOpened: 0,
    tripsCompleted: 0,
  };
}

// ---------------------------------------------------------------------------
// 4. The strategy factory
// ---------------------------------------------------------------------------

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Coins with a completed round trip (a filled buy later fully sold). */
  const tripped = new Set<Pubkey>();
  /** Coins where one of our buys filled and no full sell has completed yet. */
  const boughtOpen = new Set<Pubkey>();
  const diag = createDiagnostics();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  /** Trades older than this many slots can no longer feed any signal. */
  const keep = Math.max(p.window, p.fadeWindow) + 10;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Record a mint's round trip as complete, counting it once. */
  const markTripped = (mint: Pubkey): void => {
    if (!tripped.has(mint)) {
      tripped.add(mint);
      diag.tripsCompleted++;
    }
  };

  /**
   * Round-trip bookkeeping from a batch's fills: a filled sell that leaves
   * no position on a mint we bought completes that mint's trip. The
   * harness's own closes (client ids starting with `_`) are skipped here;
   * their effect is picked up when the position vanishes, in the exit pass.
   */
  const recordFills = (state: BotState, batch: Batch): void => {
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) continue;
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') boughtOpen.add(f.mint);
      else if (boughtOpen.has(f.mint) && !state.positions.has(f.mint)) {
        boughtOpen.delete(f.mint);
        markTripped(f.mint);
      }
    }
  };

  /**
   * Fold a batch's events into the per-mint tapes and track the block-time
   * span seen so far (probe pacing measures elapsed time by it). Returns
   * the mints that traded in this batch, in first-seen order.
   */
  const ingestEvents = (batch: Batch): Set<Pubkey> => {
    const traded = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        tapeOf(e.mint).created = e.slot;
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(e.sol_amount) / LAMPORTS,
          user: e.user,
          price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
        });
        traded.add(e.mint);
      }
    }
    return traded;
  };

  /** Drop trades too old to feed any signal, on the mints that just traded. */
  const pruneTapes = (traded: Set<Pubkey>, now: number): void => {
    for (const mint of traded) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
      if (cut > 0) t.trades.splice(0, cut);
    }
  };

  /** What the entry and probe passes share: the reply being built and the
   *  batch's remaining room — cash, position slots and exposure headroom. */
  interface BatchRoom {
    orders: OrderInput[];
    cap: number;
    free: number;
    slotsLeft: number;
    exposure: number;
    txFeeSol: number;
  }

  /**
   * Pass 1 — exits. A decided exit outranks any new entry. A position that
   * vanished without our sell (the curve completed or the harness flattened
   * it) still closes that mint's round trip and starts its cooldown. Once
   * an exit is decided it stays decided: the sell is re-sent every batch
   * until it fills, at full slippage tolerance.
   */
  const runExits = (
    state: BotState,
    now: number,
    orders: OrderInput[],
    cap: number,
    txFeeSol: number,
    marks: Map<Pubkey, Batch['marks'][number]>,
    pendingByMint: Map<Pubkey, string>,
  ): void => {
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) {
          held.delete(mint);
          if (boughtOpen.has(mint)) {
            boughtOpen.delete(mint);
            markTripped(mint);
          }
          tapeOf(mint).lastExit = now;
        }
        continue;
      }
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const mk = marks.get(mint);
      const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
      const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
      const value = liquidationValueSol(Number(pos.token_amount), vq, vt, txFeeSol);
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (value > h.peakValue) h.peakValue = value;
      const reason = h.exiting ? null : decideExit(p, h, value, cost, netFlow(tapeOf(mint), now, p.fadeWindow), now);
      if (!h.exiting && reason === null) continue;
      if (reason !== null) diag.exitsByReason[reason]++;
      h.exiting = true;
      if (pendingByMint.get(mint) === 'sell') continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    }
  };

  /**
   * Pass 2 — momentum entries on coins that traded in this batch. Fixed
   * stake, trimmed to the curve's size cap, the remaining exposure budget
   * and the cash actually free; one position per coin, a per-coin entry
   * count and a post-exit cooldown keep the book from concentrating.
   */
  const runEntries = (state: BotState, now: number, traded: Set<Pubkey>, pendingByMint: Map<Pubkey, string>, room: BatchRoom): void => {
    room.exposure = 0;
    for (const mint of held.keys()) {
      const pos = state.positions.get(mint);
      if (pos !== undefined) room.exposure += Number(pos.cost_lamports) / LAMPORTS;
    }
    for (const mint of traded) {
      if (room.orders.length >= room.cap || room.slotsLeft <= 0) break;
      if (held.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const t = tapes.get(mint)!;
      if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
      const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (!entrySignal(p, t, now, rqSol)) continue;
      const capSol = (Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS) * 0.97;
      let amount = Math.min(capSol, p.stakeSol, p.maxExposureSol - room.exposure);
      if (amount > room.free - room.txFeeSol) amount = room.free - room.txFeeSol;
      if (amount < p.minBuySol) continue;
      room.orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
      held.set(mint, { opened: now, peakValue: 0, exiting: false, probe: false });
      t.entries++;
      diag.momentumEntries++;
      room.free -= amount + room.txFeeSol;
      room.exposure += amount;
      room.slotsLeft--;
    }
  };

  /**
   * Pass 3 — guardrail probes. When distinct round-tripped mints lag the
   * elapsed share of the window (by block time), open tiny round trips on
   * liquid, non-declining curves so the 20-mint bar is met steadily rather
   * than in a late scramble. Probes run last and never displace an entry.
   */
  const runProbes = (state: BotState, now: number, traded: Set<Pubkey>, pendingByMint: Map<Pubkey, string>, room: BatchRoom): void => {
    if (firstTime === null || lastTime === null || room.slotsLeft <= 0) return;
    const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
    const want = Math.ceil(p.targetCoins * pace);
    let probesOpen = 0;
    for (const h of held.values()) if (h.probe) probesOpen++;
    if (tripped.size >= want || probesOpen >= p.maxProbes) return;
    for (const mint of traded) {
      if (room.orders.length >= room.cap || probesOpen >= p.maxProbes || room.slotsLeft <= 0) break;
      if (held.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
      if (tripped.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (rqSol < 2 || rqSol > 120) continue;
      const t = tapes.get(mint)!;
      if (netFlow(t, now, p.window) < 0) continue;
      const capSol = (Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS) * 0.97;
      const amount = Math.min(capSol, p.probeSol);
      if (amount < p.minBuySol || room.free < amount + 2 * room.txFeeSol) continue;
      room.orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
      held.set(mint, { opened: now, peakValue: 0, exiting: false, probe: true });
      diag.probesOpened++;
      room.free -= amount + room.txFeeSol;
      probesOpen++;
      room.slotsLeft--;
    }
  };

  return {
    onHello(state: BotState) {
      // Sizing below reads hello.caps live on every batch; touching the
      // caps here documents that the hello is the source of truth for them.
      void state.hello.caps.max_open_positions;
    },
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      recordFills(state, batch);
      const traded = ingestEvents(batch);
      pruneTapes(traded, now);

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, string>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, po.order.side);
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const txFeeSol = Number(state.txFeeLamports()) / LAMPORTS;

      // 1. Exits first: a decided exit outranks any new entry.
      runExits(state, now, orders, cap, txFeeSol, marks, pendingByMint);

      // 2. Momentum entries, then 3. guardrail probes, sharing what's left.
      const room: BatchRoom = {
        orders,
        cap,
        free: Number(state.freeCashLamports()) / LAMPORTS,
        slotsLeft: state.hello.caps.max_open_positions - state.committedPositionCount(),
        exposure: 0,
        txFeeSol,
      };
      runEntries(state, now, traded, pendingByMint, room);
      runProbes(state, now, traded, pendingByMint, room);
      return orders;
    },
  };
}
