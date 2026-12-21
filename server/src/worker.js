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

  const now = Date.now();

  if (url.pathname === "/api/health") {
    let snap = null;
    let readError = null;
    try {
      snap = await readSnapshot(env);
    } catch (err) {
      readError = String(err);
    }
    const age = snap ? now - snap.builtAt : null;
    const ok = age !== null && age < 60000;
    // healthy: stay cheap. Not healthy: ask the ticker WHY (D1 limit vs indexer, etc.)
    const ticker = ok ? undefined : await tickerStatus(env);
    return json(
      {
        ok,
        lastIngestOkAt: snap ? snap.builtAt : null,
        ageMs: age,
        tickMs: n(env.TICK_MS, 5000),
        lastError: ticker?.lastError ?? (readError ? { message: readError } : null),
        ticker,
      },
      { status: ok ? 200 : 503, maxAge: 0 }
    );
  }

  const known = ["/api/summary", "/api/walls", "/api/book", "/api/audit"];
  if (!known.includes(url.pathname)) return json({ error: "unknown endpoint" }, { status: 404, maxAge: 0 });

  const snap = await readSnapshot(env);
  if (!snap) return json({ error: "no snapshot yet" }, { status: 503, maxAge: 0 });

  switch (url.pathname) {
    case "/api/summary":
      // staleMs is computed now, so the page can see when the snapshot stops moving
      return json({ ...snap.summary, staleMs: now - snap.builtAt, serverNow: now });
    case "/api/walls":
      return json(snap.walls);
    case "/api/book":
      return json(snap.book || { error: "no book snapshot yet" }, { maxAge: 2 });
    default:
      return json(snap.audit, { maxAge: 10 });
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

    // ── static assets ────────────────────────────────────────────────────────
    const res = await env.ASSETS.fetch(req);
    const headers = new Headers(res.headers);

    // F-14: content-hashed assets are safe to cache forever
    if (url.pathname.startsWith("/assets/")) {
      headers.set("cache-control", "public, max-age=31536000, immutable");
    } else if ((headers.get("content-type") || "").includes("text/html")) {
      headers.set("cache-control", "no-cache");
    }

    // F-18: no soft-404s. Only real page navigations get the app shell.
    const isNav =
      req.headers.get("sec-fetch-mode") === "navigate" ||
      (req.headers.get("accept") || "").includes("text/html");
    const isHtml = (res.headers.get("content-type") || "").includes("text/html");

    if (!isNav && url.pathname !== "/" && (res.status === 404 || isHtml)) {
      return new Response("Not found", {
        status: 404,
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=3600" },
      });
    }

    return new Response(res.body, { status: res.status, headers });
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
