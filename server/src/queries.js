// Yeti Watch — read API
// Server-side aggregation so the headline number is a market fact, not a
// per-browser artifact (F-02 root cause).

const n = (v, d = 0) => {
  const r = Number(v);
  return Number.isFinite(r) ? r : d;
};

export async function readBook(env) {
  const row = await env.DB.prepare("SELECT value FROM meta WHERE key = 'book'").first();
  if (!row) return null;
  try {
    const b = JSON.parse(row.value);
    const asks = (b.asks || []).map(([p, q]) => ({ price: n(p), quantity: n(q) }));
    const bids = (b.bids || []).map(([p, q]) => ({ price: n(p), quantity: n(q) }));
    asks.sort((a, b2) => a.price - b2.price);
    bids.sort((a, b2) => b2.price - a.price);
    return { asks, bids, fetchedAt: n(b.fetchedAt), ts: n(b.timestamp) };
  } catch {
    return null;
  }
}

async function lastOk(env) {
  const row = await env.DB.prepare("SELECT value FROM meta WHERE key = 'last_ok'").first();
  return row ? n(row.value) : null;
}

// Per-side thresholds, e.g. {ask: 5000, bid: 10000}. SQL helper picks by side.
const THR = "(CASE side WHEN 'ask' THEN ? ELSE ? END)";

// Effective fill = the larger of what the order-update feed implies and what the
// trades table says this order made as a maker. Two independent signals, so a
// fill missed by one is still caught by the other.
const ORDERS_WITH_FILLS = `
  WITH tv AS (
    SELECT maker_order_id AS oid, SUM(base_volume) AS vol
      FROM trades WHERE maker_order_id != '' GROUP BY maker_order_id
  ),
  o AS (
    SELECT orders.*,
           MAX(orders.filled_quantity, MIN(orders.original_quantity, COALESCE(tv.vol, 0))) AS fill_eff
      FROM orders LEFT JOIN tv ON tv.oid = orders.order_id
  )`;

async function trackingSince(env) {
  const row = await env.DB.prepare("SELECT MIN(ts) AS t FROM order_events").first();
  return row && row.t ? n(row.t) : null;
}

/** Wall levels currently resting on the book, joined to what we've individually seen. */
export async function openWalls(env, { threshold, now = Date.now() }) {
  const book = await readBook(env);
  if (!book) return [];

  const levels = [
    ...book.asks.filter((l) => l.quantity >= threshold.ask).map((l) => ({ ...l, side: "ask" })),
    ...book.bids.filter((l) => l.quantity >= threshold.bid).map((l) => ({ ...l, side: "bid" })),
  ];
  if (!levels.length) return [];

  // NOTE: bind numbers, not decimal strings — SQLite orders REAL before TEXT,
  // so a string bind silently never matches.
  const prices = [...new Set(levels.map((l) => Number(l.price.toFixed(8))))];
  const placeholders = prices.map(() => "?").join(",");
  const { results } = await env.DB.prepare(
    `SELECT side, ROUND(last_price, 8) AS price_key,
            COUNT(*) AS active_orders,
            SUM(remaining_quantity) AS open_qty,
            MIN(first_seen) AS oldest
       FROM orders
      WHERE status = 'Active'
        AND ROUND(last_price, 8) IN (${placeholders})
      GROUP BY side, price_key`
  )
    .bind(...prices)
    .all();

  const coverage = new Map(
    (results || []).map((r) => [`${r.side}|${Number(r.price_key).toFixed(8)}`, r])
  );
  const since = await trackingSince(env);

  return levels
    .map((l) => {
      const c = coverage.get(`${l.side}|${l.price.toFixed(8)}`);
      const trackedQty = n(c?.open_qty, 0);
      const tracked = n(c?.active_orders, 0) > 0;
      return {
        side: l.side,
        price: l.price,
        bookQuantity: l.quantity,
        trackedOrders: n(c?.active_orders, 0),
        trackedQuantity: trackedQty,
        coveragePct: l.quantity > 0 ? Math.min(100, Math.round((trackedQty / l.quantity) * 100)) : 0,
        oldestActiveAt: c?.oldest ?? null,
        // nothing tracked here: either it was resting before Yeti started watching,
        // or it is brand new. Say so instead of leaving the card blank.
        untracked: tracked ? null : "unseen",
        trackingSince: since,
      };
    })
    .sort((a, b) => b.bookQuantity - a.bookQuantity);
}

/**
 * Completed wall-sized orders inside the rolling window, grouped by the price
 * frozen at completion and ranked by volume (not recency), so the list covers the
 * whole window instead of the last minute of churn.
 *
 * Qualification is PER ORDER (>= side threshold) and the buckets use exactly the
 * same rules as summary(), so the totals below reconcile with the headline.
 */
export async function wallHistory(env, { threshold, windowMs, now = Date.now(), limit = 40 }) {
  const minRest = n(env.MIN_REST_MS, 10000);
  const where = `status IN ('Canceled', 'Filled')
        AND completed_at >= ?
        AND original_quantity >= ${THR}`;
  const buckets = `
            SUM(original_quantity) AS total_qty,
            SUM(fill_eff)          AS filled_qty,
            SUM(CASE WHEN status = 'Canceled' AND fill_eff > 0
                     THEN original_quantity - fill_eff ELSE 0 END) AS cx_partial,
            SUM(CASE WHEN status = 'Canceled' AND fill_eff = 0 AND full_life = 1 AND saw_active = 1
                      AND (completed_at - first_seen) >= ?
                     THEN original_quantity ELSE 0 END) AS cx_no_fill,
            SUM(CASE WHEN status = 'Canceled' AND fill_eff = 0 AND full_life = 1 AND saw_active = 1
                      AND (completed_at - first_seen) < ?
                     THEN original_quantity ELSE 0 END) AS cx_fast,
            SUM(CASE WHEN status = 'Canceled' AND fill_eff = 0 AND (full_life = 0 OR saw_active = 0)
                     THEN original_quantity ELSE 0 END) AS cx_unverified`;
  const since = now - windowMs;

  const { results } = await env.DB.prepare(
    `${ORDERS_WITH_FILLS}
     SELECT side,
            COALESCE(cancel_price, last_price) AS price,
            COUNT(*)     AS orders_observed,
            MAX(original_quantity) AS max_order,
            ${buckets},
            MAX(completed_at) AS last_change,
            MIN(completed_at) AS first_change,
            COUNT(*) OVER () AS total_levels
       FROM o
      WHERE ${where}
      GROUP BY side, COALESCE(cancel_price, last_price)
      ORDER BY total_qty DESC
      LIMIT ?`
  )
    .bind(minRest, minRest, since, threshold.ask, threshold.bid, limit)
    .all();

  // totals over ALL qualifying orders (not just the rows shown), so they can be
  // compared directly with /api/summary
  const t = await env.DB.prepare(
    `${ORDERS_WITH_FILLS}
     SELECT COUNT(*) AS orders, ${buckets}
       FROM o
      WHERE ${where}`
  )
    .bind(minRest, minRest, since, threshold.ask, threshold.bid)
    .first();

  const rows = (results || []).map((r) => ({
    side: r.side,
    price: n(r.price),
    ordersObserved: n(r.orders_observed),
    totalQuantity: n(r.total_qty),
    largestOrder: n(r.max_order),
    filledQuantity: n(r.filled_qty),
    cancelledPartial: n(r.cx_partial),
    cancelledNoFill: n(r.cx_no_fill),
    cancelledFast: n(r.cx_fast),
    cancelledUnverified: n(r.cx_unverified),
    lastChange: n(r.last_change),
    firstChange: n(r.first_change),
  }));

  return {
    rows,
    totalLevels: results && results.length ? n(results[0].total_levels) : 0,
    spanMs: rows.length
      ? Math.max(...rows.map((r) => r.lastChange)) - Math.min(...rows.map((r) => r.firstChange))
      : 0,
    totals: {
      orders: n(t?.orders),
      totalQuantity: n(t?.total_qty),
      filledQuantity: n(t?.filled_qty),
      cancelledNoFill: n(t?.cx_no_fill),
      cancelledFast: n(t?.cx_fast),
      cancelledPartial: n(t?.cx_partial),
      cancelledUnverified: n(t?.cx_unverified),
    },
  };
}

export async function summary(env, { threshold, windowMs, now = Date.now() }) {
  const book = await readBook(env);
  const bestAsk = book?.asks?.[0]?.price ?? null;
  const bestBid = book?.bids?.[0]?.price ?? null;
  const minRest = n(env.MIN_REST_MS, 10000);
  const sustained = n(env.SUSTAINED_MS, 60000);

  const totals = await env.DB.prepare(
    `${ORDERS_WITH_FILLS}
     SELECT
       -- only orders watched from birth AND seen resting can be called a bluff;
       -- everything else is "unverified".
       SUM(CASE WHEN status = 'Canceled' AND fill_eff = 0
                 AND full_life = 1 AND saw_active = 1
                 AND (completed_at - first_seen) >= ?
                THEN original_quantity ELSE 0 END) AS cx_no_fill,
       COUNT(CASE WHEN status = 'Canceled' AND fill_eff = 0
                 AND full_life = 1 AND saw_active = 1
                 AND (completed_at - first_seen) >= ? THEN 1 END) AS cx_no_fill_orders,
       -- same, but only orders that rested a long time: strips out market-maker
       -- requoting, where one order is replaced every few seconds
       SUM(CASE WHEN status = 'Canceled' AND fill_eff = 0
                 AND full_life = 1 AND saw_active = 1
                 AND (completed_at - first_seen) >= ?
                THEN original_quantity ELSE 0 END) AS cx_no_fill_sustained,
       COUNT(CASE WHEN status = 'Canceled' AND fill_eff = 0
                 AND full_life = 1 AND saw_active = 1
                 AND (completed_at - first_seen) >= ? THEN 1 END) AS cx_no_fill_sustained_orders,
       SUM(CASE WHEN status = 'Canceled' AND fill_eff > 0
                THEN original_quantity - fill_eff ELSE 0 END) AS cx_partial,
       SUM(CASE WHEN status = 'Canceled' AND fill_eff > 0
                THEN fill_eff ELSE 0 END) AS filled_before_cancel,
       SUM(CASE WHEN status = 'Canceled' AND fill_eff = 0
                 AND (full_life = 0 OR saw_active = 0)
                THEN original_quantity ELSE 0 END) AS cx_unverified,
       COUNT(CASE WHEN status = 'Canceled' AND fill_eff = 0
                 AND (full_life = 0 OR saw_active = 0) THEN 1 END) AS cx_unverified_orders,
       SUM(CASE WHEN status = 'Canceled' AND fill_eff = 0 AND full_life = 1 AND saw_active = 1
                 AND (completed_at - first_seen) < ?
                THEN original_quantity ELSE 0 END) AS cx_fast,
       COUNT(CASE WHEN status = 'Canceled' THEN 1 END) AS cancels_total_orders,
       COUNT(*) AS completed
     FROM o
    WHERE status IN ('Canceled', 'Filled')
      AND completed_at >= ?
      AND original_quantity >= ${THR.replace("side", "o.side")}`
  )
    .bind(minRest, minRest, sustained, sustained, minRest, now - windowMs, threshold.ask, threshold.bid)
    .first();

  const walls = await openWalls(env, { threshold, now });
  const ok = await lastOk(env);

  return {
    pool: env.POOL || "SUI_USDC",
    asOf: book?.fetchedAt ?? null,
    lastIngestOkAt: ok,
    staleMs: ok ? now - ok : null,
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
    openWalls: walls.length,
    completedWalls: n(totals?.completed, 0),
    cancelledNoFill: n(totals?.cx_no_fill, 0),
    cancelledNoFillOrders: n(totals?.cx_no_fill_orders, 0),
    cancelledNoFillSustained: n(totals?.cx_no_fill_sustained, 0),
    cancelledNoFillSustainedOrders: n(totals?.cx_no_fill_sustained_orders, 0),
    cancelledPartial: n(totals?.cx_partial, 0),
    filledBeforeCancel: n(totals?.filled_before_cancel, 0),
    // cancelled with nothing filled, but we didn't witness the full life
    cancelledUnverified: n(totals?.cx_unverified, 0),
    // order counts, so "0 unverified" can be told apart from "bucket not filling":
    // if cancelOrders > 0 and unverifiedOrders = 0, every wall-sized cancel in the
    // window was watched from placement.
    cancelledUnverifiedOrders: n(totals?.cx_unverified_orders, 0),
    cancelOrders: n(totals?.cancels_total_orders, 0),
    // cancelled with no fill but gone in under minRestMs: not counted as a bluff
    cancelledFast: n(totals?.cx_fast, 0),
    serverNow: now,
  };
}

/**
 * Is fill detection real or weak? Compares the two independent fill signals over
 * the window: fills implied by the order-update feed vs maker volume in trades.
 */
export async function fillAudit(env, { windowMs, now = Date.now() }) {
  const since = now - windowMs;
  const row = await env.DB.prepare(
    `WITH tv AS (
       SELECT maker_order_id AS oid, SUM(base_volume) AS vol
         FROM trades WHERE maker_order_id != '' AND ts >= ? GROUP BY maker_order_id
     )
     SELECT
       COUNT(*)                                                        AS orders,
       SUM(orders.filled_quantity)                                     AS derived_filled,
       SUM(COALESCE(tv.vol, 0))                                        AS trade_filled,
       SUM(CASE WHEN orders.filled_quantity = 0 AND COALESCE(tv.vol,0) > 0 THEN 1 ELSE 0 END)
                                                                       AS fills_missed_by_feed,
       SUM(CASE WHEN orders.filled_quantity > 0 AND COALESCE(tv.vol,0) = 0 THEN 1 ELSE 0 END)
                                                                       AS fills_missed_by_trades,
       SUM(CASE WHEN orders.filled_quantity = 0 AND COALESCE(tv.vol,0) > 0
                THEN tv.vol ELSE 0 END)                                AS volume_missed_by_feed
      FROM orders LEFT JOIN tv ON tv.oid = orders.order_id
     WHERE orders.status IN ('Canceled','Filled') AND orders.completed_at >= ?`
  )
    .bind(since, since)
    .first();

  const tr = await env.DB.prepare(
    `SELECT COUNT(*) AS trades, SUM(base_volume) AS volume,
            SUM(CASE WHEN maker_order_id != '' AND maker_order_id NOT IN (SELECT order_id FROM orders)
                     THEN base_volume ELSE 0 END) AS volume_untracked_maker
       FROM trades WHERE ts >= ?`
  )
    .bind(since)
    .first();

  return {
    windowMs,
    completedOrders: n(row?.orders),
    derivedFilled: n(row?.derived_filled),
    tradeFilled: n(row?.trade_filled),
    ordersWithFillMissedByFeed: n(row?.fills_missed_by_feed),
    volumeMissedByFeed: n(row?.volume_missed_by_feed),
    ordersWithFillMissedByTrades: n(row?.fills_missed_by_trades),
    trades: n(tr?.trades),
    tradeVolume: n(tr?.volume),
    tradeVolumeFromUntrackedMakers: n(tr?.volume_untracked_maker),
  };
}
