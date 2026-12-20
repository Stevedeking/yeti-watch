// End-to-end check: real DeepBook data -> ingest -> D1 schema -> read API.
// Verifies the F-01 fix actually produces correct fills on live data.
import { ingest, applyUpdate } from "../src/ingest.js";
import { openWalls, wallHistory, summary } from "../src/queries.js";
import { createD1, migrate } from "./d1-shim.mjs";

const env = {
  DB: createD1(":memory:"),
  POOL: "SUI_USDC",
  INDEXER: "https://deepbook-indexer.mainnet.mystenlabs.com",
  WALL_THRESHOLD: "10000",
  MIN_REST_MS: "10000",
  WINDOW_MS: "1800000",
  MIN_TRACK: "25",
};

migrate(env.DB, new URL("../migrations/0001_init.sql", import.meta.url).pathname);

// ── unit check of the fill rule (F-01) with the exact row shape from the feed ──
console.log("\n=== F-01 unit: partially filled then cancelled ===");
let o = applyUpdate(null, {
  order_id: "170141183460480273030352622568278816436",
  type: "sell",
  price: 0.59855,
  original_quantity: 16917.2,
  remaining_quantity: 16917.2,
  filled_quantity: 0.0,
  status: "Placed",
  timestamp: 1797793520000,
});
console.log("after Placed   filled:", o.filled_quantity);
o = applyUpdate(o, {
  order_id: o.order_id,
  type: "sell",
  price: 0.59855,
  original_quantity: 16917.2,
  remaining_quantity: 16124.8,   // the real row I captured from the feed
  filled_quantity: 0.0,          // <- feed lies
  status: "Modified",
  timestamp: 1797793527607,
});
console.log("after Modified filled:", o.filled_quantity, "(expected 792.4)");
o = applyUpdate(o, {
  order_id: o.order_id,
  type: "sell",
  price: 0.59855,
  original_quantity: 16917.2,
  remaining_quantity: 16124.8,
  filled_quantity: 0.0,
  status: "Canceled",
  timestamp: 1797793537607,
});
console.log("after Canceled status:", o.status,
            "| filled:", o.filled_quantity,
            "| would-be cancelled-qty:", (o.original_quantity - o.filled_quantity).toFixed(1),
            "| cancel_price:", o.cancel_price);
console.log("OLD CODE would have said: status Canceled, filled 0, cancelled 16917.2  <-- wrong");

// ── full ingest against the live indexer ──────────────────────────────────────
console.log("\n=== live ingest ===");
const t0 = Date.now();
const stats = await ingest(env, { now: Date.now() });
console.log("stats:", JSON.stringify(stats), `(${Date.now() - t0} ms)`);

const counts = env.DB.raw
  .prepare("SELECT (SELECT COUNT(*) FROM orders) o, (SELECT COUNT(*) FROM orders WHERE status='Active') a, (SELECT COUNT(*) FROM orders WHERE status='Canceled') c, (SELECT COUNT(*) FROM orders WHERE filled_quantity>0) f, (SELECT COUNT(*) FROM order_events) e")
  .get();
console.log("rows:", counts);

const filled = env.DB.raw
  .prepare("SELECT order_id, original_quantity, filled_quantity, remaining_quantity, status FROM orders WHERE filled_quantity>0 ORDER BY filled_quantity DESC LIMIT 3")
  .all();
console.log("orders with detected fills:", JSON.stringify(filled, null, 1));

// ── read API ─────────────────────────────────────────────────────────────────
const params = { threshold: 10000, windowMs: 1800000, now: Date.now() };
const s = await summary(env, params);
console.log("\n=== /api/summary ===");
console.log(JSON.stringify(s, null, 1));

const open = await openWalls(env, params);
console.log("\n=== /api/walls -> open ===");
console.log("count:", open.length);
console.log(JSON.stringify(open.slice(0, 4), null, 1));

const hist = await wallHistory(env, params);
console.log("\n=== /api/walls -> history ===");
console.log("count:", hist.length);
console.log(JSON.stringify(hist.slice(0, 4), null, 1));

// ── honesty audit: distribution of how much of each order's life we witnessed ──
console.log("\n=== order lifecycle coverage ===");
console.log(env.DB.raw.prepare(`
  SELECT full_life, saw_active, COUNT(*) AS n,
         ROUND(SUM(original_quantity)) AS qty,
         SUM(filled_quantity>0) AS with_fills
    FROM orders GROUP BY full_life, saw_active`).all());

// verify the invariant filled + remaining == original for every order
const bad = env.DB.raw.prepare(`
  SELECT COUNT(*) AS n FROM orders
   WHERE status='Canceled' AND ABS(original_quantity - (filled_quantity + remaining_quantity)) > 0.01`).get();
console.log("orders violating filled+remaining==original:", bad.n, "(must be 0)");

// a no-fill bucket must genuinely have zero fills
const liars = env.DB.raw.prepare(`
  SELECT COUNT(*) AS n FROM orders
   WHERE status='Canceled' AND filled_quantity=0 AND remaining_quantity < original_quantity - 0.01`).get();
console.log("orders labelled no-fill that actually lost quantity:", liars.n, "(must be 0)");
