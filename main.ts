// b190 MEANREV: index sleeve + dip-buy leg + small pacer, long only, deterministic.
import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
const BUY_SLIP = 60;
const SELL_SLIP = 120;
const SLEEVE_BAR = 34;
const EXIT_BAR = 1308;
const DIP_BPS = 45n;
const TP_BPS = 72n;
const SL_BPS = -131n;
const MEANREV_HOLD = 108;
const PACER_START = 120;
const PACER_FLIP = 45;
const PACER_TARGET_TRADES = 26;

type Leg = {
  symbol: string;
  qty: bigint;
  entryPrice: bigint;
  entryBar: number;
  pendingBuy: boolean;
  pendingSell: boolean;
  done: boolean;
};

function freshLeg(symbol: string): Leg {
  return { symbol, qty: 0n, entryPrice: 0n, entryBar: -1, pendingBuy: false, pendingSell: false, done: false };
}

const legs: Record<string, Leg> = {
  'sleeve-qqqx': freshLeg('QQQX'),
  'sleeve-spyx': freshLeg('SPYX'),
  meanrev: freshLeg(''),
  pacer: freshLeg('SPYX'),
};
const pending = new Map<string, { leg: string; side: string }>();
const highs = new Map<string, bigint[]>();
let filledTrades = 0;
let orderSeq = 0;

function nextId(tag: string): string {
  orderSeq += 1;
  return `b190-${tag}-${orderSeq}`;
}

await runBars({
  onBatch(state, batch) {
    const bar = batch.seq - state.warmupBars;

    // Legs are rebuilt purely from fills, matched by our own client_id.
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades += 1;
      const rec = pending.get(fill.client_id);
      if (!rec) continue;
      pending.delete(fill.client_id);
      const leg = legs[rec.leg]!;
      if (fill.status !== 'filled') {
        if (rec.side === 'buy') {
          leg.pendingBuy = false;
          if (rec.leg === 'meanrev') leg.symbol = '';
        } else {
          leg.pendingSell = false;
        }
        continue;
      }
      if (rec.side === 'buy') {
        leg.pendingBuy = false;
        leg.symbol = fill.symbol;
        if (leg.qty === 0n) {
          leg.entryPrice = BigInt(fill.price);
          leg.entryBar = fill.fill_bar - state.warmupBars;
        }
        leg.qty += BigInt(fill.qty);
      } else {
        leg.pendingSell = false;
        leg.qty -= BigInt(fill.qty);
        if (leg.qty < 0n) leg.qty = 0n;
        if (leg.qty === 0n) {
          leg.entryPrice = 0n;
          leg.entryBar = -1;
          if (rec.leg.startsWith('sleeve')) leg.done = true;
          if (rec.leg === 'meanrev') leg.symbol = '';
        }
      }
    }

    // Rolling 60-bar highs (warm-up bars count as history, never as trades).
    for (const b of batch.bars) {
      const arr = highs.get(b.symbol) ?? [];
      arr.push(BigInt(b.h));
      while (arr.length > 60) arr.shift();
      highs.set(b.symbol, arr);
    }
    if (bar < 0 || state.warmingUp) return [];

    const dollar = 10n ** BigInt(state.hello.capital.quote_scale);
    const reserve = 42n * dollar;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const orders: OrderInput[] = [];
    let pendingBuyTotal = 0n;
    const pendingBySymbol = new Map<string, bigint>();

    const sellLeg = (legKey: string, tag: string): void => {
      const leg = legs[legKey]!;
      if (leg.qty <= 0n || leg.pendingSell || leg.symbol === '') return;
      const id = nextId(tag);
      orders.push({ side: 'sell', symbol: leg.symbol, qty: leg.qty, max_slippage_bps: SELL_SLIP, client_id: id });
      pending.set(id, { leg: legKey, side: 'sell' });
      leg.pendingSell = true;
    };

    const buyLeg = (legKey: string, symbol: string, desired: bigint, useReserve: boolean, tag: string): void => {
      const leg = legs[legKey]!;
      if (leg.qty > 0n || leg.pendingBuy || leg.done) return;
      const heldQty = state.positions.get(symbol)?.qty ?? 0n;
      const capRoom = state.equity / 2n - state.value(symbol, heldQty);
      const weightRoom = state.weightRoom(symbol);
      let room = weightRoom < capRoom ? weightRoom : capRoom;
      room -= pendingBySymbol.get(symbol) ?? 0n;
      const cashRoom = state.cash - pendingBuyTotal - (useReserve ? 0n : reserve);
      let amount = desired;
      if (amount > room) amount = room;
      if (amount > cashRoom) amount = cashRoom;
      if (amount < minNotional || amount <= 0n) return;
      const id = nextId(tag);
      orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: BUY_SLIP, client_id: id });
      pending.set(id, { leg: legKey, side: 'buy' });
      leg.pendingBuy = true;
      leg.symbol = symbol;
      pendingBuyTotal += amount;
      pendingBySymbol.set(symbol, (pendingBySymbol.get(symbol) ?? 0n) + amount);
    };

    // Exits first: sleeve and pacer flatten at EXIT_BAR; meanrev on tp/sl/hold/flatten.
    if (bar >= EXIT_BAR) {
      sellLeg('sleeve-qqqx', 'sqx');
      sellLeg('sleeve-spyx', 'ssx');
      sellLeg('meanrev', 'mrx');
      sellLeg('pacer', 'pcx');
      return orders;
    }

    const mr = legs.meanrev!;
    if (mr.qty > 0n && mr.entryPrice > 0n) {
      const close = state.close(mr.symbol);
      if (close !== null) {
        const gainBps = ((close - mr.entryPrice) * 10000n) / mr.entryPrice;
        if (gainBps >= TP_BPS || gainBps <= SL_BPS || bar - mr.entryBar >= MEANREV_HOLD) {
          sellLeg('meanrev', 'mrx');
        }
      }
    }

    const pacer = legs.pacer!;
    if (pacer.qty > 0n && bar - pacer.entryBar >= PACER_FLIP) sellLeg('pacer', 'pcx');

    // Sleeve: $655 split QQQX $327 / SPYX $328 from bar 34, held to EXIT_BAR.
    if (bar >= SLEEVE_BAR) {
      buyLeg('sleeve-qqqx', 'QQQX', 327n * dollar, false, 'sqb');
      buyLeg('sleeve-spyx', 'SPYX', 328n * dollar, false, 'ssb');
    }

    // Meanrev: $57 into the deepest >=45bps dip from its 60-bar high, one leg at a time.
    if (mr.qty === 0n && !mr.pendingBuy && !mr.pendingSell && bar + MEANREV_HOLD <= EXIT_BAR) {
      let bestSymbol = '';
      let bestDip = 0n;
      for (const symbol of SYMBOLS) {
        const arr = highs.get(symbol) ?? [];
        if (arr.length < 60) continue;
        const close = state.close(symbol);
        if (close === null || close <= 0n) continue;
        let high = 0n;
        for (const h of arr) if (h > high) high = h;
        if (high <= close) continue;
        const dipBps = ((high - close) * 10000n) / high;
        if (dipBps >= DIP_BPS && dipBps > bestDip) {
          bestDip = dipBps;
          bestSymbol = symbol;
        }
      }
      if (bestSymbol !== '') buyLeg('meanrev', bestSymbol, 57n * dollar, false, 'mrb');
    }

    // Pacer: $6 SPYX flips every 45 bars from bar 120 until 26 filled trades; may use the reserve.
    if (bar >= PACER_START && bar + PACER_FLIP <= EXIT_BAR && filledTrades < PACER_TARGET_TRADES && pacer.qty === 0n && !pacer.pendingSell) {
      buyLeg('pacer', 'SPYX', 6n * dollar, true, 'pcb');
    }

    return orders;
  },
});
