# Yeti Watch — Build Audit

**Target:** https://yeti-watch.inkk.workers.dev/
**Audited:** 20 Dec 2026, ~19:00–19:30 UTC (live site, live DeepBook mainnet indexer)
**Method:** static review of `index-DgDJiwoy.js` (16.6 kB) + `index-DNjUrrWG.css`, headless-Chromium runs at 1440×1000 and 390×844, network/console capture, 60-second polling measurement, direct probing of the indexer API it consumes, contrast measurement.

---

## TL;DR

The design and the concept are genuinely good — clean, opinionated, distinct from every other order-book UI. But **the one claim the whole product is built on ("wall cancelled, no fill") is currently computed from the wrong field**, so a wall that got half-filled and then pulled is being reported as a 100% bluff. That's the finding that matters most.

Three things to fix before you show this to anyone:

1. Fill detection reads `filled_quantity`, which the DeepBook feed **always sends as `0.0`**. The real signal is `original_quantity − remaining_quantity`. Right now almost every wall is labelled "Cancelled, no fill" regardless of what actually happened.
2. Every wall card says **"Tracked liquidity coverage: 0% – no individual active orders tracked"**, because a new visitor only looks 2 minutes back into the feed. The core panel looks broken on first load, on every device.
3. The page is a **2.13 MB download for 88 px of mascot** (2.1 MB of it is one 1536×1024 PNG), served with `max-age=0, must-revalidate`. Load event: 3.1 s.

---

## Scorecard

| Area | Verdict |
|---|---|
| Concept & visual design | Strong — nothing to fix |
| Data correctness (fills) | **Broken** — see F-01 |
| Data completeness (coverage) | **Broken on first load** — see F-02 |
| Error handling | **Missing entirely** — see F-04 |
| Indexer etiquette / battery | **Very heavy** — see F-05, F-06 |
| Performance | **Poor** — see F-13 |
| Accessibility | **Fails WCAG AA** on 10/10 text pairs — see F-22 |
| SEO / metadata / 404s | Missing — see F-17, F-18 |
| Code hygiene | A few dead paths, one duplicated module — minor |

---

# P0 — Breaks the product's core promise

## F-01 · Fill detection reads a field that is always zero → every wall looks like a bluff

**Evidence (live feed, last 10 minutes, 1,000 `order_updates` rows):**

```
rows: 1000
statuses: { Canceled: 498, Placed: 490, Modified: 12 }
any filled_quantity > 0: 0
distinct filled_quantity values seen: [0.0]
```

`filled_quantity` is **`0.0` on every single row**, including this partial fill:

```json
{ "status": "Modified", "original_quantity": 16917.2,
  "remaining_quantity": 16124.8, "filled_quantity": 0.0, "price": 0.59855 }
```

That order was **792.4 SUI filled** (16917.2 − 16124.8), yet the field your code trusts says zero. In `Me()`:

```js
n.filled_quantity !== void 0 &&
  (s.reportedFilled = Math.max(s.reportedFilled, d(n.filled_quantity)));   // always 0
```

…then in `X()`:

```js
e.filledQuantity = Math.min(i||Infinity, Math.max(e.reportedFilled, e.matchedVolume));
```

`reportedFilled` is always 0, so `filledQuantity` is driven **only** by trade matching. And trade matching is unreliable: `/trades` for the scan's 30-second window almost always comes back empty (measured: **`newTrades: 0` on every scan**, `/trades` → `[]`), while the pool does trade ~**163 times per hour**. So `matchedVolume` is ~always 0 too.

Net effect: `cancelledQuantity = max(0, orig − filled) = orig` → **a wall that filled 800 SUI before being pulled is reported as "Cancelled, no fill: 16,917.20 SUI."** The headline "Wall cancellations, no fill 383.8k SUI" is inflated by the same mechanism. This is a trust bug in a product whose whole proposition is trust.

Also dead code, same root cause: `Se()` maps `"filled"` / `"fully_filled"`, but **the feed never emits a `Filled` status** (only `Placed` / `Canceled` / `Modified` in 1,000 rows), and no `Canceled` row had `remaining_quantity == 0`. The entire Filled path is unreachable.

**Fix** — derive fills from the quantity delta, monotonic, and let it win:

```js
function applyQuantities(s, u) {
  const orig = d(u.original_quantity, s.originalQuantity);
  if (orig > 0) s.originalQuantity = orig;

  const rem = d(u.remaining_quantity, NaN);
  if (Number.isFinite(rem)) {
    // authoritative: the book only shrinks remaining when base was taken
    s.filledQuantity = Math.max(s.filledQuantity, Math.max(0, s.originalQuantity - rem));
  }
  // keep as a secondary signal only
  const rep = d(u.filled_quantity, NaN);
  if (Number.isFinite(rep) && rep > 0) {
    s.filledQuantity = Math.max(s.filledQuantity, rep);
  }
  s.lastUpdatedAt = c(u.timestamp, Date.now());
  X(s);
}
```

Call it from both the `Placed`/`Modified`/`Canceled` branches in `Me()` instead of the current `reportedFilled` assignment. After that, `X()`'s `cancelledQuantity = max(0, orig − filled)` becomes correct on its own, `te()` stops over-counting, and the headline number becomes defensible.

## F-02 · Every wall card reads "0% coverage" on first load — the tracker is amnesiac

**Evidence (fresh browser, 12 s after load):**

```
Buy wall      Open  Price: 0.58550000  On the book: 110,400.00 SUI
No individual active orders tracked at this price
Tracked liquidity coverage: 0%
```

4 of the first 5 open walls show `0%`. Cause is in `Fe()`:

```js
const le = 120;   // ← first-load lookback, in seconds
return !i || !Number.isFinite(Number(i.value))
  ? Math.max(0, e - le)      // ← only the last 2 minutes
  : Math.max(e - 600, Math.max(0, Math.min(e, Number(i.value)) - ce));
```

A 110,400 SUI wall was placed long before that window, so Yeti has never seen its individual orders. Every new visitor gets a wall monitor full of "No individual active orders tracked at this price," which reads as *the product doesn't work*.

**Fix** — backfill properly on first run. `Fe()` with no stored cursor should return `e - P/1000` (30 min = your own reporting window), and walk forward in chunks so the scan can complete without flooding the indexer:

```js
async function Fe(e) {
  const i = await xe("meta", "lastScanSecond");
  const stored = i && Number.isFinite(Number(i.value)) ? Number(i.value) : null;
  if (stored === null) return Math.max(0, e - Math.floor(P / 1000)); // 30 min backfill
  return Math.max(e - Math.floor(P / 1000), Math.min(e, stored - ce));
}
```

Then, so the backfill doesn't stall the UI, cap each scan to a few chunks and advance the cursor — don't try to swallow 30 minutes in one pass.

There is a deeper version of this problem: **the state is per-browser.** Two runs minutes apart gave me `383.8k SUI` and `445.5k SUI` for a metric presented as a market fact, because each visitor starts from zero. If this number is the product, it has to be computed once, server-side (Workers + D1/KV + a Cron Trigger ingesting `order_updates`), and served to all visitors. Client-side IndexedDB can stay as a cache, not as the source of truth.

## F-03 · Orders below 250 SUI are discarded, so coverage can never reach 100%

```js
const se = 250;                          // min order size to track at all
if (!p || f < se) continue;              // silently dropped
```

Meanwhile the wall threshold is applied to the **aggregated price level** (`v = { asks: 5,000, bids: 10,000 }`). So 13 stacked 4,900 SUI orders at one price = a "wall" on the book, but **zero** of them are individually tracked, and `Tracked liquidity coverage` permanently reads 0% for the biggest walls in the book. The ratio you display is measuring two different populations.

**Fix** — either lower `se` to something like 25–50 SUI, or compute coverage as `trackedQty / levelQty` using *all* tracked orders at that price and label it honestly ("we've seen 34% of this level's size"). Don't present a permanently-zero percentage.

## F-04 · No error state anywhere — a dead backend looks identical to a slow one

**Evidence** — indexer requests blocked, 12 s later, the user sees exactly this:

```
mid: "---"   asks: "Loading sell orders..."   bids: "Loading buy orders..."
spread: "---"   trust: "--"   wallCount: "0 open walls · 0 orders seen"
wallList: "Watching for large price levels..."
```

Only `console.error` fires. The user has no way to distinguish "indexer is down", "my connection is bad", or "no walls yet" — and because there's no staleness marker, a page left open through a network blip will silently show frozen prices as if live.

**Fix** — track `lastOkAt` on every successful fetch and render honest state:

```js
let lastOkAt = 0;                               // set on successful ve()/H()
function renderHealth() {
  const age = Date.now() - lastOkAt;
  const stale = lastOkAt > 0 && age > 15000;
  const dead  = !lastOkAt || age > 60000;
  document.body.classList.toggle("is-stale", stale || dead);
  banner.textContent = dead
    ? "Live data unavailable — retrying…"
    : stale ? `Prices ${Math.round(age / 1000)}s old — reconnecting…` : "";
}
```

Also give the fetch loop exponential backoff (2 s → 4 s → 8 s, cap 30 s) instead of hammering a failing endpoint every 3 s, and add a manual "Retry" affordance. And surface the `timestamp` the orderbook endpoint already returns (`"timestamp": "1797793446357"`) as "as of 11:42:26".

---

# P1 — Bugs, correctness, cost

## F-05 · Every scan fires ~6 requests where 1 would do (verified: `limit` > 100 is supported)

**Measured over 60 s on the live site:**

```
indexer requests: 62 / min
  /order_updates 36   /orderbook 20   /trades 6
payload: 0.57 MB / min  →  ~34 MB per hour, per open tab
```

The cause is `D = 100` in `N()` combined with the bisection fallback: a 30-second window holds 147–200+ updates, so every scan splits into 4–8 sub-ranges, each `await`ed **sequentially**.

But the endpoint accepts bigger pages — I tested directly:

```
limit=100  -> rows=100   (capped, triggers your splitter)
limit=200  -> rows=147   (full window, one request)
limit=500  -> rows=147
limit=1000 -> rows=147
```

**Fix** — `const D = 500;` and only bisect when a page comes back *full* (`a.length >= D`). That collapses ~6 requests into 1. Then parallelise the two children if a split ever happens:

```js
if (a.length < D) return { rows: a, complete: !0, saturated: 0 };
...
const [s, l] = await Promise.all([N(e, i, o, t + 1), N(e, o + 1, r, t + 1)]);
```

Expected: **36 → ~6 requests/min, 0.57 MB → ~0.1 MB/min.** That's the difference between a tab that survives an hour on a hotspot and one that doesn't.

## F-06 · Polling continues at full rate while the tab is hidden

**Measured:** 13 indexer requests in the 15 s after `visibilitychange` with `document.hidden = true`. Nothing in the code checks visibility — three bare `setInterval`s run forever.

**Fix:**

```js
const timers = [];
function start() {
  if (timers.length) return;
  Y(); H();
  timers.push(setInterval(Y, ie), setInterval(H, ae), setInterval(k, 1000));
}
function stop() { while (timers.length) clearInterval(timers.pop()); }
document.addEventListener("visibilitychange", () => {
  if (document.hidden) stop();
  else { start(); Y(); H(); }          // refresh immediately on return
});
start();
```

That alone cuts background battery/data to zero, and refresh-on-return makes the UI feel *more* live, not less.

## F-07 · A repriced order drags its whole history to the new price bucket

In `Me()` the order's price is overwritten on every update:

```js
Number.isFinite(p) && (s.price = p);
```

Aggregation then buckets by `Z(r) = side|price` (`Ce()` / `ee()`). So an order placed at 0.5910, partially filled, then moved to 0.5975 and cancelled there, is attributed **100% to 0.5975** — including the fills and cancels that happened at the old price. That's exactly the "moved the wall right before the trade" behaviour the product is trying to expose, and it's being erased.

**Fix** — record the price on the lifecycle event, not on the mutable order: keep `lastEventPrice` set at the moment status becomes `Canceled`/`Filled`, and bucket cancellations by that. For fills, bucket by the price on the `Modified`/`Placed` row that produced the delta.

## F-08 · "Executed" is systematically understated because trades are queried in a 30 s window

`/trades` returns **163 trades/hour** (~2.7/min), but the app asks for them per 30-second scan and typically gets `[]` — every scan logged `newTrades: 0` in my runs. So `matchedVolume` rarely moves, "Executed: 0.00 SUI" is the default on every card, and (per F-01) fills are lost.

**Fix** — once F-01 lands, trades become a secondary enrichment. Still worth widening: request `/trades` over the full 30-minute reporting window on first load, and track `taker_order_id` as well as `maker_order_id` (currently only `maker_order_id` is indexed in `G()`), so taker-side fills aren't invisible.

## F-09 · Wall thresholds are asymmetric and unexplained; noise levels get labelled "WALL"

`v = { asks: 5,000, bids: 10,000 }` — a wall on the bid side must be **2× bigger** than on the ask side, with nothing in the UI saying so. Combined with per-level aggregation (a 64,400 level can be 13 stacked 4,900 orders — no single participant bluffing), the "WALL" flag is doing a lot of unstated work.

**Fix** — one threshold (say 10,000 SUI) or, better, make it relative: `max(absFloor, k × medianLevelSize)`. Show the threshold in the wall panel subtitle ("flagged above 10,000 SUI") so the flag is auditable. Also note `.book-row.wall` is currently the *only* wall affordance: `z()` creates a `<span class="wall-tag">WALL</span>` and the CSS says `.wall-tag{display:none}` — dead element, dead rule. Either show the tag or stop building it.

## F-10 · Timestamp heuristic is fragile

```js
r > 1e14 ? r / 1e3 : r > 1e11 ? r : r * 1e3
```

Correct for today's feed (ms, e.g. `1797793307591`), but the boundary at `1e11` means any ms value before March 1973 gets multiplied by 1000, and any µs value in `1e11..1e14` (= 1973) is misread. Write the intent explicitly:

```js
if (r < 1e11) return r * 1e3;          // seconds
if (r > 1e14) return r / 1e3;          // microseconds
return r;                              // milliseconds
```

## F-11 · Transient failure wipes the headline metric

```js
else if (C) u.trustScore.textContent = "Incomplete";
```

`C` is set on any single failed or saturated scan, so one network blip replaces `445.5k SUI` with the word "Incomplete" in a slot sized for a number. Keep the last good value and mark it stale (small superscript dot / muted color) instead of destroying it.

## F-12 · Memory cap only exists when IndexedDB works

```js
if (h && _ % 20 === 0) { ... m.size > q ... }
```

With storage blocked (Safari private mode, `indexedDB` throw — which your code handles gracefully, good) `m` grows unbounded for the life of the tab: every order ever seen, forever. Move the trim outside the `if (h)` guard.

Related: two tabs open = two full polling loops + two writers on the same IndexedDB (`onblocked` error is handled, but the waste isn't). A `BroadcastChannel`/`navigator.locks` leader election, or just "another tab is running this" detection, would halve it.

---

# P1 — Performance

## F-13 · 2.13 MB page, 2.1 MB of which is one PNG used at 88 px

| Asset | Size | Displayed at |
|---|---|---|
| `yeti-CRhUZsnd.png` | **2,126,417 B** | 38×38 and 88×88 |
| `index-DgDJiwoy.js` | 16,558 B | — |
| `index-DNjUrrWG.css` | 7,249 B | — |

The PNG is 1536×1024 RGBA — you're shipping ~1.57 M pixels twice to render 15,000. Headless load event: **3,141 ms** (TTFB 261 ms — the server is fast; the payload isn't).

**Fix** — export a 192×192 (2× of 96) WebP/AVIF: expect **~6–12 kB**, a **~99.5% reduction**, and don't forget `width`/`height` attributes (or `aspect-ratio`) so the header doesn't shift. If the mascot is flat art, an SVG could be under 5 kB.

## F-14 · Hashed assets are served with `max-age=0, must-revalidate`

```
/assets/index-DgDJiwoy.js   cache-control: public, max-age=0, must-revalidate
/assets/yeti-CRhUZsnd.png   cache-control: public, max-age=0, must-revalidate
```

Content-hashed filenames are the one case where `immutable` caching is free money — and instead every returning visitor revalidates an ETag round-trip for the JS, the CSS *and* the 2.1 MB image (it's `cf-cache-status: HIT` at the edge, so it's your users' bandwidth, not your bill, but it's still a round trip each time).

In your Worker:

```js
const res = await env.ASSETS.fetch(req);
const h = new Headers(res.headers);
if (url.pathname.startsWith("/assets/")) {
  h.set("cache-control", "public, max-age=31536000, immutable");
} else if (h.get("content-type")?.includes("text/html")) {
  h.set("cache-control", "no-cache");
}
return new Response(res.body, { status: res.status, headers: h });
```

## F-15 · Google Fonts loaded through `@import` inside the stylesheet

```css
@import "https://fonts.googleapis.com/css2?family=Inter:...";
```

`@import` in CSS creates a serial chain (HTML → CSS → Google CSS → font file) and blocks render at each hop; there's no `preconnect` either. The font is a render dependency for the *entire* UI.

**Fix** — self-host a subset of Inter woff2 (it's your only font, weights 400–800; subset it to latin + the glyphs you actually use) with `<link rel="preload" as="font" crossorigin>`; or at minimum move it to a `<link>` in the HTML head with `preconnect` to both `fonts.googleapis.com` and `fonts.gstatic.com`.

## F-16 · The wall list is torn down and rebuilt every second

**Measured:** 90 DOM mutation batches inside `#wall-list` per 5 seconds (i.e. a full `innerHTML = ""` + ~14 cards + ~90 spans, once per second). Nothing has usually changed except the "Last change: 4s ago" strings.

Cost to the user: hover states flicker, you can't select or copy a price, screen-reader focus is destroyed, and it's pure main-thread churn on a mid-range phone.

**Fix** — two channels:

```js
let wallsDirty = true;                       // set by k()'s data sources
function tickTimers() {                      // cheap, every 1s
  u.wallList.querySelectorAll("time[data-ts]").forEach(el => {
    el.textContent = we(+el.dataset.ts);
  });
}
function renderWalls() {                     // expensive, only when data changes
  if (!wallsDirty) return;
  wallsDirty = false;
  /* …existing build… */
}
```

Render `<time data-ts="…">4s ago</time>` in the cards so the ticking text updates without rebuilding the tree.

---

# P1 — Content, metadata, routing

## F-17 · Stale copy flashes before the JS boots

The server-rendered HTML still contains the *old* concept:

```html
<span class="trust-label">Pool trust</span>
<strong id="trust-score">--%</strong>
<p>Large orders pulled before a trade</p>
```

and the bundle overwrites all three at module-eval time (`Q(".trust-label", …)`). On a slow connection the user reads "Pool trust --%" and "Large orders pulled before a trade" for a second or two, then it snaps to something else — a visible content flip, and `--%` has a `%` that doesn't belong to a SUI amount.

**Fix** — put the final strings in the HTML template and delete the three `Q()` override calls. Set the default to `--` and `aria-busy="true"` on the panel until the first scan lands.

## F-18 · Missing metadata, and every unknown URL returns `200 OK` HTML

```
GET /favicon.ico   -> 200, content-type: text/html   (no favicon at all)
GET /robots.txt    -> 200, content-type: text/html
GET /sitemap.xml   -> 200, content-type: text/html
GET /api/walls     -> 200, content-type: text/html
GET /nonsense      -> 200, content-type: text/html
```

The SPA catch-all swallows everything, so crawlers see infinite soft-404s, `/favicon.ico` returns an HTML document (blank tab icon), and any typo'd asset path returns the app shell. Also missing: `<meta name="description">`, OG/Twitter tags, `<link rel="canonical">`.

**Fix** — real 404 for non-navigation requests, and let navigation requests fall through to the shell:

```js
const isNav = req.headers.get("sec-fetch-mode") === "navigate" || /text\/html/.test(req.headers.get("accept") || "");
if (!isNav && !url.pathname.startsWith("/assets/")) {
  return new Response("Not found", { status: 404, headers: { "content-type": "text/plain" } });
}
```

Add `/favicon.svg` (+ `apple-touch-icon`), a `robots.txt`, and:

```html
<meta name="description" content="Live SUI/USDC order book and wall tracker — see which big orders get pulled before they trade.">
<meta property="og:title" content="Yeti Watch — SUI/USDC wall tracker">
<meta property="og:description" content="See the walls. Track the bluffs.">
<meta property="og:image" content="/assets/og-card.png">  <!-- 1200×630 -->
<meta name="twitter:card" content="summary_large_image">
```

## F-19 · Numbers are hard to read at a glance

- **Prices carry 8 decimals** (`0.60040000`, `0.58550000`, `0.59544000`). For a sub-dollar pair, 5–6 significant digits is plenty and much easier to compare vertically. `b()` should be width-aware, not fixed at 8.
- **Spread is absolute only** (`0.00046000`) — add bps: `0.46 bps`. That's the number a trader actually reads.
- **`he()` abbreviates** (`383.8k SUI`, `445.5k SUI`) with no way to see the exact figure — add `title` with the full value.
- **"19 open walls · 319 orders seen"** mixes a live book snapshot with a lifetime tracker count in one label; they move independently and confuse each other. Split them, or drop "orders seen".
- **No last-traded price and no "as of" timestamp** — the book can be seconds stale with nothing saying so, and "Mid price" alone can't tell you if the market is moving.

## F-20 · Redundant labels and a nested scroll trap

- "Sell orders" **+** "Asks", "Buy orders" **+** "Bids" — pick one pair.
- `.wall-list{max-height:620px; overflow-y:auto}` creates a scroll region inside a scrolling page: at 1000 px viewport height the 5th wall card is sliced mid-row and you have to scroll *inside* the card column to reach the other 9. Either let the page scroll (drop `max-height`, mobile already does) or make the inner region clearly scrollable (fade edge + "14 more").

## F-21 · Mobile trust panel wraps awkwardly

At 390 px the label breaks as **"Wall cancellations, no / fill"** with the 30 px number sitting to its right, baseline-misaligned, and the 72 px mascot crowding the right edge. `.trust-content{grid-template-columns:auto auto}` never stacks.

**Fix** — under 760 px, stack: label on line 1, number on line 2, description on line 3, mascot aligned to the block.

---

# P1 — Accessibility (measured, all fail WCAG AA)

Every text/background pair on the page, measured against the 4.5:1 requirement for the 11–13 px type actually used:

| Element | Current | Ratio | Verdict |
|---|---|---|---|
| Muted body text on card | `#718493` on `#F8FBFC` | **3.72** | fail |
| Muted text on page bg | `#718493` on `#E8F0F4` | **3.36** | fail |
| Spread label | `#718493` on `#EDF3F6` | **3.46** | fail |
| Ask price | `#D6535B` on `#F8FBFC` | **3.85** | fail |
| Bid price | `#159765` on `#F8FBFC` | **3.58** | fail |
| "Open" / "Cancelled" green | `#159765` on `#E8F0F4` | **3.22** | fail |
| "Cancelled" red | `#D6535B` on `#E8F0F4` | **3.47** | fail |
| "Mixed" amber | `#b7791f` on `#F8FBFC` | **3.50** | fail |
| `SUI / USDC` slash | `#9aabb6` on `#E8F0F4` | **2.05** | fail (large text needs 3.0) |
| Ink text | `#172D40` on `#F8FBFC` | 13.59 | pass |

**Verified replacement palette** (same hue family, measured worst-case across all three backgrounds):

```css
--muted: #546775;  /* 5.09 worst */
--sell:  #B23A44;  /* 5.08 worst */
--buy:   #0C7048;  /* 5.31 worst */
--amber: #8A5A0F;  /* 5.13 worst */
/* h1 slash: use #6E7F8A (3.59 — passes the 3:1 large-text rule) */
```

Other a11y items:

- **No semantics.** Both the book and the wall cards are `<div>` soup. Wrap the book in `role="table"` / `role="row"` / `role="columnheader"` / `role="cell"`, or use a real `<table>`. Wall cards → `<article>` with a heading.
- **Nothing announces updates.** Mid price, spread, and the wall count change silently. Add `aria-live="polite"` (and `aria-atomic="true"`) to `#mid-price` and `#wall-count`, and nothing else — announcements on the whole board would be a screen-reader flood.
- **Wall status is styling-only.** With `.wall-tag{display:none}`, "this level is a wall" exists only as a background tint and an inset border, plus a `title` attribute on the row — invisible to keyboard and touch. Either show the tag or add visually-hidden text: `<span class="sr-only">Large order: </span>`.
- **Decorative mascot has a description.** The trust-panel `<img alt="Yeti Watch mascot">` is decorative → `alt=""`. (The header one is already `alt=""`, correctly.)
- No `prefers-reduced-motion` guard for the `.depth-bar` / `.book-row` transitions (minor, but one media query fixes it).

---

# Code hygiene (minor but worth 20 minutes)

| Item | Detail |
|---|---|
| `U` | Assigned in `H()` (`U = e.complete`) and never read. Dead. |
| `we()` / `W()` | Byte-identical implementations of "format age". One is dead weight. |
| `.wall-tag` | Created by `z()`, hidden by `display:none`. Either use it or delete both sides. |
| `Ce()` / `ee()` | Two implementations of the same price-level aggregation with subtle divergence (episode version applies `v[side]` filtering and clears `S` each call; `Ce()` doesn't). They will drift. Extract one `aggregate(orders)`. |
| `Se()` Filled branch | Unreachable — the feed never emits `Filled` / `fully_filled` (F-01). |
| `console.log` on every scan | Ships to production, three lines per 10 s forever. Gate behind a `DEBUG` flag. |
| Two tabs | No leader election; both poll and both write. |

**Genuinely good things I want to name:** every dynamic string goes through `textContent` (no `innerHTML` with data → no XSS path, and this is the kind of app where that's easy to get wrong); order IDs are kept as strings (`String(n.order_id)`), which matters because these IDs are 38-digit and would silently lose precision as `Number`; the IndexedDB `onblocked` case, the 15 s `AbortController` timeout, the `4000`-row retention caps, and the "storage unavailable → session only" fallback are all thoughtful. The visual system (grid, depth bars, wall tint) is genuinely nice work.

---

# Suggested order of work

**This week (correctness — the product is wrong without these)**
1. **F-01** fill detection via `original − remaining`. Nothing else matters until the "no fill" claim is true.
2. **F-02** 30-min first-load backfill, so no visitor sees "0% coverage" on every card.
3. **F-04** error + staleness banner and backoff.

**Next (cost and speed — big wins, small diffs)**
4. **F-05** `D = 500`, bisect only on full pages → 36 → 6 requests/min.
5. **F-06** visibility pause.
6. **F-13** mascot → 192 px WebP (~2.1 MB → ~10 kB).
7. **F-14** `immutable` cache for `/assets/*`.

**Then (polish)**
8. **F-22** contrast palette swap (one `:root` edit, measurably fixes AA).
9. **F-16** stop rebuilding the wall list every second.
10. **F-17** fix the stale "Pool trust" HTML, **F-18** favicon + 404 + meta.
11. **F-07** price-at-cancel attribution — this is the one that makes the "bluff" story *sharper*, not just more correct.

**Strategic:** move aggregation into the Worker (Cron Trigger ingesting `order_updates` into D1, `/api/walls` served to all visitors). That fixes F-02's root cause, makes the headline number a market fact rather than a per-browser artifact, drops per-visitor traffic by ~90%, and gives you control when the public indexer rate-limits you.

---

# Addendum — findings from building the server-side fix

Two further defects surfaced while porting the tracker to a Worker. Both are in the
current client code.

## F-23 · `originalQuantity` is overwritten on every update, so "Total order quantity" undercounts

`original_quantity` in the indexer feed is **per-event**, not the lifetime original.
On a `Modified` row it equals the *previous* remaining. Captured live:

```
Placed     original 8165.9  remaining 7877.0
Modified   original 7877.0  remaining 2706.5     ← original == previous remaining
Canceled   original 2706.5  remaining 2706.5
```

The order's true original is **8165.9**; it filled **5459.4** before it was pulled. But
`Me()` does:

```js
d(n.original_quantity) > 0 && (s.originalQuantity = d(n.original_quantity));
```

so by the time it's cancelled, `s.originalQuantity` is `2706.5`. Every wall card that
sums `totalQuantity` from `originalQuantity` therefore **reports roughly a third of the
real size** for any wall that took fills before it was pulled — which is exactly the
interesting population. It also breaks the 99.9%-filled heuristic in `X()`, because
`filledQuantity` is being compared against a denominator that keeps shrinking.

**Fix:** treat the first observed `original_quantity` as the lifetime original and never
overwrite it; derive `filled = first_original − remaining`.

## F-24 · "Cancelled, no fill" is claimed for orders the tracker never saw alive

`te()` requires the order to have rested 10 s, computed as
`completedAt − firstSeen`. For an order whose first observed event *is* the cancel,
`firstSeen == completedAt`, so it's excluded — good. But an order first observed halfway
through its life (already partially filled before tracking began) passes: `filledQuantity`
reads 0 because nothing was seen shrinking, so it is reported as a clean "no fill" cancel
even though it may have been eaten alive before Yeti started looking.

**Fix:** only make the claim for orders observed from birth (first event was `Placed`) and
seen resting (`saw_active`). Everything else belongs in a separate, muted
`cancelledUnverified` bucket. Both columns are in the shipped schema.

**Measured impact:** in a 30-minute live sample, 3,085 orders were watched from birth and
28 were not — so the inflation here is small *once you backfill 30 minutes* (F-02). It
matters most on exactly the case the current build creates: a fresh visitor with a
2-minute window, where most walls are mid-life and the "no fill" claim is unfounded.
