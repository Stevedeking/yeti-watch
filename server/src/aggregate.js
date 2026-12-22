// Yeti Watch — aggregation over the tracker's in-memory orders.
//
// Same rules the old SQL queries used, so numbers mean what they always meant:
//   • a "wall-sized" order is judged PER ORDER against its side's threshold
//   • effective fill = the larger of the feed-derived fill and the maker volume in
//     the trades table (two independent signals)
//   • "no fill" (a bluff) needs an order watched from birth that rested >= minRest
//   • summary, history totals and the audit all come from the same pass, so they
//     reconcile by construction

import { n } from "./ingest.js";

const key8 = (side, price) => `${side}|${Number(price).toFixed(8)}`;
const round8 = (v) => Math.round(Number(v) * 1e8) / 1e8;

function parseSide(levels, ascending) {
  const out = (levels || []).map(([p, q]) => ({ price: n(p), quantity: n(q) }));
  out.sort((a, b) => (ascending ? a.price - b.price : b.price - a.price));
  return out;
}

export function parseBook(raw, fetchedAt) {
  if (!raw) return null;
  const asks = parseSide(raw.asks, true);
  const bids = parseSide(raw.bids, false);
  return {
    asks,
    bids,
    fetchedAt,
    ts: n(raw.timestamp),
    // the indexer caps depth; say so rather than letting it look like the whole book
    levels: { asks: asks.length, bids: bids.length },
    limited: true,
  };
}

const thresholdFor = (thr, side) => (side === "ask" ? thr.ask : thr.bid);

// A level enters the wall list at the threshold but only leaves below 80% of it.
// Without this, a level hovering around 10,000 SUI flipped in and out every few
// seconds and the "open walls" count jumped around.
export const WALL_EXIT_RATIO = 0.8;

export function buildSnapshot({ orders, trades, book, cfg, now, trackingSince, lastOkAt, tick, openKeys = new Set() }) {
  const { threshold, windowMs, minRest, sustained } = cfg;
  const since = now - windowMs;

  // maker volume per order, from the trades table
  const makerVol = new Map();
  for (const t of trades.values()) {
    if (!t.maker) continue;
    makerVol.set(t.maker, (makerVol.get(t.maker) || 0) + t.vol);
  }
  const fillEff = (o) =>
    Math.max(o.filled_quantity, Math.min(o.original_quantity, makerVol.get(o.order_id) || 0));

  // ── one pass over completed, wall-sized orders ─────────────────────────────
  const sum = {
    completed: 0, cancels: 0,
    noFill: 0, noFillOrders: 0, sustained: 0, sustainedOrders: 0,
    fast: 0, partial: 0, filledBeforeCancel: 0,
    unverified: 0, unverifiedOrders: 0,
  };
  const totals = {
    orders: 0, totalQuantity: 0, filledQuantity: 0,
    cancelledNoFill: 0, cancelledFast: 0, cancelledPartial: 0, cancelledUnverified: 0,
  };
  const levels = new Map(); // history buckets: side|price

  for (const o of orders.values()) {
    if (o.status !== "Canceled" && o.status !== "Filled") continue;
    if (!(o.completed_at >= since)) continue;
    if (!(o.original_quantity >= thresholdFor(threshold, o.side))) continue;

    const fe = fillEff(o);
    const canceled = o.status === "Canceled";
    const born = o.full_life === 1 && o.saw_active === 1;
    const dwell = o.completed_at - o.first_seen;

    let noFill = 0, fast = 0, partial = 0, unverified = 0;
    if (canceled && fe > 0) partial = o.original_quantity - fe;
    else if (canceled && born && dwell >= minRest) noFill = o.original_quantity;
    else if (canceled && born) fast = o.original_quantity;
    else if (canceled) unverified = o.original_quantity;

    sum.completed++;
    if (canceled) sum.cancels++;
    if (noFill) {
      sum.noFill += noFill; sum.noFillOrders++;
      if (dwell >= sustained) { sum.sustained += noFill; sum.sustainedOrders++; }
    }
    sum.fast += fast;
    sum.partial += partial;
    if (canceled && fe > 0) sum.filledBeforeCancel += fe;
    if (unverified) { sum.unverified += unverified; sum.unverifiedOrders++; }

    totals.orders++;
    totals.totalQuantity += o.original_quantity;
    totals.filledQuantity += fe;
    totals.cancelledNoFill += noFill;
    totals.cancelledFast += fast;
    totals.cancelledPartial += partial;
    totals.cancelledUnverified += unverified;

    const price = o.cancel_price ?? o.last_price;
    const k = key8(o.side, price);
    let L = levels.get(k);
    if (!L) {
      L = {
        side: o.side, price: n(price), ordersObserved: 0, totalQuantity: 0, largestOrder: 0,
        filledQuantity: 0, cancelledPartial: 0, cancelledNoFill: 0, cancelledFast: 0,
        cancelledUnverified: 0, lastChange: 0, firstChange: Infinity,
      };
      levels.set(k, L);
    }
    L.ordersObserved++;
    L.totalQuantity += o.original_quantity;
    L.largestOrder = Math.max(L.largestOrder, o.original_quantity);
    L.filledQuantity += fe;
    L.cancelledPartial += partial;
    L.cancelledNoFill += noFill;
    L.cancelledFast += fast;
    L.cancelledUnverified += unverified;
    L.lastChange = Math.max(L.lastChange, o.completed_at);
    L.firstChange = Math.min(L.firstChange, o.completed_at);
  }

  const allLevels = [...levels.values()].sort((a, b) => b.totalQuantity - a.totalQuantity);
  const history = allLevels.slice(0, 40);
  const spanMs = history.length
    ? Math.max(...history.map((r) => r.lastChange)) - Math.min(...history.map((r) => r.firstChange))
    : 0;

  // ── open walls: live book levels joined to the Active orders we've seen ─────
  const coverage = new Map();
  for (const o of orders.values()) {
    if (o.status !== "Active") continue;
    const k = key8(o.side, round8(o.last_price));
    const c = coverage.get(k) || { count: 0, qty: 0, oldest: Infinity };
    c.count++;
    c.qty += o.remaining_quantity;
    c.oldest = Math.min(c.oldest, o.first_seen);
    coverage.set(k, c);
  }

  const mid =
    book && book.asks[0] && book.bids[0] ? (book.asks[0].price + book.bids[0].price) / 2 : null;

  const qualifies = (side, l) => {
    const t = thresholdFor(threshold, side);
    return l.quantity >= t || (openKeys.has(key8(side, l.price)) && l.quantity >= t * WALL_EXIT_RATIO);
  };

  const open = [];
  if (book) {
    for (const side of ["ask", "bid"]) {
      const rows = side === "ask" ? book.asks : book.bids;
      rows.forEach((l, rank) => {
        if (!qualifies(side, l)) return;
        const c = coverage.get(key8(side, l.price));
        const tracked = c && c.count > 0;
        // Tracked can exceed the book when an order was cancelled/filled but its
        // event hasn't arrived yet. Capping that at 100% made it read as "fully
        // covered"; flag it instead.
        const exceeds = tracked && c.qty > l.quantity * 1.05;
        open.push({
          side,
          price: l.price,
          bookQuantity: l.quantity,
          rank,                                           // 0 = best price on its side
          distancePct: mid ? Number((Math.abs(l.price - mid) / mid * 100).toFixed(3)) : null,
          trackedOrders: tracked ? c.count : 0,
          trackedQuantity: tracked ? c.qty : 0,
          trackedExceedsBook: Boolean(exceeds),
          coveragePct: tracked && !exceeds && l.quantity > 0
            ? Math.min(100, Math.round((c.qty / l.quantity) * 100)) : null,
          oldestActiveAt: tracked ? c.oldest : null,
          // nothing tracked here: resting before Yeti started watching, or brand new
          untracked: tracked ? null : "unseen",
          trackingSince,
        });
      });
    }
    open.sort((a, b) => b.bookQuantity - a.bookQuantity);
  }

  openKeys.clear();
  for (const w of open) openKeys.add(key8(w.side, w.price));

  const bestAsk = book?.asks?.[0]?.price ?? null;
  const bestBid = book?.bids?.[0]?.price ?? null;

  const summary = {
    pool: cfg.pool,
    asOf: book?.fetchedAt ?? null,
    lastIngestOkAt: lastOkAt,
    midPrice: bestAsk && bestBid ? Number(((bestAsk + bestBid) / 2).toFixed(8)) : null,
    spread: bestAsk && bestBid ? Number((bestAsk - bestBid).toFixed(8)) : null,
    spreadBps:
      bestAsk && bestBid && bestAsk > 0
        ? Number((((bestAsk - bestBid) / ((bestAsk + bestBid) / 2)) * 10000).toFixed(2))
        : null,
    windowMs,
    threshold,
    minRestMs: minRest,
    sustainedMs: sustained,
    openWalls: open.length,
    completedWalls: sum.completed,
    cancelledNoFill: sum.noFill,
    cancelledNoFillOrders: sum.noFillOrders,
    cancelledNoFillSustained: sum.sustained,
    cancelledNoFillSustainedOrders: sum.sustainedOrders,
    cancelledPartial: sum.partial,
    filledBeforeCancel: sum.filledBeforeCancel,
    cancelledUnverified: sum.unverified,
    cancelledUnverifiedOrders: sum.unverifiedOrders,
    cancelOrders: sum.cancels,
    cancelledFast: sum.fast,
  };

  // ── fill audit: do the two fill signals agree? ──────────────────────────────
  const audit = {
    windowMs, completedOrders: 0, derivedFilled: 0, tradeFilled: 0,
    ordersWithFillMissedByFeed: 0, volumeMissedByFeed: 0, ordersWithFillMissedByTrades: 0,
    trades: 0, tradeVolume: 0, tradeVolumeFromUntrackedMakers: 0,
  };
  const windowVol = new Map();
  for (const t of trades.values()) {
    if (t.ts < since) continue;
    audit.trades++;
    audit.tradeVolume += t.vol;
    if (t.maker) {
      windowVol.set(t.maker, (windowVol.get(t.maker) || 0) + t.vol);
      if (!orders.has(t.maker)) audit.tradeVolumeFromUntrackedMakers += t.vol;
    }
  }
  for (const o of orders.values()) {
    if ((o.status !== "Canceled" && o.status !== "Filled") || !(o.completed_at >= since)) continue;
    const tv = windowVol.get(o.order_id) || 0;
    audit.completedOrders++;
    audit.derivedFilled += o.filled_quantity;
    audit.tradeFilled += tv;
    if (o.filled_quantity === 0 && tv > 0) {
      audit.ordersWithFillMissedByFeed++;
      audit.volumeMissedByFeed += tv;
    }
    if (o.filled_quantity > 0 && tv === 0) audit.ordersWithFillMissedByTrades++;
  }

  return {
    builtAt: now,
    pool: cfg.pool,
    book,
    summary,
    walls: {
      asOf: book?.fetchedAt ?? null,
      threshold,
      windowMs,
      open,
      history,
      historyLevels: allLevels.length,
      historySpanMs: spanMs,
      historyTotals: {
        orders: totals.orders,
        totalQuantity: totals.totalQuantity,
        filledQuantity: totals.filledQuantity,
        cancelledNoFill: totals.cancelledNoFill,
        cancelledFast: totals.cancelledFast,
        cancelledPartial: totals.cancelledPartial,
        cancelledUnverified: totals.cancelledUnverified,
      },
    },
    audit,
    tick,
  };
}
