// Yeti Watch — indexer ingestion
//
// Responsibilities:
//   1. pull order_updates/trades since the stored cursor
//   2. derive fills CORRECTLY (F-01: the indexer's `filled_quantity` is always 0.0,
//      the real signal is original_quantity - remaining_quantity)
//   3. freeze the price at completion so history buckets are honest (F-07)
//   4. snapshot the book so /api/walls can diff "on the book" vs "what we've seen"
//   5. advance the cursor only on a complete pass

const PAGE = 500;        // F-05: indexer honours limit > 100 (verified: limit=200..1000 return full windows)
const MAX_DEPTH = 6;
const FETCH_TIMEOUT = 15000;
// A backfill is done in slices so one run never has to fetch or write the whole
// window. Each run advances the cursor by at most SLICE_MS; steady state is one
// minute of data per run so this only matters on the first runs.
const SLICE_MS = 6 * 60 * 1000;
const MAX_EVENTS = 6000;        // hard cap per run; cursor stops at the last processed event
const ROWS_PER_STMT = 300;      // rows are passed as ONE json parameter, so there is no 100-variable limit
const STMTS_PER_BATCH = 40;
const PRUNE_EVERY_MS = 60 * 1000;
let lastPruneAt = 0;           // per-isolate; pruning is cheap but pointless every 5s

const n = (v, d = 0) => {
  const r = Number(v);
  return Number.isFinite(r) ? r : d;
};

// explicit unit detection instead of the old >1e11/>1e14 heuristic (F-10)
export function normTs(v) {
  const r = Number(v);
  if (!Number.isFinite(r)) return Date.now();
  if (r < 1e11) return r * 1e3;   // seconds
  if (r > 1e14) return r / 1e3;   // microseconds
  return r;                        // milliseconds
}

const normStatus = (s) => {
  const v = String(s || "").toLowerCase();
  if (["canceled", "cancelled"].includes(v)) return "Canceled";
  if (["filled", "fully_filled"].includes(v)) return "Filled";
  if (["placed", "modified", "active"].includes(v)) return "Active";
  return "Unknown";
};

export const sideOf = (t) => (String(t).toLowerCase() === "sell" ? "ask" : "bid");

async function getJson(env, path) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT);
  try {
    const res = await fetch(`${env.INDEXER}${path}`, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`indexer ${res.status} ${path}`);
    const body = await res.json();
    return Array.isArray(body?.value) ? body.value : body;
  } finally {
    clearTimeout(timer);
  }
}

// Fetch [from,to] fully, bisecting only when a page comes back completely full.
async function fetchWindow(env, kind, pool, from, to, depth = 0) {
  const qs = new URLSearchParams({
    start_time: String(Math.floor(from / 1000)),
    end_time: String(Math.floor(to / 1000)),
    limit: String(PAGE),
  });
  const rows = await getJson(env, `/${kind}/${pool}?${qs}`);
  if (!Array.isArray(rows)) throw new Error(`unexpected ${kind} payload`);
  if (rows.length < PAGE) return { rows, complete: true };

  if (to - from <= 1000 || depth >= MAX_DEPTH) {
    console.warn(`yeti: ${kind} window saturated`, { from, to, depth });
    return { rows, complete: false, saturated: true };
  }

  const mid = Math.floor((from + to) / 2);
  const [a, b] = await Promise.all([
    fetchWindow(env, kind, pool, from, mid, depth + 1),
    fetchWindow(env, kind, pool, mid + 1, to, depth + 1),
  ]);
  return {
    rows: [...a.rows, ...b.rows],
    complete: a.complete && b.complete,
    saturated: Boolean(a.saturated || b.saturated),
  };
}

const eventKey = (e) =>
  [
    e.event_digest || e.digest || "",
    e.order_id,
    e.status,
    e.timestamp,
    e.original_quantity ?? "",
    e.remaining_quantity ?? "",
    e.price ?? "",
  ].join("|");

const r8 = (v) => Math.round(Number(v) * 1e8) / 1e8;

// ── apply one order_update onto an in-memory order ───────────────────────────
//
// Data model notes (verified against the live feed):
//   • `filled_quantity` is 0.0 on every row            → unusable (F-01)
//   • `original_quantity` is the quantity AT THIS EVENT, not the lifetime
//     original: on a Modified row it equals the *previous* remaining.
//     e.g. 8165.9/7877 → 7877/2706.5 → 2706.5/2706.5 (Placed→Modified→Canceled)
//   ⇒ the lifetime original is the FIRST value we ever see for the order, and
//     lifetime filled = first_original − current_remaining.
//   The original client code overwrote originalQuantity on every update, which
//   made "Total order quantity" undercount every partially-filled wall.
export function applyUpdate(order, ev) {
  const price = n(ev.price, 0);
  const orig = n(ev.original_quantity, 0);
  const hasRem = Number.isFinite(Number(ev.remaining_quantity));
  const rem = hasRem ? Number(ev.remaining_quantity) : order?.remaining_quantity ?? orig;
  const status = normStatus(ev.status);
  const ts = normTs(ev.timestamp);

  if (!order) {
    // F-01: the "no fill" claim is only defensible for orders we watched from
    // birth. `full_life` records whether the first event we saw was the Placed.
    // Must be an actual Placed event. A Modified row with orig == rem (a re-price
    // or resize with no fill) is NOT birth: the order was placed earlier, and
    // calling it born overstated "cancelled, no fill".
    const rawPlaced = String(ev.status || "").toLowerCase() === "placed";
    const born = rawPlaced && r8(orig) === r8(rem);
    order = {
      order_id: String(ev.order_id),
      side: sideOf(ev.type),
      first_price: price,
      last_price: price,
      cancel_price: null,
      original_quantity: orig,     // lifetime original — never overwritten below
      filled_quantity: 0,
      remaining_quantity: rem,
      status: "Active",
      first_seen: ts,
      last_updated: ts,
      completed_at: null,
      saw_active: status === "Active" ? 1 : 0,
      full_life: born ? 1 : 0,
    };
  }

  if (ts < order.last_updated) return order;      // out-of-order / stale replay

  if (price > 0) order.last_price = price;
  if (status === "Active") order.saw_active = 1;

  // ── F-01 ──────────────────────────────────────────────────────────────────
  // filled = lifetime original − what is still resting. Monotonic, because
  // remaining only ever shrinks for a given order id.
  order.remaining_quantity = rem;
  order.filled_quantity = Math.min(
    order.original_quantity,
    Math.max(0, r8(order.original_quantity - rem))
  );

  // secondary signal, in case the feed starts populating it properly
  const reported = n(ev.filled_quantity, 0);
  if (reported > 0) {
    order.filled_quantity = Math.min(
      order.original_quantity,
      Math.max(order.filled_quantity, reported)
    );
  }

  order.last_updated = ts;

  if (status === "Canceled" || status === "Filled") {
    const complete = order.filled_quantity >= order.original_quantity * 0.999;
    order.status = status === "Filled" || complete ? "Filled" : "Canceled";
    order.completed_at = ts;
    // ── F-07 ────────────────────────────────────────────────────────────────
    // freeze the price NOW. A later repricing must not move this order's
    // history to a different bucket.
    order.cancel_price = price > 0 ? price : order.last_price;
    if (order.status === "Filled") order.remaining_quantity = 0;
  } else if (status === "Active") {
    order.status = "Active";
    order.completed_at = null;
    order.cancel_price = null;
  }
  return order;
}

const UPSERT_ORDER = `
INSERT INTO orders (order_id, side, first_price, last_price, cancel_price,
  original_quantity, filled_quantity, remaining_quantity, status,
  first_seen, last_updated, completed_at, saw_active, full_life)
VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
ON CONFLICT(order_id) DO UPDATE SET
  last_price          = excluded.last_price,
  cancel_price        = excluded.cancel_price,
  filled_quantity     = MAX(orders.filled_quantity, excluded.filled_quantity),
  remaining_quantity  = excluded.remaining_quantity,
  status              = excluded.status,
  last_updated        = MAX(orders.last_updated, excluded.last_updated),
  completed_at        = excluded.completed_at,
  saw_active          = MAX(orders.saw_active, excluded.saw_active),
  full_life           = orders.full_life
WHERE excluded.last_updated >= orders.last_updated`;

const INSERT_EVENT = `
INSERT OR IGNORE INTO order_events
  (event_key, order_id, side, price, original_quantity, remaining_quantity,
   filled_quantity, status, ts, ingested_at)
VALUES (?,?,?,?,?,?,?,?,?,?)`;

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

// ── main ingest pass ─────────────────────────────────────────────────────────
export async function ingest(env, { now = Date.now() } = {}) {
  const db = env.DB;
  const pool = env.POOL || "SUI_USDC";
  const minTrack = n(env.MIN_TRACK, 25);
  const windowMs = n(env.WINDOW_MS, 1800000);

  const cursorRow = await db
    .prepare("SELECT value FROM meta WHERE key = 'cursor'")
    .first();
  const storedCursor = cursorRow ? Number(cursorRow.value) : null;

  // F-02: first run backfills the whole reporting window instead of 120s
  const from = storedCursor === null
    ? now - windowMs
    : Math.max(now - windowMs, storedCursor - 15000);
  const to = Math.min(now, from + SLICE_MS);

  const stats = { from, to, events: 0, orders: 0, trades: 0, complete: true };

  // 1. order updates
  const updates = await fetchWindow(env, "order_updates", pool, from, to);
  stats.complete = updates.complete;

  // dedupe on event_key, then sort oldest-first
  const seen = new Set();
  let events = updates.rows
    .filter((e) => e && e.order_id && e.status)
    .filter((e) => {
      const k = eventKey(e);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .sort((a, b) => normTs(a.timestamp) - normTs(b.timestamp));

  // Each pass re-reads ~15s of overlap (late-arriving events). At a 5s tick that is
  // the same events 3-4 times, and re-applying them rewrote every touched order row.
  // Drop events already stored so only genuinely new events cost any writes.
  if (events.length) {
    const existing = new Set();
    for (const part of chunk(events.map(eventKey), 1500)) {
      const { results } = await db
        .prepare("SELECT event_key FROM order_events WHERE event_key IN (SELECT value FROM json_each(?))")
        .bind(JSON.stringify(part))
        .all();
      for (const r of results || []) existing.add(r.event_key);
    }
    stats.duplicates = existing.size;
    events = events.filter((e) => !existing.has(eventKey(e)));
  }

  // cap work per run; if capped, the cursor stops at the last event we processed
  let cursorTo = to;
  if (events.length > MAX_EVENTS) {
    events.length = MAX_EVENTS;
    cursorTo = normTs(events[events.length - 1].timestamp);
    stats.truncated = true;
  }

  // hydrate current state for the affected ids (so fills stay monotonic across passes)
  const ids = [...new Set(events.map((e) => String(e.order_id)))];
  const known = new Map();
  for (const part of chunk(ids, 2000)) {
    const { results } = await db
      .prepare("SELECT * FROM orders WHERE order_id IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify(part))
      .all();
    for (const row of results || []) known.set(row.order_id, row);
  }

  const touched = new Map();
  for (const ev of events) {
    const id = String(ev.order_id);
    let order = touched.get(id) ?? known.get(id) ?? null;
    if (!order && n(ev.original_quantity, 0) < minTrack) continue; // never seen + tiny → skip
    order = applyUpdate(order ?? null, ev);
    touched.set(id, order);
  }

  // 2. trades (enrichment — fills no longer depend on these)
  let trades = [];
  try {
    const t = await fetchWindow(env, "trades", pool, from, to);
    trades = t.rows.filter((x) => x && x.trade_id && n(x.base_volume, 0) > 0);
    if (!t.complete) stats.complete = false;
  } catch (err) {
    console.warn("yeti: trades fetch failed", String(err));
  }

  // 3. book snapshot
  let book = null;
  try {
    book = await getJson(env, `/orderbook/${pool}?level=2&depth=100`);
  } catch (err) {
    console.warn("yeti: book snapshot failed", String(err));
  }

  // 4. persist
  // Rows go in as JSON arrays through json_each(?), so each statement carries ONE
  // bound parameter regardless of row count. (One statement per row meant ~12,000
  // statements in a single batch on first run — over D1's limits, so the job threw
  // every minute and never advanced its cursor.)
  const nowMs = Date.now();
  const stmts = [];

  const bulk = (sql, rows) => {
    for (const part of chunk(rows, ROWS_PER_STMT)) {
      stmts.push(db.prepare(sql).bind(JSON.stringify(part)));
    }
  };

  bulk(
    `INSERT OR IGNORE INTO order_events
       (event_key, order_id, side, price, original_quantity, remaining_quantity,
        filled_quantity, status, ts, ingested_at)
     SELECT json_extract(value,'$[0]'), json_extract(value,'$[1]'), json_extract(value,'$[2]'),
            json_extract(value,'$[3]'), json_extract(value,'$[4]'), json_extract(value,'$[5]'),
            json_extract(value,'$[6]'), json_extract(value,'$[7]'), json_extract(value,'$[8]'),
            json_extract(value,'$[9]')
       FROM json_each(?)`,
    events.map((ev) => [
      eventKey(ev),
      String(ev.order_id),
      sideOf(ev.type),
      n(ev.price, 0),
      n(ev.original_quantity, 0),
      Number.isFinite(Number(ev.remaining_quantity)) ? Number(ev.remaining_quantity) : null,
      n(ev.filled_quantity, 0),
      normStatus(ev.status),
      normTs(ev.timestamp),
      nowMs,
    ])
  );

  bulk(
    `INSERT INTO orders (order_id, side, first_price, last_price, cancel_price,
       original_quantity, filled_quantity, remaining_quantity, status,
       first_seen, last_updated, completed_at, saw_active, full_life)
     SELECT json_extract(value,'$[0]'), json_extract(value,'$[1]'), json_extract(value,'$[2]'),
            json_extract(value,'$[3]'), json_extract(value,'$[4]'), json_extract(value,'$[5]'),
            json_extract(value,'$[6]'), json_extract(value,'$[7]'), json_extract(value,'$[8]'),
            json_extract(value,'$[9]'), json_extract(value,'$[10]'), json_extract(value,'$[11]'),
            json_extract(value,'$[12]'), json_extract(value,'$[13]')
       FROM json_each(?) WHERE true
     ON CONFLICT(order_id) DO UPDATE SET
       last_price          = excluded.last_price,
       cancel_price        = excluded.cancel_price,
       filled_quantity     = MAX(orders.filled_quantity, excluded.filled_quantity),
       remaining_quantity  = excluded.remaining_quantity,
       status              = excluded.status,
       last_updated        = MAX(orders.last_updated, excluded.last_updated),
       completed_at        = excluded.completed_at,
       saw_active          = MAX(orders.saw_active, excluded.saw_active),
       full_life           = orders.full_life
     WHERE excluded.last_updated >= orders.last_updated`,
    [...touched.values()].map((o) => [
      o.order_id,
      o.side,
      o.first_price,
      o.last_price,
      o.cancel_price,
      o.original_quantity,
      o.filled_quantity,
      o.remaining_quantity,
      o.status,
      o.first_seen,
      o.last_updated,
      o.completed_at,
      o.saw_active ?? 0,
      o.full_life ?? 0,
    ])
  );

  bulk(
    `INSERT OR IGNORE INTO trades (trade_id, maker_order_id, taker_order_id, price, base_volume, ts)
     SELECT json_extract(value,'$[0]'), json_extract(value,'$[1]'), json_extract(value,'$[2]'),
            json_extract(value,'$[3]'), json_extract(value,'$[4]'), json_extract(value,'$[5]')
       FROM json_each(?)`,
    trades.map((t) => [
      String(t.trade_id),
      String(t.maker_order_id || ""),
      String(t.taker_order_id || ""),
      n(t.price, 0),
      n(t.base_volume, 0),
      normTs(t.timestamp),
    ])
  );

  const metaSet = (k, v) =>
    db
      .prepare(
        `INSERT INTO meta (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      )
      .bind(k, v);

  if (book) stmts.push(metaSet("book", JSON.stringify({ ...book, fetchedAt: nowMs })));

  // only advance the cursor on a complete pass — otherwise we'd silently lose rows
  if (stats.complete) stmts.push(metaSet("cursor", String(cursorTo)));
  stmts.push(metaSet("last_ok", String(nowMs)));

  for (const part of chunk(stmts, STMTS_PER_BATCH)) {
    await db.batch(part);
  }

  stats.events = events.length;
  stats.orders = touched.size;
  stats.trades = trades.length;

  // 5. prune (at most once a minute, however often we tick)
  if (nowMs - lastPruneAt >= PRUNE_EVERY_MS) {
    lastPruneAt = nowMs;
    await db.batch([
    db.prepare("DELETE FROM order_events WHERE ts < ?").bind(now - windowMs * 4),
    db.prepare("DELETE FROM trades WHERE ts < ?").bind(now - windowMs * 4),
    db.prepare("DELETE FROM orders WHERE status != 'Active' AND last_updated < ?").bind(now - windowMs * 8),
    ]);
  }

  return stats;
}
