import { ingest } from "./ingest.js";
import { openWalls, wallHistory, summary, readBook, fillAudit } from "./queries.js";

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

async function recordError(env, err) {
  console.error("yeti ingest failed", String(err));
  try {
    await env.DB.prepare(
      "INSERT INTO meta (key, value) VALUES ('last_error', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    )
      .bind(JSON.stringify({ at: Date.now(), message: String(err && err.stack ? err.stack : err).slice(0, 1500) }))
      .run();
  } catch (e) {
    console.error("yeti could not persist error", String(e));
  }
}

// ── Ticker ──────────────────────────────────────────────────────────────────
// Cron triggers cannot run more than once a minute. A Durable Object alarm can,
// so one object ("main") re-arms its own alarm every TICK_MS and runs the same
// ingest each time. The once-a-minute cron stays as a watchdog: it re-arms the
// alarm if it ever stopped, and runs ingest itself if the ticker has gone quiet.
export class Ticker {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  tickMs() {
    // TICK_MS=0 switches the ticker off (cron-only mode)
    const t = n(this.env.TICK_MS, 5000);
    return t <= 0 ? 0 : Math.max(2000, t);
  }

  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname !== "/ensure") return new Response("not found", { status: 404 });

    const tick = this.tickMs();
    const next = await this.state.storage.getAlarm();
    if (tick > 0 && next === null) await this.state.storage.setAlarm(Date.now() + 500);
    if (tick === 0 && next !== null) await this.state.storage.deleteAlarm();
    return new Response(JSON.stringify({ tickMs: tick, armed: tick > 0, nextAlarm: next }), {
      headers: { "content-type": "application/json" },
    });
  }

  async alarm() {
    const started = Date.now();
    const tick = this.tickMs();
    try {
      const stats = await ingest(this.env);
      if (stats && (stats.events || stats.truncated || !stats.complete)) {
        console.log("yeti tick", JSON.stringify(stats));
      }
    } catch (err) {
      await recordError(this.env, err);
    } finally {
      // always re-arm, even after a failure, or the ticker would die silently
      if (tick > 0) {
        const wait = Math.max(500, tick - (Date.now() - started));
        await this.state.storage.setAlarm(Date.now() + wait);
      }
    }
  }
}

function apiParams(env, url) {
  // ?threshold=N overrides both sides; otherwise sell and buy have their own
  // defaults (5,000 / 10,000 SUI), matching what the page advertises.
  const override = url.searchParams.get("threshold");
  const ask = n(override, n(env.WALL_THRESHOLD_ASK, 5000));
  const bid = n(override, n(env.WALL_THRESHOLD_BID, n(env.WALL_THRESHOLD, 10000)));
  return {
    threshold: { ask, bid },
    windowMs: n(url.searchParams.get("window"), n(env.WINDOW_MS, 1800000)),
  };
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

  const params = apiParams(env, url);

  switch (url.pathname) {
    case "/api/summary":
      return json(await summary(env, params));

    case "/api/walls": {
      const [open, hist] = await Promise.all([
        openWalls(env, params),
        wallHistory(env, params),
      ]);
      const book = await readBook(env);
      return json({
        asOf: book?.fetchedAt ?? null,
        threshold: params.threshold,
        windowMs: params.windowMs,
        open,
        history: hist.rows,
        historyLevels: hist.totalLevels,
        historySpanMs: hist.spanMs,
        historyTotals: hist.totals,
      });
    }

    case "/api/audit":
      return json(await fillAudit(env, params), { maxAge: 10 });

    case "/api/book": {
      const book = await readBook(env);
      if (!book) return json({ error: "no book snapshot yet" }, { status: 503, maxAge: 0 });
      return json(book, { maxAge: 2 });
    }

    case "/api/health": {
      const row = await env.DB.prepare("SELECT value FROM meta WHERE key = 'last_ok'").first();
      const ok = row ? n(row.value, 0) : 0;
      const age = Date.now() - ok;
      const errRow = await env.DB.prepare("SELECT value FROM meta WHERE key = 'last_error'").first();
      let lastError = null;
      try { lastError = errRow ? JSON.parse(errRow.value) : null; } catch { /* ignore */ }
      return json(
        { ok: age < 180000, lastIngestOkAt: ok || null, ageMs: ok ? age : null, tickMs: n(env.TICK_MS, 5000), lastError },
        { status: age < 180000 ? 200 : 503, maxAge: 0 }
      );
    }

    default:
      return json({ error: "unknown endpoint" }, { status: 404, maxAge: 0 });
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

  // Cron is now the watchdog (and the whole collector if TICK_MS=0 or no ticker).
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      (async () => {
        const ticking = env.TICKER && n(env.TICK_MS, 5000) > 0;

        if (ticking) {
          try {
            const stub = env.TICKER.get(env.TICKER.idFromName("main"));
            await stub.fetch("https://ticker/ensure");
          } catch (err) {
            await recordError(env, err);
          }
          // ticker healthy? then nothing else to do
          const row = await env.DB.prepare("SELECT value FROM meta WHERE key = 'last_ok'").first();
          const last = row ? n(row.value, 0) : 0;
          if (Date.now() - last < 90000) return;
        }

        try {
          const s = await ingest(env);
          console.log("yeti ingest", JSON.stringify(s));
        } catch (err) {
          await recordError(env, err);
        }
      })()
    );
  },
};
