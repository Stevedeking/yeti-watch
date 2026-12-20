# Fix status — every finding from the audit

Shipped in this build. `AUDIT.md` has the reasoning and the live evidence.

| ID | Finding | Status | Where |
|---|---|---|---|
| F-01 | Fills read a field that is always `0.0` | **DONE** | `app.js` `syncFill()` / `applyOrderUpdate()`; `server/src/ingest.js` `applyUpdate()` |
| F-02 | 2-minute lookback → "0% coverage" everywhere | **DONE** | `INITIAL_LOOKBACK_SECONDS` 1800; server backfills `WINDOW_MS` |
| F-03 | Orders < 250 SUI dropped | **DONE** | `TRACK_MIN = 25` |
| F-04 | No error/staleness state | **DONE** | `#status-banner`, `renderStatusBanner()` |
| F-05 | 62 indexer requests/min per tab | **DONE** | `API_LIMIT = 500`, parallel bisection → 26/min static, ~6/min server |
| F-06 | Polls while tab hidden | **DONE** | `visibilitychange` → `stopPolling()` / `startPolling()` |
| F-07 | Repriced order drags history to new bucket | **DONE** | `bucketPrice()` / `cancelPrice` frozen at completion |
| F-08 | Trades polled in 30s windows for nothing | **DONE** | quantity deltas replace trades; `ENABLE_TRADES = false` |
| F-09 | Asymmetric unexplained wall thresholds | **DONE** | thresholds stated in `#wall-description` |
| F-10 | Timestamp heuristic | **DONE** | `normalizeTimestampMs()` explicit thresholds |
| F-11 | One blip wipes the metric | **DONE** | `lastGoodHeadline` |
| F-12 | Unbounded memory when IndexedDB blocked | **DONE** | trim moved out of the `if (db)` guard |
| F-13 | 2.1 MB PNG for an 88 px mascot | **DONE** | `yeti-192.webp`, 12.1 kB (99.4% smaller) |
| F-14 | Hashed assets `max-age=0` | **DONE** | `server/src/worker.js` |
| F-15 | Google Fonts via `@import` | **DONE** | `index.html` preconnect + `<link>` |
| F-16 | Wall list rebuilt every 1000 ms | **DONE** | render signature + `tickAges()` |
| F-17 | Stale "Pool trust / --%" flips on load | **DONE** | copy lives in `index.html`; `setText()` overrides deleted |
| F-18 | No favicon/meta, soft-200 on every URL | **DONE** | `public/`, `index.html`, Worker 404s |
| F-19 | 8-decimal prices, no bps, dead `.wall-tag` | **DONE** | `formatPrice()`, `formatBps()`, badge visible |
| F-20 | Duplicate labels, nested scroll trap | **DONE** | single label, "Scroll for more" affordance |
| F-21 | Mobile trust panel wraps badly | **DONE** | stacked grid under 760px |
| F-22 | 10/10 text pairs fail WCAG AA | **DONE** | palette; measured 4.6–5.3:1 |
| F-23 | `originalQuantity` overwritten per update | **DONE** | `lifetimeQuantity` write-once |
| F-24 | "No fill" claimed for orders never seen alive | **DONE** | `fullLife` + `sawActive` + `cancelledUnverified` |
| — | Server-side aggregation (market-wide numbers) | **DONE** | `server/`, `wrangler.jsonc` |

## Found and fixed while building this

- **Duplicate lifecycle interval** — `startPolling()` already created the
  lifecycle timer and `initializeStorage().finally()` created a second one,
  doubling `/order_updates` traffic (32/min instead of 26).
- **`/api` probe on every poll** — the retry guard only applied when
  `serverMode` was already true, so a static deployment re-probed `/api` every
  3 seconds. Now gated to once per 5 minutes.
- **REAL vs TEXT bind** in the coverage join (my server code) — binding decimal
  strings meant the join silently never matched, so coverage read 0%.
- **Test-script bug worth noting**: my first "coverage above 0%" assertion was
  `not c.endswith("0%")`, which is false for `"100%"`. Caught it; the app was fine.

## Needs you

1. `npx wrangler d1 create yeti-watch` → paste the id into `wrangler.jsonc`.
2. Decide `MIN_REST_MS` (10s today; 30–60s is a stronger spoofing signal).
3. If you stay on static hosting, nothing else — every browser-side fix is live
   on `npm run build`.
