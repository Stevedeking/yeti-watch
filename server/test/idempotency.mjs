// Idempotency + cursor behaviour: running ingest twice must not double-count.
import { ingest } from "../src/ingest.js";
import { summary } from "../src/queries.js";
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

const params = { threshold: 10000, windowMs: 1800000 };
const count = () =>
  env.DB.raw
    .prepare(
      "SELECT (SELECT COUNT(*) FROM orders) o, (SELECT COUNT(*) FROM order_events) e, (SELECT COUNT(*) FROM trades) t"
    )
    .get();

const s1 = await ingest(env, { now: Date.now() - 3000 });
console.log("pass 1 stats:", JSON.stringify(s1));
const c1 = count();
const sum1 = await summary(env, { ...params, now: Date.now() });

const s2 = await ingest(env, { now: Date.now() - 2000 });
console.log("pass 2 stats:", JSON.stringify(s2), "<- overlap window, should add ~0 new orders");
const c2 = count();
const sum2 = await summary(env, { ...params, now: Date.now() });

console.log("\ncounts pass1:", c1);
console.log("counts pass2:", c2);
console.log(
  "delta orders:",
  c2.o - c1.o,
  "| delta events:",
  c2.e - c1.e,
  "| delta trades:",
  c2.t - c1.t
);
console.log(
  "\ncancelledNoFill pass1:",
  sum1.cancelledNoFill.toFixed(2),
  "pass2:",
  sum2.cancelledNoFill.toFixed(2),
  "| drift:",
  (((sum2.cancelledNoFill - sum1.cancelledNoFill) / sum1.cancelledNoFill) * 100).toFixed(3) + "%"
);

const cursor = env.DB.raw.prepare("SELECT value FROM meta WHERE key='cursor'").get();
console.log("cursor advanced to:", cursor?.value, "(ms)");
