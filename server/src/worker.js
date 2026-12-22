import { Tracker } from "./tracker.js";

// Treat null / "" / NaN as "not provided". Plain Number(null) is 0, which is
// finite, so searchParams.get("x") === null used to turn every default into 0.
const n = (v, d) => {
  if (v === null || v === undefined || v === "") return d;
  const r = Number(v);
  return Number.isFinite(r) ? r : d;
};

const json = (data, { status = 200, maxAge = 5 } = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": `public, max-age=${maxAge}, s-maxage=${maxAge}`,
      "access-control-allow-origin": "*",
    },
  });

// ── Ticker (Durable Object) ──────────────────────────────────────────────────
// Cron triggers cannot run more than once a minute; a Durable Object alarm can. One
// object ("main") re-arms its own alarm every TICK_MS. It also OWNS the tracking
// state, in memory (see tracker.js for why), and writes one finished snapshot row
// to D1 per tick. The once-a-minute cron is only a watchdog that re-arms the alarm.
const SNAPSHOT_SQL =
  "INSERT INTO meta (key, value) VALUES ('snapshot', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value";
const PERSIST_EVERY_MS = 60 * 1000;

export class Ticker {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.tracker = new Tracker(env);
    this.lastError = null;
    this.lastPersistAt = 0;
    this.lastTick = null;
    this.restored = 0;

    if (state.blockConcurrencyWhile) {
      state.blockConcurrencyWhile(async () => {
        try {
          this.restored = this.tracker.restore(await state.storage.get("state"));
        } catch (err) {
          console.warn("yeti: could not restore state", String(err));
        }
      });
    }
  }

  tickMs() {
    const t = n(this.env.TICK_MS, 5000);
    return t <= 0 ? 5000 : Math.max(2000, t);
  }

  async fetch(req) {
    const url = new URL(req.url);

    if (url.pathname === "/ensure") {
      const next = await this.state.storage.getAlarm();
      if (next === null) await this.state.storage.setAlarm(Date.now() + 500);
      return json({ tickMs: this.tickMs(), armed: true, nextAlarm: next }, { maxAge: 0 });
    }

    if (url.pathname === "/status") {
      return json(
        {
          tickMs: this.tickMs(),
          ticks: this.tracker.ticks,
          lastOkAt: this.tracker.lastOkAt,
          ordersTracked: this.tracker.orders.size,
          restoredOrders: this.restored,
          lastTick: this.lastTick,
          lastError: this.lastError,
          nextAlarm: await this.state.storage.getAlarm(),
        },
        { maxAge: 0 }
      );
    }

    return new Response("not found", { status: 404 });
  }

  async alarm() {
    const started = Date.now();
    try {
      const stats = await this.tracker.tick();
      this.lastTick = { at: Date.now(), ...stats };
      const snap = this.tracker.snapshot(Date.now(), stats);

      // the ONLY D1 write: one row, replaced each tick
      await this.env.DB.prepare(SNAPSHOT_SQL).bind(JSON.stringify(snap)).run();
      this.lastError = null;

      if (Date.now() - this.lastPersistAt >= PERSIST_EVERY_MS) {
        this.lastPersistAt = Date.now();
        await this.state.storage.put("state", this.tracker.persistable());
      }
    } catch (err) {
      // keep ticking: the in-memory state is still good, and if the failure was a
      // D1 limit the next successful write publishes everything we collected
      this.lastError = {
        at: Date.now(),
        message: String(err && err.message ? err.message : err).slice(0, 600),
      };
      console.error("yeti tick failed", this.lastError.message);
    } finally {
      // always re-arm, even after a failure, or the ticker would die silently
      const wait = Math.max(500, this.tickMs() - (Date.now() - started));
      await this.state.storage.setAlarm(Date.now() + wait);
    }
  }
}

// ── read API: serves the latest snapshot ─────────────────────────────────────
async function readSnapshot(env) {
  const row = await env.DB.prepare("SELECT value FROM meta WHERE key = 'snapshot'").first();
  if (!row) return null;
  try {
    return JSON.parse(row.value);
  } catch {
    return null;
  }
}

// Burst protection. The snapshot only changes every ~5s, so there is no reason for
// N concurrent requests to make N database reads: they share one read, and its
// result is reused for a couple of seconds. (40 parallel requests -> 1 D1 read.)
const snap = { at: 0, value: null, inflight: null };

function readSnapshotShared(env) {
  const ttl = n(env.SNAPSHOT_TTL_MS, 2000);
  if (snap.value && Date.now() - snap.at < ttl) return Promise.resolve(snap.value);
  if (!snap.inflight) {
    snap.inflight = readSnapshot(env)
      .then((v) => {
        snap.value = v;
        snap.at = Date.now();
        return v;
      })
      .finally(() => {
        snap.inflight = null;
      });
  }
  return snap.inflight;
}

// Per-client token bucket, kept in this isolate's memory. This is best-effort, not a
// firewall: Cloudflare runs many isolates, so a determined client can spread across
// them. It stops one client hammering a single isolate. A real limit belongs in a
// Cloudflare rate-limiting rule (needs a custom domain).
const buckets = new Map();

function retryAfterSeconds(req, env) {
  const burst = n(env.RATE_BURST, 50);
  const perSec = n(env.RATE_PER_SEC, 4);
  if (burst <= 0) return 0;

  const ip = req.headers.get("cf-connecting-ip") || "anon";
  const now = Date.now();
  let b = buckets.get(ip);
  if (!b) {
    b = { tokens: burst, at: now };
    buckets.set(ip, b);
  }
  b.tokens = Math.min(burst, b.tokens + ((now - b.at) / 1000) * perSec);
  b.at = now;

  if (buckets.size > 5000) {
    for (const [k, v] of buckets) if (now - v.at > 60000) buckets.delete(k);
  }

  if (b.tokens < 1) return Math.max(1, Math.ceil((1 - b.tokens) / perSec));
  b.tokens -= 1;
  return 0;
}

async function tickerStatus(env) {
  if (!env.TICKER) return { error: "no ticker binding" };
  try {
    const stub = env.TICKER.get(env.TICKER.idFromName("main"));
    return await (await stub.fetch("https://ticker/status")).json();
  } catch (err) {
    return { error: String(err) };
  }
}

async function handleApi(req, env, url) {
  // read-only API: nothing here accepts a body, so refuse anything but GET/HEAD
  if (req.method !== "GET" && req.method !== "HEAD") {
    return new Response(JSON.stringify({ error: "method not allowed" }), {
      status: 405,
      headers: {
        allow: "GET, HEAD",
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  }

  const wait = retryAfterSeconds(req, env);
  if (wait) {
    return new Response(JSON.stringify({ error: "rate limited", retryAfterSeconds: wait }), {
      status: 429,
      headers: {
        "retry-after": String(wait),
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "access-control-allow-origin": "*",
      },
    });
  }

  const now = Date.now();

  if (url.pathname === "/api/health") {
    let current = null;
    let readError = null;
    try {
      current = await readSnapshotShared(env);
    } catch (err) {
      readError = String(err);
    }
    const age = current ? now - current.builtAt : null;
    const ok = age !== null && age < 60000;
    // healthy: stay cheap. Not healthy: ask the ticker WHY (D1 limit vs indexer, etc.)
    const ticker = ok ? undefined : await tickerStatus(env);
    return json(
      {
        ok,
        lastIngestOkAt: current ? current.builtAt : null,
        ageMs: age,
        tickMs: n(env.TICK_MS, 5000),
        lastError: ticker?.lastError ?? (readError ? { message: readError } : null),
        ticker,
      },
      { status: ok ? 200 : 503, maxAge: 0 }
    );
  }

  const known = ["/api/state", "/api/summary", "/api/walls", "/api/book", "/api/audit"];
  if (!known.includes(url.pathname)) return json({ error: "unknown endpoint" }, { status: 404, maxAge: 0 });

  const cur = await readSnapshotShared(env);
  if (!cur) return json({ error: "no snapshot yet" }, { status: 503, maxAge: 0 });

  // staleMs is computed now, so the page can see when the snapshot stops moving
  const summary = () => ({ ...cur.summary, staleMs: now - cur.builtAt, serverNow: now });

  switch (url.pathname) {
    case "/api/state":
      // summary + walls in ONE request: halves what each open tab costs
      return json({ summary: summary(), walls: cur.walls, book: cur.book });
    case "/api/summary":
      return json(summary());
    case "/api/walls":
      return json(cur.walls);
    case "/api/book":
      return json(cur.book || { error: "no book snapshot yet" }, { maxAge: 2 });
    default:
      return json(cur.audit, { maxAge: 10 });
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);

    if (url.pathname.startsWith("/api/")) {
      try {
        return await handleApi(req, env, url);
      } catch (err) {
        console.error("yeti api error", url.pathname, String(err));
        return json({ error: "internal error" }, { status: 500, maxAge: 0 });
      }
    }

    // Static files are served by Cloudflare's assets layer without invoking this
    // Worker (run_worker_first is limited to /api/*). This is only a fallback.
    return env.ASSETS.fetch(req);
  },

  // Cron is only the watchdog now: it re-arms the Ticker if its alarm ever stopped.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      (async () => {
        try {
          const stub = env.TICKER.get(env.TICKER.idFromName("main"));
          await stub.fetch("https://ticker/ensure");
        } catch (err) {
          console.error("yeti watchdog failed", String(err));
        }
      })()
    );
  },
};
