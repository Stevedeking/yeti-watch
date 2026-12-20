// Local end-to-end harness for server mode: serves ./dist plus the real Worker
// query layer (src/worker is Cloudflare-shaped, so we call queries.js directly
// against an in-memory D1 shim) and ingests live indexer data.
//
//   node tools/dev-server.mjs [port]
//
// Requires: npm i -D better-sqlite3

import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const root = normalize(join(here, ".."));

const { ingest } = await import(join(root, "server/src/ingest.js"));
const { openWalls, wallHistory, summary, readBook } = await import(join(root, "server/src/queries.js"));

const { createD1, migrate } = await import(join(root, "server/test/d1-shim.mjs"));

const env = {
  DB: createD1(":memory:"),
  POOL: "SUI_USDC",
  INDEXER: "https://deepbook-indexer.mainnet.mystenlabs.com",
  WALL_THRESHOLD: "10000",
  MIN_REST_MS: "10000",
  WINDOW_MS: "1800000",
  MIN_TRACK: "25",
};

migrate(env.DB, join(root, "server/migrations/0001_init.sql"));

console.log("ingesting…");
const stats = await ingest(env);
console.log("ingest:", JSON.stringify(stats));

const MIME = {
  ".html": "text/html", ".js": "text/javascript", ".css": "text/css",
  ".webp": "image/webp", ".png": "image/png", ".svg": "image/svg+xml",
  ".txt": "text/plain", ".ico": "image/x-icon",
};

const json = (res, data, status = 200) => {
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "public, max-age=2",
  });
  res.end(JSON.stringify(data));
};

const port = Number(process.argv[2] || 8090);

createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${port}`);

  try {
    if (url.pathname === "/api/summary") {
      return json(res, await summary(env, { threshold: 10000, windowMs: 1800000 }));
    }

    if (url.pathname === "/api/walls") {
      const params = { threshold: 10000, windowMs: 1800000 };
      const [open, history] = await Promise.all([
        openWalls(env, params),
        wallHistory(env, params),
      ]);
      const book = await readBook(env);
      return json(res, {
        asOf: book?.fetchedAt ?? null,
        threshold: params.threshold,
        windowMs: params.windowMs,
        open,
        history,
      });
    }

    if (url.pathname === "/api/book") {
      const book = await readBook(env);
      return json(res, book || { asks: [], bids: [] });
    }

    if (url.pathname === "/api/health") {
      return json(res, { ok: true });
    }

    const rel = url.pathname === "/" ? "/index.html" : url.pathname;
    const file = join(root, "dist", rel);

    if (!file.startsWith(join(root, "dist"))) {
      res.writeHead(403).end("forbidden");
      return;
    }

    const body = await readFile(file);
    res.writeHead(200, {
      "content-type": MIME[extname(file)] || "application/octet-stream",
      "cache-control": "no-cache",
    });
    res.end(body);
  } catch (err) {
    if (err.code === "ENOENT") {
      res.writeHead(404, { "content-type": "text/plain" }).end("not found");
      return;
    }
    console.error("dev-server:", err);
    res.writeHead(500, { "content-type": "text/plain" }).end("error");
  }
}).listen(port, "0.0.0.0", () => console.log(`serving http://127.0.0.1:${port}`));
