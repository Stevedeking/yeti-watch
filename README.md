# Yeti Watch

Live SUI/USDC order book and wall tracker. See which large orders get cancelled
before they trade.

This build carries the fixes from the audit (`AUDIT.md`). Everything is verified —
see "What was verified" below for the numbers.

---

## Two ways to deploy

The app works **both ways**. It auto-detects which one it's running in.

### A. Static only (same as today)

```bash
npm install
npm run build          # -> dist/
```

Point your existing host at `dist/`. Every fix that lives in the browser works
immediately: correct fill detection, 30-minute backfill, staleness banner,
visibility pause, 99.4% smaller mascot, palette, a11y, metadata.

The wall aggregate is then computed **per browser**, so two visitors can see
different numbers. That's the one thing static hosting can't fix.

### B. Worker + D1 (recommended)

```bash
npm install
npm i -D wrangler
npx wrangler d1 create yeti-watch      # paste the returned id into wrangler.jsonc
npx wrangler d1 migrations apply yeti-watch --remote
npm run deploy                         # vite build && wrangler deploy
```

Now `/api/summary` and `/api/walls` are served from D1, so every visitor sees the
same market-wide number, and one cron ingest replaces ~62 indexer requests per
minute **per open tab** with 1 per minute **total**.

The front-end detects the API automatically. If it isn't there, it silently falls
back to local tracking — which also means **you can ship A today and B next week**
without touching the front-end again.

To build a static-only bundle that doesn't even probe for the API (removes the two
benign 404s from the console):

```bash
VITE_SERVER_API='' npm run build
```

---

## What changed

### Correctness

| | |
|---|---|
| **Fills** | The indexer sends `filled_quantity: 0.0` on **every** row. Fills are now derived from `original_quantity − remaining_quantity`. On a live 30-min sample this finds **58 real fills** where the old code found zero. |
| **Lifetime original** | `original_quantity` is *per-event* — on a `Modified` row it equals the previous remaining. The first value seen is now stored as `lifetimeQuantity` and never overwritten, so "Total order quantity" stops undercounting partially-filled walls by ~3×. |
| **Attribution** | A wall's price is frozen when it completes (`cancelPrice`), so repricing an order no longer moves its history into a different bucket. |
| **Honest claims** | "Cancelled, no fill" is only claimed for orders observed from birth (`fullLife`) and seen resting (`sawActive`). Everything else is reported as `cancelledUnverified` and shown separately. |
| **Coverage** | `TRACK_MIN` 250 → 25 SUI, and the lookback is 30 minutes instead of 120 seconds, so "Tracked liquidity coverage" is no longer 0% on every card. |
| **Storage** | The IndexedDB schema changed, so the DB name is bumped to `v3`. Old data isn't mixed with the corrected model. |

### Cost and speed

| | before | after |
|---|---|---|
| Indexer requests | 62 / min / tab | **26 / min** (static) · ~6 / min (server mode) |
| Page weight | 2.13 MB | **43.3 kB** |
| Mascot | 2,126 kB PNG | **12.1 kB WebP** (99.4% smaller) |
| Load event | 3,141 ms | **153 ms** |
| Background tab | polls forever | **pauses** (`visibilitychange`) |
| Wall list DOM | rebuilt every 1s | rebuilt only when data changes; ages tick on their own |

### Interface

- Staleness banner: "Prices are 22s old — reconnecting…" instead of a silently frozen board.
- Prices to 6 significant digits (was 8), spread also shown in **bps**, "as of HH:MM:SS" under the mid.
- The `WALL` badge is actually visible now — it was built by JS and hidden by `display:none`, so the state existed only as a colour tint.
- Wall thresholds are stated in the panel subtitle.
- Trust panel stacks properly on mobile (the label used to wrap as "no / fill" beside the number).
- Palette adjusted for contrast: 10/10 text pairs failed WCAG AA (3.2–3.9:1); all now pass (4.6–5.3:1).

### Metadata / routing

- Real `<title>`, description, OG/Twitter cards, favicon, `apple-touch-icon`, `robots.txt`.
- Fonts moved out of the CSS `@import` chain into `<link rel="preconnect">`.
- Worker returns real `404`s instead of `200 OK` + HTML for every unknown path.
- Hashed assets get `max-age=31536000, immutable` (was `max-age=0, must-revalidate`).

---

## What was verified

**Browser, static mode** (`python3 ../test_fixed.py` against `dist/`):

```
mid 0.593960 · spread 8.42 bps · as of 19:36:26 · trust 5.2M SUI
14 wall cards · 12 rows/side · WALL badge visible · banner correctly hidden
coverage: 5/6 walls above 0% (100%, 79%, 100% …) — was 0% everywhere
palette #546775 #0C7048 #B23A44 · slash rgb(110,127,138) · no overflow
table semantics: 2 tables, 48 cells · no duplicate Ask/Bid labels
page weight 43.3 kB · load 153 ms · 26 indexer requests/min
polls paused: 0 requests in 12s hidden · resumes on return
doc height 1220px (no escaped layout nodes)
23/23 checks (the /api probe 404 is expected on static hosting)
```

**Browser, server mode** (`npm run dev:server` — real queries, live data):

```
trust 5.3M SUI · "459.5k SUI unverified" · 16 open walls
"Tracked liquidity coverage: 100% · Longest active order: 21m 9s open"
endpoints used: /api/book, /api/summary, /api/walls · zero console errors
direct indexer traffic: order_updates only
```

**Server logic** (`npm run test:server`, in-memory D1 over live mainnet data):

```
F-01 unit: filled 792.4 (old code: 0), cancelled 16124.8 (old: 16917.2)
live ingest: 9,075 events · 3,107 orders · 58 orders with detected fills
invariants: filled+remaining==original → 0 violations
            "no fill" orders that actually lost quantity → 0
```

**Idempotency** (`npm run test:idempotency`): two overlapping passes re-fetched
`95` rows, of which `77` were rejected as duplicates (nothing double-counted),
`18` were genuinely new, and `0` trades were duplicated. When the two windows
overlap almost exactly the headline number moves `0.000%`; runs that straddle a
few seconds of new market activity move by the size of that activity.

---

## Layout

```
index.html              markup, metadata, final copy (no more JS overrides)
src/js/app.js           tracker + renderer (local tracker, optional server mode)
src/css/style.css       palette, layout, a11y
src/assets/yeti.png     master artwork (not shipped — asset source only)
src/assets/yeti-192.webp  what the page actually loads
public/                 favicon, apple-touch-icon, og-card, robots.txt
tools/make-assets.py    regenerates every image from the master
tools/dev-server.mjs    local harness: dist + real query layer, live data
server/src/ingest.js    cron ingest, fill logic, book snapshots
server/src/queries.js   /api/summary, /api/walls, /api/book
server/src/worker.js    router, cache headers, 404s, scheduled()
server/migrations/      D1 schema
server/test/            live-data tests against the real query layer
wrangler.jsonc          Worker + assets + cron + D1 config
AUDIT.md                the full audit, if you want the reasoning
CHANGELOG.md            finding-by-finding status
```

`better-sqlite3` is only needed for `tools/dev-server.mjs` and the server tests:

```bash
npm i -D better-sqlite3
```

## One decision left for you

`MIN_REST_MS` is 10 seconds — the "rested before it was a bluff" threshold, taken
from your existing copy. Most walls at these levels live 20–90 seconds, so 10s
catches nearly everything. If you want to isolate deliberate spoofing from
ordinary re-quoting, 30–60s is a stronger signal and the headline number will drop
a lot — which is arguably more honest. It's one value in `wrangler.jsonc` (server)
and `CANCEL_NO_FILL_DWELL_MS` in `app.js` (local).
