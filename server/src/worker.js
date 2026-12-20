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
        { ok: age < 180000, lastIngestOkAt: ok || null, ageMs: ok ? age : null, lastError },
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

  // F-05/F-06: one central ingest per minute, shared by every visitor
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      ingest(env).then(
        (s) => console.log("yeti ingest", JSON.stringify(s)),
        async (err) => {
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
      )
    );
  },
};
