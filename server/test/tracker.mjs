// node server/test/tracker.mjs
// Drives the real Ticker + Tracker + API against a fake indexer and a fake D1 that
// counts writes and can simulate the free-plan daily row-write limit.

import worker, { Ticker } from "../src/worker.js";

let failed = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (!ok) failed++;
};

// ── fake indexer ─────────────────────────────────────────────────────────────
const NOW = Date.now() - 6 * 60000;
const ID = (p, i) => p + String(i).padStart(24, "0");
const events = [];
for (let i = 0; i < 4000; i++) {
  const t0 = NOW - 1500000 + Math.floor((i / 4000) * 1450000);
  const q = i % 40 === 0 ? 20000 : 100 + (i % 500);
  const base = { order_id: ID("9", i), type: i % 2 ? "sell" : "buy", price: 0.58 + (i % 50) / 1000, original_quantity: q, remaining_quantity: q, filled_quantity: 0 };
  events.push({ ...base, status: "Placed", timestamp: t0, event_digest: "p" + i });
  events.push({ ...base, status: "Modified", timestamp: t0 + 5000, event_digest: "m" + i });
  if (i % 7) events.push({ ...base, status: "Canceled", timestamp: t0 + 15000, event_digest: "c" + i });
}
// market-maker churn: the same 20k bid replaced every 12s
for (let k = 0; k < 50; k++) {
  const t0 = NOW - 900000 + k * 12000;
  const b = { order_id: ID("7", k), type: "buy", price: 0.57, original_quantity: 20000, remaining_quantity: 20000, filled_quantity: 0 };
  events.push({ ...b, status: "Placed", timestamp: t0, event_digest: "cp" + k });
  events.push({ ...b, status: "Canceled", timestamp: t0 + 11500, event_digest: "cc" + k });
}
// one sustained bluff (rests 5 min)
const S = { order_id: ID("8", 1), type: "sell", price: 0.6, original_quantity: 30000, remaining_quantity: 30000, filled_quantity: 0 };
events.push({ ...S, status: "Placed", timestamp: NOW - 600000, event_digest: "sp" }, { ...S, status: "Canceled", timestamp: NOW - 300000, event_digest: "sc" });
// first seen as a Modified (placed before our window): must NOT count as watched-from-birth
const M = { order_id: ID("6", 1), type: "sell", price: 0.61, original_quantity: 25000, remaining_quantity: 25000, filled_quantity: 0 };
events.push({ ...M, status: "Modified", timestamp: NOW - 500000, event_digest: "mm" }, { ...M, status: "Canceled", timestamp: NOW - 400000, event_digest: "mc" });

// two resting bids at 0.5886 that add up to MORE than the book shows (stale-order case)
for (const [i, q] of [[1, 15000], [2, 15000]]) {
  events.push({ order_id: ID("5", i), type: "buy", price: 0.5886, original_quantity: q, remaining_quantity: q, filled_quantity: 0, status: "Placed", timestamp: NOW - 120000, event_digest: "x" + i });
}

// maker fills the order feed never reported
const trades = [];
for (let i = 0; i < 4000; i += 40) if ((i / 40) % 3 === 0) trades.push({ trade_id: "t" + i, maker_order_id: ID("9", i), taker_order_id: "x", price: 0.58, base_volume: 800, timestamp: NOW - 1500000 + Math.floor((i / 4000) * 1450000) + 8000 });

let indexerDown = false;
let hoverQty = 10500;   // a bid level hovering around the 10,000 threshold
globalThis.fetch = async (u) => {
  if (indexerDown) throw new Error("indexer down");
  const url = new URL(u);
  const a = +url.searchParams.get("start_time") * 1000, b = +url.searchParams.get("end_time") * 1000, lim = +url.searchParams.get("limit");
  let body = [];
  if (url.pathname.startsWith("/order_updates")) body = events.filter((e) => e.timestamp >= a && e.timestamp <= b).slice(0, lim);
  else if (url.pathname.startsWith("/trades")) body = trades.filter((t) => t.timestamp >= a && t.timestamp <= b);
  else if (url.pathname.startsWith("/orderbook")) body = { asks: [["0.59", "15000"], ["0.5905", "6823"], ["0.591", "300"]], bids: [["0.589", "12000"], ["0.5887", String(hoverQty)], ["0.5886", "12000"], ["0.5885", "200"]], timestamp: Date.now() };
  return new Response(JSON.stringify(body), { status: 200 });
};

// ── fake D1 (only what the Worker uses) + fake Durable Object state ─────────
const db = {
  meta: new Map(), writes: 0, reads: 0, limit: false,
  prepare(sql) {
    return {
      args: [],
      bind(...a) { this.args = a; return this; },
      async first() { db.reads++; const m = sql.match(/key = '(\w+)'/); return db.meta.has(m[1]) ? { value: db.meta.get(m[1]) } : null; },
      async run() {
        if (db.limit) throw new Error("D1_ERROR: D1 DB reached its daily row write limit");
        db.meta.set("snapshot", this.args[0]); db.writes++;
      },
    };
  },
};
const makeState = (store = new Map()) => {
  let alarm = null; const log = [];
  return { store, log,
    blockConcurrencyWhile: (fn) => fn(),
    storage: {
      get: async (k) => store.get(k), put: async (k, v) => { store.set(k, v); },
      getAlarm: async () => alarm, setAlarm: async (t) => { alarm = t; log.push(t); }, deleteAlarm: async () => { alarm = null; },
    },
  };
};
const env = { DB: db, POOL: "SUI_USDC", INDEXER: "https://x", TICK_MS: "5000", WALL_THRESHOLD_ASK: "5000", WALL_THRESHOLD_BID: "10000", MIN_REST_MS: "10000", SUSTAINED_MS: "60000", WINDOW_MS: "1800000", MIN_TRACK: "25", SNAPSHOT_TTL_MS: "0", RATE_BURST: "0" };

const state = makeState();
const ticker = new Ticker(state, env);
env.TICKER = { idFromName: () => "main", get: () => ({ fetch: (u) => ticker.fetch(new Request(u)) }) };
const api = async (p, opts) => { const r = await worker.fetch(new Request("https://t" + p, opts), env); return [r.status, await r.json()]; };

// 0. nothing yet
let [st] = await api("/api/summary");
check("no snapshot yet -> 503, not an empty 200", st === 503);

// 1. cron watchdog arms the ticker
await worker.scheduled({}, env, { waitUntil: (p) => (globalThis.__w = p) }); await globalThis.__w;
check("watchdog arms the ticker", state.log.length === 1);

// 2. run ticks; D1 should receive exactly one write per tick
const ticks = 8;
for (let i = 0; i < ticks; i++) await ticker.alarm();
check("one D1 write per tick", db.writes === ticks, `${db.writes} writes for ${ticks} ticks`);
check("every tick re-armed the alarm", state.log.length === ticks + 1);

const [, sum] = await api("/api/summary");
const [, walls] = await api("/api/walls");
const [, audit] = await api("/api/audit");
const [, health] = await api("/api/health");
check("health ok after ticking", health.ok === true && health.ageMs < 5000);
check("sell wall of 6,823 shows (5k ask threshold)", walls.open.some((w) => w.side === "ask" && w.bookQuantity === 6823));
check("thresholds are 5k ask / 10k bid", sum.threshold.ask === 5000 && sum.threshold.bid === 10000);
const H = walls.historyTotals;
check("summary reconciles with history totals",
  sum.cancelledNoFill === H.cancelledNoFill && sum.cancelledPartial === H.cancelledPartial &&
  sum.cancelledUnverified === H.cancelledUnverified && sum.cancelledFast === H.cancelledFast,
  `noFill ${sum.cancelledNoFill}`);
check("churn separated: sustained << headline", sum.cancelledNoFillSustained === 30000 && sum.cancelledNoFill > 1000000,
  `headline ${sum.cancelledNoFill}, sustained ${sum.cancelledNoFillSustained}`);
const mo = ticker.tracker.orders.get(ID("6", 1));
check("Modified-first order is NOT treated as watched-from-birth", mo && mo.full_life === 0 && sum.cancelledUnverifiedOrders >= 1,
  `full_life=${mo?.full_life}, ${sum.cancelledUnverifiedOrders} unverified orders`);
check("trade cross-check catches missed fills", sum.filledBeforeCancel > 0 && audit.ordersWithFillMissedByFeed > 0,
  `${sum.filledBeforeCancel} SUI, ${audit.ordersWithFillMissedByFeed} orders`);
check("history spans the window, ranked by volume", walls.historySpanMs > 600000 && walls.history[0].totalQuantity >= walls.history.at(-1).totalQuantity,
  `${Math.round(walls.historySpanMs / 60000)} min, ${walls.history.length}/${walls.historyLevels} levels`);

// 3. write amplification: an idle tick (no new events) is still one write, and no new events applied
const before = ticker.tracker.orders.size; const w0 = db.writes;
await ticker.alarm();
check("idle tick = 1 write, no order churn", db.writes === w0 + 1 && ticker.tracker.orders.size === before && ticker.lastTick.events === 0);

// 4. YOUR FAILURE: D1 hits its daily limit. Ticker must keep collecting and report why.
db.limit = true;
const frozen = db.meta.get("snapshot");
indexerDown = false;
for (let i = 0; i < 3; i++) await ticker.alarm();
check("ticker keeps ticking through a D1 limit", state.log.length >= ticks + 3);
check("snapshot is frozen while D1 refuses writes", db.meta.get("snapshot") === frozen);
// make the snapshot look old, as it would after a long outage
const old = JSON.parse(frozen); old.builtAt = Date.now() - 600000; db.meta.set("snapshot", JSON.stringify(old));
[st, ] = [0]; const [hs, h2] = await api("/api/health");
check("health goes 503 and says WHY", hs === 503 && h2.ok === false && /write limit/.test(h2.lastError?.message || ""), h2.lastError?.message?.slice(0, 50));
const [, sum2] = await api("/api/summary");
check("summary reports a growing staleMs", sum2.staleMs > 500000, `${Math.round(sum2.staleMs / 1000)}s`);

// 5. D1 recovers: the very next tick publishes everything collected meanwhile
db.limit = false;
await ticker.alarm();
const [, h3] = await api("/api/health");
check("recovers on the next tick", h3.ok === true && ticker.lastError === null);

// 6. indexer outage: tick fails, still re-arms, error is visible
indexerDown = true; const n0 = state.log.length; await ticker.alarm(); indexerDown = false;
check("indexer outage still re-arms", state.log.length === n0 + 1 && /indexer down/.test(ticker.lastError?.message || ""));
await ticker.alarm();

// 7. restart: a fresh object restores still-open wall orders from storage
const open = [...ticker.tracker.orders.values()].filter((o) => o.status === "Active" && o.original_quantity >= 2500).length;
ticker.lastPersistAt = 0; await ticker.alarm();            // force a persist
const saved = state.store.get("state");
const state2 = makeState(state.store); const ticker2 = new Ticker(state2, env);
await new Promise((r) => setTimeout(r, 0));
check("restart restores open wall orders", ticker2.restored === saved.orders.length, `${ticker2.restored} orders`);
await ticker2.alarm(); await ticker2.alarm(); await ticker2.alarm(); await ticker2.alarm();
const [, sum3] = await api("/api/summary");
check("after restart the window is rebuilt from the indexer", sum3.cancelledNoFill > 1000000, `noFill ${sum3.cancelledNoFill}`);

// 7b. new behaviour ------------------------------------------------------------
const [, st2] = await api("/api/state");
check("/api/state returns summary + walls + book in one response",
  st2.summary && st2.walls && st2.book && st2.book.asks.length > 0);
check("book states its depth limit", st2.book.limited === true && st2.book.levels.asks === 3 && st2.book.levels.bids === 4,
  JSON.stringify(st2.book.levels));

const exc = st2.walls.open.find((w) => w.side === "bid" && w.price === 0.5886);
check("tracked > book is flagged, not shown as 100%", exc && exc.trackedExceedsBook === true && exc.coveragePct === null,
  exc ? `tracked ${exc.trackedQuantity} vs book ${exc.bookQuantity}` : "level missing");
check("walls carry distance from mid and rank", exc && exc.distancePct > 0 && Number.isInteger(exc.rank), `${exc?.distancePct}%, rank ${exc?.rank}`);

// hysteresis: 10,500 enters; 8,500 (>= 80% of 10,000) stays; 7,900 leaves
const isOpen = async () => { await ticker.alarm(); const [, w] = await api("/api/walls"); return w.open.some((x) => x.side === "bid" && x.price === 0.5887); };
check("level at 10,500 SUI is an open wall", await isOpen());
hoverQty = 8500;
check("dips to 8,500 SUI but stays (hysteresis)", await isOpen());
hoverQty = 7900;
check("only leaves once below 80% of the threshold", !(await isOpen()));
hoverQty = 10100;
check("re-enters at the threshold", await isOpen());

// burst protection: 40 parallel requests share one D1 read
env.SNAPSHOT_TTL_MS = "2000";
await new Promise((r) => setTimeout(r, 2100));
const r0 = db.reads;
const burst = await Promise.all(Array.from({ length: 40 }, () => api("/api/summary")));
check("40 parallel requests all succeed", burst.every(([c]) => c === 200));
check("...with at most 1 D1 read between them", db.reads - r0 <= 1, `${db.reads - r0} reads`);
env.SNAPSHOT_TTL_MS = "0";

// rate limiter: per-client token bucket
env.RATE_BURST = "10"; env.RATE_PER_SEC = "0.0001";
const hit = async (ip) => (await worker.fetch(new Request("https://t/api/summary", { headers: { "cf-connecting-ip": ip } }), env));
const codes = []; for (let i = 0; i < 25; i++) codes.push((await hit("1.2.3.4")).status);
const limited = await hit("1.2.3.4");
check("a client over its burst gets 429", codes.filter((c) => c === 200).length === 10 && codes.includes(429),
  `${codes.filter((c) => c === 200).length} ok, ${codes.filter((c) => c === 429).length} limited`);
check("429 carries Retry-After", limited.status === 429 && Number(limited.headers.get("retry-after")) >= 1);
check("other clients are unaffected", (await hit("5.6.7.8")).status === 200);
env.RATE_BURST = "0";

// 8. read-only API
const [m] = await api("/api/book", { method: "POST", body: "{}" });
check("write methods return 405", m === 405);

console.log(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
