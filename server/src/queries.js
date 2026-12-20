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

/** Wall levels currently resting on the book, joined to what we've individually seen. */
export async function openWalls(env, { threshold, windowMs, now = Date.now() }) {
  const book = await readBook(env);
  if (!book) return [];

  const levels = [
    ...book.asks.filter((l) => l.quantity >= threshold).map((l) => ({ ...l, side: "ask" })),
    ...book.bids.filter((l) => l.quantity >= threshold).map((l) => ({ ...l, side: "bid" })),
  ];
  if (!levels.length) return [];

  // one query for every tracked order still active at any of these prices.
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

  return levels
    .map((l) => {
      const c = coverage.get(`${l.side}|${l.price.toFixed(8)}`);
      const trackedQty = n(c?.open_qty, 0);
      return {
        side: l.side,
        price: l.price,
        bookQuantity: l.quantity,
        trackedOrders: n(c?.active_orders, 0),
        trackedQuantity: trackedQty,
        coveragePct: l.quantity > 0 ? Math.min(100, Math.round((trackedQty / l.quantity) * 100)) : 0,
        oldestActiveAt: c?.oldest ?? null,
      };
    })
    .sort((a, b) => b.bookQuantity - a.bookQuantity);
}

/** Completed wall buckets inside the rolling window, bucketed by the price frozen at completion. */
export async function wallHistory(env, { threshold, windowMs, now = Date.now() }) {
  const { results } = await env.DB.prepare(
    `SELECT side,
            cancel_price AS price,
            COUNT(*)     AS orders_observed,
            SUM(original_quantity) AS total_qty,
            SUM(filled_quantity)   AS filled_qty,
            SUM(CASE WHEN filled_quantity > 0
                     THEN original_quantity - filled_quantity ELSE 0 END) AS cx_partial,
            SUM(CASE WHEN filled_quantity = 0 AND full_life = 1 AND saw_active = 1
                     THEN original_quantity ELSE 0 END) AS cx_no_fill,
            SUM(CASE WHEN filled_quantity = 0 AND (full_life = 0 OR saw_active = 0)
                     THEN original_quantity ELSE 0 END) AS cx_unverified,
            SUM(remaining_quantity) AS rest_open,
            MAX(completed_at) AS last_change
       FROM orders
      WHERE status IN ('Canceled', 'Filled')
        AND completed_at >= ?
        AND cancel_price IS NOT NULL
      GROUP BY side, cancel_price
     HAVING SUM(original_quantity) >= ?
      ORDER BY last_change DESC
      LIMIT 30`
  )
    .bind(now - windowMs, threshold)
    .all();

  return (results || []).map((r) => ({
    side: r.side,
    price: n(r.price),
    ordersObserved: n(r.orders_observed),
    totalQuantity: n(r.total_qty),
    filledQuantity: n(r.filled_qty),
    cancelledPartial: n(r.cx_partial),
    cancelledNoFill: n(r.cx_no_fill),
    cancelledUnverified: n(r.cx_unverified),
    lastChange: n(r.last_change),
  }));
}

export async function summary(env, { threshold, windowMs, now = Date.now() }) {
  const book = await readBook(env);
  const bestAsk = book?.asks?.[0]?.price ?? null;
  const bestBid = book?.bids?.[0]?.price ?? null;

  const totals = await env.DB.prepare(
    `SELECT
       -- honest claim: only orders we watched from birth AND saw resting can be
       -- called a bluff. Everything else is reported as "unverified".
       SUM(CASE WHEN status = 'Canceled' AND filled_quantity = 0
                 AND full_life = 1 AND saw_active = 1
                 AND (completed_at - first_seen) >= ?
                THEN original_quantity ELSE 0 END) AS cx_no_fill,
       SUM(CASE WHEN status = 'Canceled' AND filled_quantity > 0
                THEN original_quantity - filled_quantity ELSE 0 END) AS cx_partial,
       SUM(CASE WHEN status = 'Canceled' AND filled_quantity > 0
                THEN filled_quantity ELSE 0 END) AS filled_before_cancel,
       SUM(CASE WHEN status = 'Canceled' AND filled_quantity = 0
                 AND (full_life = 0 OR saw_active = 0)
                THEN original_quantity ELSE 0 END) AS cx_unverified,
       COUNT(*) AS completed
     FROM orders
    WHERE status IN ('Canceled', 'Filled')
      AND completed_at >= ?
      AND original_quantity >= ?`
  )
    .bind(n(env.MIN_REST_MS, 10000), now - windowMs, threshold)
    .first();

  const walls = await openWalls(env, { threshold, windowMs, now });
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
    openWalls: walls.length,
    completedWalls: n(totals?.completed, 0),
    cancelledNoFill: n(totals?.cx_no_fill, 0),
    cancelledPartial: n(totals?.cx_partial, 0),
    filledBeforeCancel: n(totals?.filled_before_cancel, 0),
    // cancelled with nothing filled, but we didn't witness the full life —
    // shown separately rather than folded into the headline number
    cancelledUnverified: n(totals?.cx_unverified, 0),
  };
}
