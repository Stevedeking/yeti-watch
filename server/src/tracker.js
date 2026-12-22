// Yeti Watch — the tracker.
//
// WHY THIS LIVES IN MEMORY, NOT IN D1
// The old design stored every event and every order in D1. Each row also updates
// the table's indexes, so one order event cost 8–10 "rows written". At ~300 events
// a minute that is 2–4 thousand writes a minute: the free plan's 100,000/day was
// gone in about 40 minutes. Paid plans pay for the overage.
//
// Now the Durable Object keeps orders / trades / event keys in memory, and D1 only
// ever receives ONE small row per tick (the finished snapshot) — about 17,000
// writes a day at a 5s tick, however busy the market is.
//
// What memory loses: if the object restarts it re-reads the last 30 minutes from
// the indexer (a few ticks). Orders that were already resting before that window
// can't be re-verified, so once a minute the still-open wall-sized orders are saved
// to Durable Object storage and restored on restart.

import { applyUpdate, eventKey, fetchWindow, getJson, n, normTs } from "./ingest.js";
import { buildSnapshot, parseBook } from "./aggregate.js";

const SLICE_MS = 6 * 60 * 1000;   // backfill in slices so one tick never has to do it all
const MAX_EVENTS = 6000;          // hard cap per tick; the cursor stops at the last one applied
const OVERLAP_MS = 15000;         // re-read a little to catch late-arriving events
const KEY_KEEP_MS = 120000;       // how long we remember an event key (>> overlap)
const PERSIST_MIN_QTY = 2500;     // only restore-worthy orders are saved across restarts
const PERSIST_MAX_ORDERS = 800;

export class Tracker {
  constructor(env) {
    this.env = env;
    this.orders = new Map();      // order_id -> lifecycle record (see applyUpdate)
    this.eventKeys = new Map();   // event_key -> ts, so overlap re-reads are free
    this.trades = new Map();      // trade_id -> {maker, taker, price, vol, ts}
    this.rawBook = null;
    this.bookFetchedAt = null;
    this.cursor = null;
    this.trackingSince = null;
    this.openKeys = new Set();     // wall levels currently open (hysteresis memory)
    this.lastOkAt = null;
    this.ticks = 0;
  }

  get cfg() {
    const e = this.env;
    return {
      pool: e.POOL || "SUI_USDC",
      windowMs: n(e.WINDOW_MS, 1800000),
      minRest: n(e.MIN_REST_MS, 10000),
      sustained: n(e.SUSTAINED_MS, 60000),
      minTrack: n(e.MIN_TRACK, 25),
      threshold: {
        ask: n(e.WALL_THRESHOLD_ASK, 5000),
        bid: n(e.WALL_THRESHOLD_BID, n(e.WALL_THRESHOLD, 10000)),
      },
    };
  }

  /** Open, wall-sized orders worth keeping across a restart. */
  persistable() {
    const keep = [...this.orders.values()]
      .filter((o) => o.status === "Active" && o.original_quantity >= PERSIST_MIN_QTY)
      .sort((a, b) => b.original_quantity - a.original_quantity)
      .slice(0, PERSIST_MAX_ORDERS);
    return { savedAt: Date.now(), orders: keep };
  }

  restore(saved) {
    if (!saved || !Array.isArray(saved.orders)) return 0;
    for (const o of saved.orders) this.orders.set(o.order_id, o);
    return saved.orders.length;
  }

  async tick(now = Date.now()) {
    const env = this.env;
    const { pool, windowMs, minTrack } = this.cfg;

    // first tick (or after a restart) backfills the whole reporting window
    const from =
      this.cursor === null ? now - windowMs : Math.max(now - windowMs, this.cursor - OVERLAP_MS);
    if (this.trackingSince === null) this.trackingSince = from;
    const to = Math.min(now, from + SLICE_MS);

    const stats = { from, to, events: 0, duplicates: 0, trades: 0, complete: true };

    // 1. order updates
    const updates = await fetchWindow(env, "order_updates", pool, from, to);
    stats.complete = updates.complete;

    const batchSeen = new Set();
    let events = updates.rows
      .filter((e) => e && e.order_id && e.status)
      .filter((e) => {
        const k = eventKey(e);
        if (batchSeen.has(k) || this.eventKeys.has(k)) {
          stats.duplicates++;
          return false;
        }
        batchSeen.add(k);
        return true;
      })
      .sort((a, b) => normTs(a.timestamp) - normTs(b.timestamp));

    let cursorTo = to;
    if (events.length > MAX_EVENTS) {
      events.length = MAX_EVENTS;
      cursorTo = normTs(events[events.length - 1].timestamp);
      stats.truncated = true;
    }

    for (const ev of events) {
      const id = String(ev.order_id);
      this.eventKeys.set(eventKey(ev), normTs(ev.timestamp));
      let order = this.orders.get(id) ?? null;
      if (!order && n(ev.original_quantity, 0) < minTrack) continue; // never seen + tiny
      this.orders.set(id, applyUpdate(order, ev));
    }
    stats.events = events.length;

    // 2. trades (second, independent fill signal)
    try {
      const t = await fetchWindow(env, "trades", pool, from, to);
      for (const x of t.rows) {
        if (!x || !x.trade_id || n(x.base_volume, 0) <= 0) continue;
        const id = String(x.trade_id);
        if (this.trades.has(id)) continue;
        this.trades.set(id, {
          maker: String(x.maker_order_id || ""),
          taker: String(x.taker_order_id || ""),
          price: n(x.price, 0),
          vol: n(x.base_volume, 0),
          ts: normTs(x.timestamp),
        });
        stats.trades++;
      }
      if (!t.complete) stats.complete = false;
    } catch (err) {
      console.warn("yeti: trades fetch failed", String(err));
    }

    // 3. book
    try {
      this.rawBook = await getJson(env, `/orderbook/${pool}?level=2&depth=100`);
      this.bookFetchedAt = Date.now();
    } catch (err) {
      console.warn("yeti: book snapshot failed", String(err));
    }

    // only advance the cursor on a complete pass, or we'd silently lose events
    if (stats.complete) this.cursor = cursorTo;

    this.prune(now);
    this.lastOkAt = Date.now();
    this.ticks++;
    stats.orders = this.orders.size;
    return stats;
  }

  prune(now) {
    const { windowMs } = this.cfg;
    const keyCutoff = (this.cursor ?? now) - KEY_KEEP_MS;
    for (const [k, ts] of this.eventKeys) if (ts < keyCutoff) this.eventKeys.delete(k);

    for (const [id, t] of this.trades) if (t.ts < now - windowMs * 2) this.trades.delete(id);

    for (const [id, o] of this.orders) {
      const age = now - o.last_updated;
      if (o.status === "Active" ? age > windowMs * 8 : age > windowMs * 2) this.orders.delete(id);
    }
  }

  snapshot(now = Date.now(), tick = null) {
    return buildSnapshot({
      orders: this.orders,
      trades: this.trades,
      book: parseBook(this.rawBook, this.bookFetchedAt),
      cfg: this.cfg,
      now,
      trackingSince: this.trackingSince,
      openKeys: this.openKeys,
      lastOkAt: this.lastOkAt,
      tick: { ...tick, ticks: this.ticks, ordersTracked: this.orders.size, tradesTracked: this.trades.size },
    });
  }
}
