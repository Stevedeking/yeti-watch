// Yeti Watch — indexer feed helpers shared by the tracker.
//
//   • fetchWindow / getJson: pull order_updates / trades / orderbook
//   • applyUpdate: derive fills CORRECTLY (F-01: the indexer's `filled_quantity`
//     is always 0.0; the real signal is original_quantity - remaining_quantity)
//     and freeze the price at completion so history buckets are honest (F-07)
//
// The tracking state itself lives in tracker.js (Durable Object memory). This file
// no longer touches D1 — see the note there for why.

const PAGE = 500;        // F-05: indexer honours limit > 100 (verified: limit=200..1000 return full windows)
const MAX_DEPTH = 6;
const FETCH_TIMEOUT = 15000;

export const n = (v, d = 0) => {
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

export async function getJson(env, path) {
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
export async function fetchWindow(env, kind, pool, from, to, depth = 0) {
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

export const eventKey = (e) =>
  [
    e.event_digest || e.digest || "",
    e.order_id,
    e.status,
    e.timestamp,
    e.original_quantity ?? "",
    e.remaining_quantity ?? "",
    e.price ?? "",
  ].join("|");

export const r8 = (v) => Math.round(Number(v) * 1e8) / 1e8;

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
