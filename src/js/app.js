// Yeti Watch — SUI/USDC wall tracker
// ---------------------------------------------------------------------------
// Fixes applied in this file (see CHANGELOG.md for the audit mapping):
//   F-01  fills come from original_quantity - remaining_quantity, not
//         filled_quantity (the indexer sends 0.0 on every row)
//   F-02  30-minute lookback instead of 120s (or the server's own window)
//   F-03  TRACK_MIN 250 -> 25, so coverage can actually reach 100%
//   F-04  connection/staleness banner instead of a silent dead panel
//   F-05  API_LIMIT 100 -> 500: one request where it used to take six
//   F-06  polling pauses while the tab is hidden
//   F-07  price frozen at completion, so history can't migrate buckets
//   F-11  a failed scan no longer wipes the headline number
//   F-12  memory trim runs even when IndexedDB is unavailable
//   F-16  wall list renders only when data changes (+ a 1s ticker for ages)
//   F-19  prices to 6 significant digits, spread in bps, WALL badge visible
//   F-23  original_quantity is per-event: the first value is the lifetime one
//   F-24  "no fill" only claimed for orders watched from birth and seen resting
// Plus: optional server mode. If /api/summary responds (Worker deployed), the
// market-wide aggregate is used; otherwise everything falls back to the
// per-browser tracker, so this build works on plain static hosting too.
// ---------------------------------------------------------------------------

const API = 'https://deepbook-indexer.mainnet.mystenlabs.com';
// Set VITE_SERVER_API='' (or 'false') to build a static-only bundle that never
// probes for the Worker. Left unset, the app auto-detects it once at startup.
const SERVER_API = (() => {
  try {
    const v = import.meta.env?.VITE_SERVER_API;
    if (v === '' || v === 'false') return null;
    if (typeof v === 'string' && v.length) return v;
  } catch {
    /* not running under Vite */
  }
  return '/api';
})();

// A failed probe costs one 404 in the console, so retry rarely. A successful
// one is re-checked on the same cadence in case the Worker goes away.
const SERVER_RETRY_MS = 5 * 60 * 1000;
const SERVER_MAX_AGE_MS = 90 * 1000;       // server data older than this is ignored (ticks are ~5s)
const SERVER_WARN_MS = 30 * 1000;          // ...and older than this earns a visible warning
const SERVER_RECHECK_FAST_MS = 30 * 1000;  // while the server isn't ready, look again soon

const POOL = 'SUI_USDC';
const DEPTH = 12, BOOK_DEPTH = 100;
const MARKET_POLL_MS = 3000, LIFECYCLE_POLL_MS = 10000, TICK_MS = 1000;

const WALL_MIN = { asks: 5000, bids: 10000 };
const TRACK_MIN = 25;                       // F-03
const CANCEL_NO_FILL_DWELL_MS = 10 * 1000;

const API_LIMIT = 500;                      // F-05
const INITIAL_LOOKBACK_SECONDS = 1800;      // F-02: 30 min
const OVERLAP_SECONDS = 30;
const MAX_SPLIT_DEPTH = 8, REQUEST_TIMEOUT_MS = 15000;
const HISTORY_MS = 30 * 60 * 1000;
const SCAN_FLOOR_SECONDS = Math.floor(HISTORY_MS / 1000);
const EPISODE_GAP_MS = 5 * 60 * 1000;

// v3: the stored schema changed (lifetimeQuantity / cancelPrice). Bumping the
// name discards data written by the buggy model rather than mixing the two.
const DB_NAME = 'yeti-watch-tracker-v3', DB_VERSION = 1;
const MAX_TRACKED_ORDERS = 12000, MAX_ORDER_EVENTS = 30000, MAX_SAVED_TRADES = 20000;

const STALE_MS = 15000, DEAD_MS = 60000;

// F-08: trades used to be the only fill signal, so the client polled /trades on
// every scan (6 requests/min) and usually got an empty array back. Fills now
// come from the quantity delta, so trades are no longer needed here — the
// Worker stores them for future use. Flip this if you want the extra signal.
const ENABLE_TRADES = false;

const $ = id => document.getElementById(id);

const elements = {
  bookNote: $('book-note'),
  srStatus: $('sr-status'),
  price: $('mid-price'),
  priceAsOf: $('price-asof'),
  asks: $('asks'),
  bids: $('bids'),
  spread: $('spread'),
  spreadBps: $('spread-bps'),
  trustScore: $('trust-score'),
  trustNote: $('trust-note'),
  wallList: $('wall-list'),
  wallCount: $('wall-count'),
  banner: $('status-banner')
};

// ---------- FORMATTING ----------

const num = (v, d = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};

const round8 = v => Math.round(Number(v) * 1e8) / 1e8;

// F-19: 8 decimals on a sub-dollar pair is noise. Scale to ~6 significant
// digits, clamped, so the column stays aligned (all book prices share a
// magnitude, so they end up with identical decimal counts).
function formatPrice(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n === 0) return '---';

  const magnitude = Math.floor(Math.log10(Math.abs(n)));
  const decimals = Math.min(8, Math.max(4, 6 - 1 - magnitude));

  return n.toFixed(decimals);
}

const formatQty = v => Number(v).toLocaleString('en-US', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2
});

function formatBps(spread, mid) {
  if (!Number.isFinite(spread) || !Number.isFinite(mid) || mid <= 0) return '';
  return `${((spread / mid) * 10000).toFixed(2)} bps`;
}

const compact = n =>
  n >= 1e6 ? (n / 1e6).toFixed(1) + 'M'
    : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k'
      : String(Math.round(n));

function formatAge(ts, now = Date.now()) {
  const s = Math.max(0, Math.floor((now - normalizeTimestampMs(ts, now)) / 1000));

  if (s < 60) return `${s}s`;

  const m = Math.floor(s / 60);
  return m < 60
    ? `${m}m ${s % 60}s`
    : `${Math.floor(m / 60)}h ${m % 60}m`;
}

// ---------- TIMESTAMPS (F-10) ----------

function normalizeTimestampMs(value, fallback = Date.now()) {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : fallback;
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      value = Number(trimmed);
    } else {
      const ms = Date.parse(trimmed);
      return Number.isFinite(ms) ? ms : fallback;
    }
  }

  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;

  // explicit thresholds instead of >1e11 / >1e14 heuristics
  if (n < 1e11) return n * 1000;   // seconds
  if (n > 1e14) return n / 1000;   // microseconds
  return n;                        // milliseconds
}

const sideFromType = t => (t === 'sell' ? 'asks' : t === 'buy' ? 'bids' : null);

function normalizeStatus(s) {
  const v = String(s || '').toLowerCase();

  if (['placed', 'modified', 'active'].includes(v)) return 'Active';
  if (['canceled', 'cancelled'].includes(v)) return 'Canceled';
  if (['filled', 'fully_filled'].includes(v)) return 'Filled';

  return s ? String(s) : 'Unknown';
}

// ---------- STATE ----------

let db = null;
let storageReady = false;
let marketBusy = false;
let lifecycleBusy = false;
let lifecyclePolls = 0;
let latestBook = null;
let showAllOpen = false;
let serverBook = null;            // book that arrives inside /api/state
let serverBookAt = 0;
let openWallKeys = new Set();     // hysteresis memory for the open-wall list
let lastAnnounceAt = 0;
const WALL_EXIT_RATIO = 0.8;      // a wall leaves the list below 80% of its threshold
const SERVER_POLL_MS = 5000;      // matches the server's ~5s tick
const ANNOUNCE_EVERY_MS = 60 * 1000;          // open-wall list: top 6 by default, all on request
const OPEN_PREVIEW = 6;
const OPEN_MAX = 30;

let serverMode = false;
let serverSummary = null;
let serverWalls = null;
let serverTriedAt = 0;

let lastMarketOkAt = 0;
let lastIngestOkAt = 0;

let lastGoodHeadline = null;      // F-11
let lastRenderSignature = '';

const trackedOrders = new Map();
const knownOrderEvents = new Set();
const knownTradeIds = new Set();
const makerTrades = new Map();
const wallEpisodes = new Map();

// ---------- INDEXEDDB ----------

function openDatabase() {
  return new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) {
      return reject(new Error('IndexedDB is unavailable.'));
    }

    const req = indexedDB.open(DB_NAME, DB_VERSION);

    req.onupgradeneeded = () => {
      const d = req.result;

      [
        ['orders', 'orderId'],
        ['orderEvents', 'eventKey'],
        ['trades', 'tradeId'],
        ['wallEpisodes', 'episodeId'],
        ['meta', 'key']
      ].forEach(([name, key]) => {
        if (!d.objectStoreNames.contains(name)) {
          d.createObjectStore(name, { keyPath: key });
        }
      });
    };

    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB open failed.'));
    req.onblocked = () => reject(new Error('Close other Yeti Watch tabs and reload.'));
  });
}

const dbGet = (store, key) =>
  !db ? Promise.resolve(undefined) : new Promise((res, rej) => {
    const r = db.transaction(store, 'readonly').objectStore(store).get(key);
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });

const dbGetAll = store =>
  !db ? Promise.resolve([]) : new Promise((res, rej) => {
    const r = db.transaction(store, 'readonly').objectStore(store).getAll();
    r.onsuccess = () => res(r.result || []);
    r.onerror = () => rej(r.error);
  });

const dbPutMany = (store, rows) =>
  (!db || !rows.length) ? Promise.resolve() : new Promise((res, rej) => {
    const t = db.transaction(store, 'readwrite');
    const s = t.objectStore(store);

    rows.forEach(r => s.put(r));

    t.oncomplete = () => res();
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error || new Error('Write aborted'));
  });

async function pruneStore(store, max, keyField, timeField) {
  const rows = await dbGetAll(store);

  if (rows.length <= max) return [];

  rows.sort((a, b) => num(b[timeField]) - num(a[timeField]));

  const gone = rows.slice(max).map(r => r[keyField]);

  await new Promise((res, rej) => {
    const t = db.transaction(store, 'readwrite');
    const s = t.objectStore(store);

    gone.forEach(k => s.delete(k));

    t.oncomplete = () => res();
    t.onerror = () => rej(t.error);
  });

  return gone;
}

async function initializeStorage() {
  try {
    db = await openDatabase();

    const [orders, events, trades, episodes] = await Promise.all([
      dbGetAll('orders'),
      dbGetAll('orderEvents'),
      dbGetAll('trades'),
      dbGetAll('wallEpisodes')
    ]);

    orders.forEach(o => trackedOrders.set(String(o.orderId), o));
    events.forEach(e => knownOrderEvents.add(e.eventKey));
    trades.forEach(t => {
      knownTradeIds.add(String(t.tradeId));
      indexMaker(t);
    });
    episodes.forEach(e => wallEpisodes.set(String(e.episodeId), e));

    console.log('Yeti Watch history restored', {
      orders: orders.length,
      events: events.length,
      trades: trades.length,
      episodes: episodes.length
    });

  } catch (e) {
    db = null;

    console.warn('Yeti Watch: storage unavailable, tracking this session only.', e);

  } finally {
    storageReady = true;
  }
}

// ---------- API ----------

async function getJSON(url, timeoutMs = REQUEST_TIMEOUT_MS) {
  const c = new AbortController();
  const timer = setTimeout(() => c.abort(), timeoutMs);

  try {
    const r = await fetch(url, { signal: c.signal });

    if (!r.ok) throw new Error(`HTTP ${r.status}: ${url}`);

    const body = await r.json();

    if (body && typeof body === 'object' && Array.isArray(body.value)) {
      return body.value;
    }

    return body;

  } catch (e) {
    throw e.name === 'AbortError'
      ? new Error(`Request timed out: ${url}`)
      : e;

  } finally {
    clearTimeout(timer);
  }
}

const indexer = path => getJSON(`${API}${path}`);
const server = path => getJSON(`${SERVER_API}${path}`, 5000);

async function fetchCompleteTimeRange(endpoint, start, end, depth = 0) {
  const q = new URLSearchParams({
    start_time: String(start),
    end_time: String(end),
    limit: String(API_LIMIT)
  });

  const rows = await indexer(`/${endpoint}/${POOL}?${q}`);

  if (!Array.isArray(rows)) {
    throw new Error(`Unexpected ${endpoint} response.`);
  }

  if (rows.length < API_LIMIT) {
    return { rows, complete: true, saturated: 0 };
  }

  if (start >= end || depth >= MAX_SPLIT_DEPTH) {
    console.warn(`Yeti Watch: ${endpoint} hit its result limit.`, { start, end, depth });
    return { rows, complete: false, saturated: 1 };
  }

  const mid = Math.floor((start + end) / 2);

  // split branches run concurrently — the old code awaited them in series
  const [a, b] = await Promise.all([
    fetchCompleteTimeRange(endpoint, start, mid, depth + 1),
    fetchCompleteTimeRange(endpoint, mid + 1, end, depth + 1)
  ]);

  return {
    rows: [...a.rows, ...b.rows],
    complete: a.complete && b.complete,
    saturated: a.saturated + b.saturated
  };
}

const normalizeLevels = lv =>
  lv.map(([p, q]) => ({ price: Number(p), quantity: Number(q) }))
    .filter(l => Number.isFinite(l.price) && Number.isFinite(l.quantity));

async function fetchMarketBook() {
  // In server mode the Worker serves the book from its own snapshot, cached at
  // the edge — every visitor then shares one upstream request instead of each
  // polling the indexer directly.
  let raw;

  if (serverMode && serverBook && Date.now() - serverBookAt < 15000) {
    raw = {
      asks: serverBook.asks.map(l => [l.price, l.quantity]),
      bids: serverBook.bids.map(l => [l.price, l.quantity]),
      timestamp: serverBook.fetchedAt
    };
  }

  if (!raw) raw = await indexer(`/orderbook/${POOL}?level=2&depth=${BOOK_DEPTH}`);

  const book = {
    asks: normalizeLevels(raw.asks || []),
    bids: normalizeLevels(raw.bids || []),
    ts: normalizeTimestampMs(raw.timestamp, Date.now())
  };

  if (!book.asks.length || !book.bids.length) {
    throw new Error('Order book is empty.');
  }

  book.asks.sort((a, b) => a.price - b.price);
  book.bids.sort((a, b) => b.price - a.price);

  return book;
}

// ---------- SERVER MODE ----------

async function fetchServerData() {
  // Gate all retries — previously this only throttled when serverMode was
  // true, so a static deployment re-probed /api on every 3s poll.
  if (!SERVER_API) return;
  // keep a working server view fresh (the ticker updates it every ~5s)
  if (Date.now() - serverTriedAt < (serverMode ? SERVER_POLL_MS - 500 : SERVER_RETRY_MS)) return;

  serverTriedAt = Date.now();

  try {
    // ONE request for summary + walls + book (was three), so each open tab costs a
    // third of the Worker requests
    const state = await server('/state');
    const summary = state && state.summary;
    const walls = state && state.walls;

    if (!summary || !walls) throw new Error('incomplete /state');

    if (state.book && Array.isArray(state.book.asks) && state.book.asks.length) {
      serverBook = state.book;
      serverBookAt = Date.now();
    }

    if (!summary || typeof summary.cancelledNoFill !== 'number') {
      throw new Error('no server summary');
    }

    // A zeroed or half-empty API reply must not replace a working local tracker.
    // Server mode needs a stored book snapshot AND a recent successful ingest.
    const ingestAge = Number.isFinite(summary.lastIngestOkAt)
      ? Date.now() - summary.lastIngestOkAt
      : Infinity;

    if (!Number.isFinite(summary.asOf) || ingestAge > SERVER_MAX_AGE_MS) {
      throw new Error('server data not ready or stale');
    }

    serverSummary = summary;
    serverWalls = walls;
    serverMode = true;
  } catch {
    // Static hosting, or the Worker isn't deployed — expected. Stay local.
    serverMode = false;
    serverSummary = null;
    serverWalls = null;
    // not ready yet (e.g. first backfill still running): re-probe in 30s, not 5 min
    serverTriedAt = Date.now() - (SERVER_RETRY_MS - SERVER_RECHECK_FAST_MS);
  }
}

// ---------- INDIVIDUAL ORDERS ----------

const eventKey = e => [
  e.event_digest || e.digest || '',
  e.order_id,
  e.status,
  e.timestamp,
  e.original_quantity ?? '',
  e.filled_quantity ?? '',
  e.remaining_quantity ?? '',
  e.price ?? ''
].join('|');

function createOrder(e, side) {
  const orig = num(e.original_quantity, num(e.remaining_quantity));
  const rem = Number.isFinite(Number(e.remaining_quantity))
    ? Number(e.remaining_quantity)
    : orig;
  const t = normalizeTimestampMs(e.timestamp, Date.now());

  // F-24: only an order we catch at birth with its full size resting can be
  // honestly called "cancelled with no fill" later.
  const born = normalizeStatus(e.status) === 'Active'
    && Math.abs(round8(orig) - round8(rem)) < 1e-8;

  return {
    orderId: String(e.order_id),
    side,
    price: num(e.price),
    // F-23: this is the LIFETIME original. It is never overwritten.
    lifetimeQuantity: orig,
    remainingQuantity: rem,
    filledQuantity: 0,
    cancelledQuantity: 0,
    matchedVolume: 0,
    matchedTradeIds: [],
    cancelPrice: null,
    status: 'Active',
    sawActive: normalizeStatus(e.status) === 'Active' ? 1 : 0,
    fullLife: born ? 1 : 0,
    firstSeen: t,
    lastUpdatedAt: t,
    completedAt: null
  };
}

// F-01: the only reliable fill signal. `filled_quantity` is 0.0 on every row.
function syncFill(o) {
  const fromQuantity = Math.max(
    0,
    round8(o.lifetimeQuantity - num(o.remainingQuantity, o.lifetimeQuantity))
  );

  o.filledQuantity = Math.min(
    o.lifetimeQuantity,
    Math.max(fromQuantity, num(o.matchedVolume))
  );
}

function applyOrderUpdate(e) {
  const t = normalizeTimestampMs(e.timestamp, Date.now());
  const status = normalizeStatus(e.status);
  const price = num(e.price, NaN);

  const id = String(e.order_id);
  let o = trackedOrders.get(id);

  if (!o) {
    const side = sideFromType(e.type);
    const size = num(e.original_quantity, num(e.remaining_quantity));

    if (!side || size < TRACK_MIN) return null;

    o = createOrder(e, side);
    trackedOrders.set(id, o);
  }

  if (t < o.lastUpdatedAt) return o;

  if (Number.isFinite(price) && price > 0) o.price = price;
  if (status === 'Active') o.sawActive = 1;

  const rem = Number(e.remaining_quantity);

  if (Number.isFinite(rem)) {
    o.remainingQuantity = rem;
    syncFill(o);
  }

  o.lastUpdatedAt = t;

  if (status === 'Canceled' || status === 'Filled') {
    const complete = o.lifetimeQuantity > 0
      && o.filledQuantity >= o.lifetimeQuantity * 0.999;

    o.status = (status === 'Filled' || complete) ? 'Filled' : 'Canceled';
    o.completedAt = t;

    // F-07: freeze the price here. A later repricing must not move this
    // order's history into a different bucket.
    o.cancelPrice = Number.isFinite(price) && price > 0 ? price : o.price;

    if (o.status === 'Filled') {
      o.remainingQuantity = 0;
      o.cancelledQuantity = 0;
    } else {
      o.cancelledQuantity = Math.max(0, o.lifetimeQuantity - o.filledQuantity);
    }

  } else if (status === 'Active') {
    o.status = 'Active';
    o.completedAt = null;
    o.cancelPrice = null;
    o.cancelledQuantity = 0;
    o.remainingQuantity = Math.max(0, o.lifetimeQuantity - o.filledQuantity);
  }

  return o;
}

function indexMaker(t) {
  if (!t.makerOrderId) return;

  if (!makerTrades.has(t.makerOrderId)) {
    makerTrades.set(t.makerOrderId, new Map());
  }

  makerTrades.get(t.makerOrderId).set(String(t.tradeId), t);
}

function applyTrade(o, t) {
  if (o.matchedTradeIds.includes(String(t.tradeId))) return false;

  o.matchedTradeIds.push(String(t.tradeId));
  o.matchedVolume += t.baseVolume;
  syncFill(o);

  return true;
}

function processOrderUpdates(updates) {
  const rows = [...updates].sort(
    (a, b) => normalizeTimestampMs(a.timestamp) - normalizeTimestampMs(b.timestamp)
  );

  const changed = new Set();
  const newKeys = [];

  for (const e of rows) {
    if (!e.order_id || !e.status) continue;

    const key = eventKey(e);

    if (knownOrderEvents.has(key)) continue;

    const o = applyOrderUpdate(e);

    knownOrderEvents.add(key);
    newKeys.push({ eventKey: key, timestamp: normalizeTimestampMs(e.timestamp) });

    if (o) changed.add(o);
  }

  return { changed, newKeys };
}

function processTrades(trades) {
  const rows = [...trades].sort(
    (a, b) => normalizeTimestampMs(a.timestamp) - normalizeTimestampMs(b.timestamp)
  );

  const fresh = [];
  const changed = new Set();

  for (const t of rows) {
    const id = String(t.trade_id || '');

    if (!id || knownTradeIds.has(id)) continue;

    const vol = num(t.base_volume);

    if (vol <= 0) continue;

    const rec = {
      tradeId: id,
      timestamp: normalizeTimestampMs(t.timestamp, Date.now()),
      makerOrderId: String(t.maker_order_id || ''),
      baseVolume: vol,
      price: num(t.price)
    };

    knownTradeIds.add(id);
    fresh.push(rec);
    indexMaker(rec);

    const o = trackedOrders.get(rec.makerOrderId);

    if (o && applyTrade(o, rec)) changed.add(o);
  }

  return { fresh, changed };
}

// ---------- LIFECYCLE SCAN ----------

async function getScanStart(now) {
  const cp = await dbGet('meta', 'lastScanSecond');

  if (!cp || !Number.isFinite(Number(cp.value))) {
    // F-02: full 30-min backfill on first run (was 120 seconds).
    // Only when we are the source of truth — in server mode the Worker
    // already holds the history, so the local tracker starts live.
    const lookback = serverMode ? 120 : INITIAL_LOOKBACK_SECONDS;
    return Math.max(0, now - lookback);
  }

  return Math.max(
    now - SCAN_FLOOR_SECONDS,
    Math.max(0, Math.min(now, Number(cp.value)) - OVERLAP_SECONDS)
  );
}

async function fetchAndProcessLifecycle(now) {
  const start = await getScanStart(now);

  const updates = await fetchCompleteTimeRange('order_updates', start, now);

  // F-08: trades are enrichment only now. In server mode the Worker already
  // stores them, so the browser doesn't need to spend the requests.
  let tradeResult = { rows: [], complete: true, saturated: 0 };

  if (ENABLE_TRADES && !serverMode) {
    try {
      tradeResult = await fetchCompleteTimeRange('trades', start, now);
    } catch (e) {
      console.warn('Yeti Watch: trades fetch failed', e);
    }
  }

  const up = processOrderUpdates(updates.rows);
  const tr = processTrades(tradeResult.rows);

  const changed = new Set([...up.changed, ...tr.changed]);

  await dbPutMany('orders', [...changed]);
  await dbPutMany('orderEvents', up.newKeys);
  await dbPutMany('trades', tr.fresh);

  const complete = updates.complete && tradeResult.complete;

  if (complete) {
    await dbPutMany('meta', [{ key: 'lastScanSecond', value: now }]);
  }

  return {
    newEvents: up.newKeys.length,
    newTrades: tr.fresh.length,
    changed: changed.size,
    complete,
    saturated: updates.saturated + tradeResult.saturated
  };
}

// ---------- AGGREGATION ----------

// F-07: a completed order reports at the price it was cancelled at, not the
// last price it ever saw.
const bucketPrice = o =>
  (o.status === 'Active' ? o.price : (o.cancelPrice ?? o.price));

const priceKey = (side, price) => `${side}|${Number(price).toFixed(8)}`;

// F-24: the strongest claim we're entitled to make.
function qualifiesNoFill(o) {
  if (o.status !== 'Canceled') return false;
  if (num(o.filledQuantity) > 0) return false;
  if (num(o.cancelledQuantity) <= 0) return false;
  if (!o.fullLife || !o.sawActive) return false;
  if (num(o.lifetimeQuantity) < WALL_MIN[o.side]) return false;

  const end = normalizeTimestampMs(o.completedAt, normalizeTimestampMs(o.lastUpdatedAt));
  const start = normalizeTimestampMs(o.firstSeen, end);

  return end - start >= CANCEL_NO_FILL_DWELL_MS;
}

const isUnverified = o =>
  o.status === 'Canceled' &&
  num(o.filledQuantity) === 0 &&
  num(o.cancelledQuantity) > 0 &&
  (!o.fullLife || !o.sawActive);

function emptyBucket(side, price) {
  return {
    side,
    price,
    n: 0,
    open: 0,
    openQty: 0,
    orig: 0,
    filled: 0,
    cxNoFill: 0,
    cxPartial: 0,
    cxUnverified: 0,
    openFirst: Infinity,
    last: 0
  };
}

function accumulate(bucket, o) {
  bucket.n++;
  bucket.orig += num(o.lifetimeQuantity);
  bucket.filled += num(o.filledQuantity);
  bucket.last = Math.max(bucket.last, normalizeTimestampMs(o.lastUpdatedAt));

  if (o.status === 'Active') {
    bucket.open++;
    bucket.openQty += num(o.remainingQuantity);
    bucket.openFirst = Math.min(
      bucket.openFirst,
      normalizeTimestampMs(o.firstSeen, normalizeTimestampMs(o.lastUpdatedAt))
    );
  } else if (o.status === 'Canceled') {
    if (num(o.filledQuantity) > 0) {
      bucket.cxPartial += num(o.cancelledQuantity);
    } else if (qualifiesNoFill(o)) {
      bucket.cxNoFill += num(o.cancelledQuantity);
    } else if (isUnverified(o)) {
      bucket.cxUnverified += num(o.cancelledQuantity);
    }
  }
}

function groupOrders() {
  const cutoff = Date.now() - HISTORY_MS;
  const m = new Map();

  for (const o of trackedOrders.values()) {
    if (o.status !== 'Active' && normalizeTimestampMs(o.lastUpdatedAt) < cutoff) continue;

    const price = bucketPrice(o);
    const k = priceKey(o.side, price);
    let g = m.get(k);

    if (!g) {
      g = emptyBucket(o.side, price);
      m.set(k, g);
    }

    accumulate(g, o);
  }

  return m;
}

function rebuildWallEpisodes() {
  const cutoff = Date.now() - HISTORY_MS;

  const eligible = [...trackedOrders.values()]
    .filter(o => o.status === 'Active' || normalizeTimestampMs(o.lastUpdatedAt) >= cutoff)
    .sort((a, b) =>
      normalizeTimestampMs(a.firstSeen) - normalizeTimestampMs(b.firstSeen)
    );

  const next = new Map();

  for (const o of eligible) {
    const price = bucketPrice(o);
    const base = priceKey(o.side, price);

    let episode = [...next.values()]
      .filter(e => priceKey(e.side, e.price) === base)
      .filter(e => {
        const gap = normalizeTimestampMs(o.firstSeen) - normalizeTimestampMs(e.last);
        return gap >= -EPISODE_GAP_MS && gap <= EPISODE_GAP_MS;
      })
      .sort((a, b) => b.last - a.last)[0];

    if (!episode) {
      const first = normalizeTimestampMs(o.firstSeen);
      episode = emptyBucket(o.side, price);
      episode.episodeId = `${base}|${first}|${o.orderId}`;
      episode.last = first;
      next.set(episode.episodeId, episode);
    }

    accumulate(episode, o);
  }

  wallEpisodes.clear();
  next.forEach((episode, id) => wallEpisodes.set(id, episode));

  return wallEpisodes;
}

// ---------- VIEW MODEL ----------
// One shape, two sources: the Worker (market-wide) or this browser (fallback).

const sideLabel = s => (s === 'asks' ? 'Sell wall' : 'Buy wall');

function historyLabel(h) {
  const cancelled = h.cxNoFill + h.cxPartial + h.cxUnverified;

  if (h.openQty > 0 && cancelled > 0) return ['Part cancelled, rest open', 'wall-mixed'];
  if (h.filled > 0 && cancelled > 0) return ['Part filled, rest cancelled', 'wall-mixed'];
  if (h.filled > 0 && cancelled === 0) return ['Fully executed', 'wall-filled'];
  if (cancelled > 0 && h.filled === 0 && h.cxNoFill > 0) return ['Cancelled, no fill', 'wall-suspected'];
  if (cancelled > 0 && h.filled === 0) return ['Cancelled · unverified', 'wall-muted'];

  return ['Historical activity', 'wall-active'];
}

// Wall levels from the live book, with hysteresis: a level enters at the threshold
// but only leaves below 80% of it. A level hovering around 10,000 SUI used to flip
// in and out every few seconds, so the "open walls" count jumped around.
function wallLevelsFromBook() {
  const out = [];
  const next = new Set();

  for (const side of ['asks', 'bids']) {
    latestBook[side].forEach((l, rank) => {
      const k = priceKey(side, l.price);
      const min = WALL_MIN[side];

      if (l.quantity >= min || (openWallKeys.has(k) && l.quantity >= min * WALL_EXIT_RATIO)) {
        out.push({ side, price: l.price, qty: l.quantity, rank });
        next.add(k);
      }
    });
  }

  openWallKeys = next;
  return out;
}

function bookMid() {
  if (!latestBook || !latestBook.asks.length || !latestBook.bids.length) return null;
  return (latestBook.asks[0].price + latestBook.bids[0].price) / 2;
}

// distance from the mid price, as a percentage, plus whether the level sits beyond
// the rows the order book table actually shows
function wallPlacement(side, price, rank) {
  const mid = bookMid();
  return {
    distPct: mid ? Math.abs(price - mid) / mid * 100 : null,
    rank: Number.isFinite(rank) ? rank : null,
    beyondTable: Number.isFinite(rank) ? rank >= DEPTH : false
  };
}

// Tracked can exceed what is on the book when an order was cancelled or filled but
// its event hasn't arrived yet. Capping that at 100% read as "fully covered".
const exceedsBook = (trackedQty, bookQty) => trackedQty > bookQty * 1.05;


function viewFromServer(sum, walls) {
  // Open walls come from the LIVE book (refreshed every few seconds) with the
  // server's per-order tracking joined on by price. The server snapshot is up to a
  // minute old, so using it alone hid brand-new walls and used its own threshold.
  const srv = new Map((walls.open || []).map(w => [
    priceKey(w.side === 'ask' ? 'asks' : 'bids', w.price), w
  ]));
  const liveOk = latestBook && lastMarketOkAt && (Date.now() - lastMarketOkAt) < 20000;

  const levels = liveOk
    ? wallLevelsFromBook()
    : (walls.open || []).map(w => ({
      side: w.side === 'ask' ? 'asks' : 'bids', price: w.price, qty: w.bookQuantity, rank: w.rank
    }));

  levels.sort((a, b) => b.qty - a.qty);

  const open = levels.slice(0, showAllOpen ? OPEN_MAX : OPEN_PREVIEW).map(l => {
    const w = srv.get(priceKey(l.side, l.price));
    const tracked = w && w.trackedOrders > 0;
    const exceeds = tracked && exceedsBook(w.trackedQuantity, l.qty);

    return {
      side: l.side,
      price: l.price,
      qty: l.qty,
      ...wallPlacement(l.side, l.price, l.rank),
      trackedOrders: tracked ? w.trackedOrders : 0,
      trackedQty: tracked ? w.trackedQuantity : 0,
      trackedExceedsBook: Boolean(exceeds),
      coveragePct: tracked && !exceeds && l.qty > 0
        ? Math.min(100, Math.round((w.trackedQuantity / l.qty) * 100)) : null,
      oldestActiveAt: tracked ? w.oldestActiveAt : null,
      // no tracked orders: either brand new (not in the server snapshot yet) or
      // already resting before Yeti began watching. Say which, not a blank card.
      untracked: tracked ? null : (w ? 'older' : 'new'),
      trackingSince: walls.open && walls.open[0] ? walls.open[0].trackingSince : null
    };
  });

  const history = (walls.history || []).slice(0, 8).map(h => ({
    side: h.side === 'ask' ? 'asks' : 'bids',
    price: h.price,
    n: h.ordersObserved,
    orig: h.totalQuantity,
    largest: h.largestOrder,
    filled: h.filledQuantity,
    cxNoFill: h.cancelledNoFill,
    cxPartial: h.cancelledPartial,
    cxUnverified: h.cancelledUnverified || 0,
    openQty: 0,
    open: 0,
    openFirst: Infinity,
    last: h.lastChange
  }));

  return {
    source: 'server',
    asOf: liveOk ? latestBook.ts : (sum.asOf ?? walls.asOf ?? null),
    open,
    openTotal: levels.length,
    history,
    historyMeta: {
      shown: history.length,
      levels: walls.historyLevels ?? history.length,
      spanMs: walls.historySpanMs ?? null
    },
    headline: {
      cancelledNoFill: sum.cancelledNoFill,
      cancelledNoFillSustained: sum.cancelledNoFillSustained,
      sustainedMs: sum.sustainedMs,
      cancelledPartial: sum.cancelledPartial,
      cancelledUnverified: sum.cancelledUnverified || 0,
      cancelOrders: sum.cancelOrders,
      unverifiedOrders: sum.cancelledUnverifiedOrders,
      openWalls: liveOk ? levels.length : sum.openWalls,
      ordersTracked: null,
      mid: sum.midPrice,
      spread: sum.spread,
      spreadBps: sum.spreadBps,
      staleMs: sum.staleMs
    }
  };
}

function viewFromLocal() {
  const groups = groupOrders();

  const levels = latestBook ? wallLevelsFromBook() : [];

  levels.sort((a, b) => b.qty - a.qty);

  const open = levels.slice(0, showAllOpen ? OPEN_MAX : OPEN_PREVIEW).map(l => {
    const g = groups.get(priceKey(l.side, l.price));
    const trackedQty = g ? g.openQty : 0;

    return {
      side: l.side,
      price: l.price,
      qty: l.qty,
      trackedOrders: g ? g.open : 0,
      ...wallPlacement(l.side, l.price, l.rank),
      trackedQty,
      trackedExceedsBook: Boolean(g && exceedsBook(trackedQty, l.qty)),
      coveragePct: l.qty > 0 && !(g && exceedsBook(trackedQty, l.qty))
        ? Math.min(100, Math.round((trackedQty / l.qty) * 100)) : null,
      oldestActiveAt: g && Number.isFinite(g.openFirst) ? g.openFirst : null
    };
  });

  const history = [...wallEpisodes.values()]
    .filter(g => {
      const cancelled = g.cxNoFill + g.cxPartial + g.cxUnverified;
      return g.orig >= WALL_MIN[g.side] && (cancelled > 0 || g.filled > 0);
    })
    .sort((a, b) => b.last - a.last)
    .slice(0, 8);

  const totals = { cancelledNoFill: 0, cancelledPartial: 0, cancelledUnverified: 0 };

  groups.forEach(g => {
    totals.cancelledNoFill += g.cxNoFill;
    totals.cancelledPartial += g.cxPartial;
    totals.cancelledUnverified += g.cxUnverified;
  });

  const bestAsk = latestBook ? latestBook.asks[0].price : NaN;
  const bestBid = latestBook ? latestBook.bids[0].price : NaN;
  const mid = (bestAsk + bestBid) / 2;

  return {
    source: 'local',
    asOf: latestBook ? latestBook.ts : null,
    open,
    openTotal: levels.length,
    history,
    headline: {
      ...totals,
      openWalls: levels.length,
      ordersTracked: trackedOrders.size,
      mid: Number.isFinite(mid) ? mid : null,
      spread: Number.isFinite(bestAsk - bestBid) ? bestAsk - bestBid : null,
      spreadBps: null,
      staleMs: lastMarketOkAt ? Date.now() - lastMarketOkAt : null
    }
  };
}

function buildView() {
  if (serverMode && serverSummary) return viewFromServer(serverSummary, serverWalls || { open: [], history: [] });
  return viewFromLocal();
}

// ---------- RENDER ----------

function addLine(container, item) {
  const span = document.createElement('span');

  if (typeof item === 'string') {
    span.textContent = item;
    container.appendChild(span);
    return;
  }

  // live-updating age, refreshed by the ticker instead of a full re-render
  span.dataset.ts = String(item.ts);
  span.className = 'ago';
  span.textContent = item.render();
  container.appendChild(span);
}

function addCard(title, status, cls, lines, srNote) {
  const c = document.createElement('div');
  c.className = 'wall-card';

  const h = document.createElement('div');
  h.className = 'wall-card-heading';

  const a = document.createElement('strong');
  a.textContent = title;

  const b = document.createElement('span');
  b.className = cls;
  b.textContent = status;

  if (srNote) {
    const sr = document.createElement('span');
    sr.className = 'sr-only';
    sr.textContent = ` ${srNote}`;
    b.appendChild(sr);
  }

  h.append(a, b);

  const d = document.createElement('div');
  d.className = 'wall-details';

  lines.forEach(l => addLine(d, l));

  c.append(h, d);
  elements.wallList.appendChild(c);
}

function renderWalls(view) {
  if (!elements.wallList) return;

  elements.wallList.innerHTML = '';

  if (view.openTotal > 0) {
    const bar = document.createElement('div');
    bar.className = 'wall-meta wall-meta-row';

    const label = document.createElement('span');
    label.textContent = view.open.length < view.openTotal
      ? `Open walls: ${view.open.length} largest of ${view.openTotal}`
      : `Open walls: all ${view.openTotal}`;
    bar.appendChild(label);

    if (view.openTotal > OPEN_PREVIEW) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'wall-toggle';
      btn.textContent = showAllOpen ? `Show top ${OPEN_PREVIEW}` : `Show all ${Math.min(view.openTotal, OPEN_MAX)}`;
      btn.addEventListener('click', () => {
        showAllOpen = !showAllOpen;
        renderAll({ force: true });
      });
      bar.appendChild(btn);
    }

    elements.wallList.appendChild(bar);
  }

  view.open.forEach(w => {
    const lines = [
      `Price: ${formatPrice(w.price)}`,
      `On the book: ${formatQty(w.qty)} SUI`
    ];

    if (Number.isFinite(w.distPct)) {
      lines.push(`${w.distPct.toFixed(2)}% from the mid price`
        + (w.beyondTable ? `, outside the ${DEPTH} levels shown in the order book` : ''));
    }

    if (w.trackedOrders > 0) {
      lines.push(`Orders Yeti saw here: ${w.trackedOrders} active (${formatQty(w.trackedQty)} SUI still open)`);
      lines.push(w.trackedExceedsBook
        ? 'Coverage unclear: tracked orders add up to more than the book shows (some were probably just cancelled)'
        : `Tracked liquidity coverage: ${w.coveragePct}%`);
    } else if (w.untracked === 'new') {
      lines.push('New on the book: appeared since the last server update');
      lines.push('Age: under a minute');
    } else if (w.untracked === 'older' && w.trackingSince) {
      lines.push('Resting since before Yeti started watching');
      lines.push({
        ts: w.trackingSince,
        render: () => `Age unknown: older than ${formatAge(w.trackingSince)}`
      });
    } else {
      // F-02/F-03: say what's actually happening instead of a bare "0%"
      lines.push('No individual orders from this level seen yet');
      lines.push('Tracked liquidity coverage: 0%');
    }

    if (w.oldestActiveAt) {
      lines.push({
        ts: w.oldestActiveAt,
        render: () => `Longest active order: ${formatAge(w.oldestActiveAt)} open`
      });
    }

    addCard(sideLabel(w.side), 'Open', 'wall-active', lines);
  });

  if (view.historyMeta && view.history.length) {
    const m = view.historyMeta;
    const note = document.createElement('p');
    note.className = 'wall-meta';
    note.textContent = `Wall history, last 30 min: top ${m.shown} of ${m.levels} price levels by volume`
      + (m.spanMs ? ` · spread over ${Math.max(1, Math.round(m.spanMs / 60000))} min` : '');
    elements.wallList.appendChild(note);
  }

  view.history.forEach(h => {
    const [label, cls] = historyLabel(h);

    const lines = [
      `Price: ${formatPrice(h.price)}`,
      `Orders observed: ${h.n}${h.largest ? ` (largest ${formatQty(h.largest)} SUI)` : ''}`,
      `Total order quantity: ${formatQty(h.orig)} SUI`,
      `Executed: ${formatQty(h.filled)} SUI`
    ];

    if (h.cxNoFill > 0) lines.push(`Cancelled without a fill: ${formatQty(h.cxNoFill)} SUI`);
    if (h.cxPartial > 0) lines.push(`Cancelled after partial fills: ${formatQty(h.cxPartial)} SUI`);
    if (h.cxUnverified > 0) lines.push(`Cancelled, history unverified: ${formatQty(h.cxUnverified)} SUI`);
    if (h.openQty > 0) lines.push(`Still open: ${formatQty(h.openQty)} SUI`);

    if (h.open > 0 && Number.isFinite(h.openFirst)) {
      lines.push({
        ts: h.openFirst,
        render: () => `Longest active order: ${formatAge(h.openFirst)} open`
      });
    }

    lines.push({
      ts: h.last,
      render: () => `Last change: ${formatAge(h.last)} ago`
    });

    addCard(
      `${sideLabel(h.side)} · History`,
      label,
      cls,
      lines,
      label === 'Cancelled, no fill' ? 'Large order cancelled with no fill' : null
    );
  });

  if (!view.open.length && !view.history.length) {
    const p = document.createElement('p');
    p.className = 'book-loading';

    p.textContent = storageReady
      ? 'Watching for large price levels...'
      : 'Starting local order tracker...';

    elements.wallList.appendChild(p);
  }

  // scroll affordance so the inner scroll region isn't a trap
  const overflow = elements.wallList.scrollHeight - elements.wallList.clientHeight;

  if (overflow > 24 && !elements.wallList.querySelector('.wall-more')) {
    const more = document.createElement('span');
    more.className = 'wall-more';
    more.textContent = view.history.length ? 'Scroll for wall history' : 'Scroll for more walls';
    elements.wallList.appendChild(more);
  }

  if (elements.wallCount) {
    const tracked = view.headline.ordersTracked;
    elements.wallCount.textContent = tracked === null || tracked === undefined
      ? `${view.headline.openWalls} open walls`
      : `${view.headline.openWalls} open walls · ${tracked} orders tracked`;
  }
}

function renderHeadline(view) {
  const h = view.headline;

  if (elements.trustScore) {
    const total = Number(h.cancelledNoFill) || 0;

    // F-11: keep the last good number instead of replacing it with a word
    if (!lifecyclePolls && !serverMode) {
      elements.trustScore.textContent = '--';
    } else if (total > 0 || lastGoodHeadline !== null) {
      if (total > 0) lastGoodHeadline = total;
      elements.trustScore.textContent = `${compact(lastGoodHeadline ?? total)} SUI`;
    } else {
      elements.trustScore.textContent = '0 SUI';
    }
  }

  if (elements.trustNote) {
    const unverified = Number(h.cancelledUnverified) || 0;
    const base = 'Wall-sized SUI cancelled unfilled after 10s · last 30 min';
    const sus = Number(h.cancelledNoFillSustained);
    const susS = Math.round((Number(h.sustainedMs) || 60000) / 1000);
    const parts = [base];

    // quote churn (an order replaced every few seconds) inflates the headline;
    // show how much of it rested long enough to look like a real wall
    if (Number.isFinite(sus)) parts.push(`${compact(sus)} SUI rested ${susS}s+`);
    // server unavailable or stale: these numbers come from this browser alone
    if (SERVER_API && view.source === 'local' && serverTriedAt > 0) {
      parts.push('tracked in this browser only (server data unavailable)');
    }
    if (unverified > 0) parts.push(`${compact(unverified)} SUI unverified`);
    else if (Number(h.cancelOrders) > 0 && Number(h.unverifiedOrders) === 0) {
      parts.push('every cancel watched from placement');
    }

    elements.trustNote.textContent = parts.join(' · ');
  }

  if (elements.spreadBps && h.spread != null && h.mid) {
    elements.spreadBps.textContent = formatBps(h.spread, h.mid);
  }
}

function renderStatusBanner() {
  if (!elements.banner) return;

  const now = Date.now();
  const lastOk = Math.max(lastMarketOkAt, serverMode ? (serverSummary?.lastIngestOkAt || 0) : 0);
  const age = lastOk ? now - lastOk : Infinity;

  if (!lastOk) {
    elements.banner.hidden = false;
    elements.banner.dataset.state = 'dead';
    elements.banner.textContent = 'Connecting to the indexer…';
    return;
  }

  if (age > DEAD_MS) {
    elements.banner.hidden = false;
    elements.banner.dataset.state = 'dead';
    elements.banner.textContent =
      `Live data unavailable — last update ${formatAge(lastOk, now)} ago. Retrying…`;
    return;
  }

  if (age > STALE_MS) {
    elements.banner.hidden = false;
    elements.banner.dataset.state = 'stale';
    elements.banner.textContent = `Prices are ${formatAge(lastOk, now)} old — reconnecting…`;
    return;
  }

  // Prices are live, but is the wall tracking behind them still moving? If the
  // server snapshot freezes (e.g. a database limit) the page used to keep showing it
  // with no sign anything was wrong.
  const trackAge = serverMode && serverSummary?.lastIngestOkAt
    ? now - serverSummary.lastIngestOkAt
    : 0;

  if (trackAge > SERVER_WARN_MS) {
    elements.banner.hidden = false;
    elements.banner.dataset.state = 'stale';
    elements.banner.textContent =
      `Wall tracking last updated ${formatAge(serverSummary.lastIngestOkAt, now)} ago — prices are live, wall numbers may be behind.`;
    return;
  }

  elements.banner.hidden = true;
  elements.banner.textContent = '';
  delete elements.banner.dataset.state;
}

function renderAll({ force = false } = {}) {
  const view = buildView();

  const signature = JSON.stringify([
    view.source,
    Math.round(view.headline.cancelledNoFill || 0),
    Math.round(view.headline.cancelledUnverified || 0),
    view.headline.openWalls,
    view.headline.ordersTracked,
    showAllOpen,
    view.openTotal,
    view.open.map(w => [w.side, w.price, Math.round(w.qty), w.trackedOrders, Math.round(w.trackedQty), w.untracked || '']),
    view.history.map(hv => [hv.side, hv.price, hv.n, Math.round(hv.orig), Math.round(hv.filled), Math.round(hv.cxNoFill), Math.round(hv.cxUnverified)])
  ]);

  // F-16: only touch the DOM when the data actually changed
  if (force || signature !== lastRenderSignature) {
    lastRenderSignature = signature;
    renderWalls(view);
  }

  renderHeadline(view);
  renderStatusBanner();
}

// 1s ticker: refreshes "4s ago" strings without rebuilding the tree.
function tickAges() {
  const ts = Date.now();

  document.querySelectorAll('#wall-list .ago[data-ts]').forEach(el => {
    const at = Number(el.dataset.ts);
    if (!Number.isFinite(at)) return;

    el.textContent = el.textContent.startsWith('Longest')
      ? `Longest active order: ${formatAge(at, ts)} open`
      : `Last change: ${formatAge(at, ts)} ago`;
  });
}

// ---------- ORDER BOOK DISPLAY ----------

function renderSide(container, rows, side) {
  if (!container) return;

  const max = Math.max(...rows.map(r => r.quantity), 1);

  container.innerHTML = '';

  for (const r of rows) {
    const row = document.createElement('div');

    row.className = `book-row ${side === 'asks' ? 'ask' : 'bid'}`;
    row.setAttribute('role', 'row');

    const big = r.quantity >= WALL_MIN[side];

    if (big) {
      row.classList.add('wall');
      row.title = 'This price level is above the wall size.';
    }

    const bar = document.createElement('div');
    bar.className = 'depth-bar';
    bar.style.width = `${(r.quantity / max) * 100}%`;

    const p = document.createElement('span');
    p.className = 'order-price';
    p.setAttribute('role', 'cell');
    p.textContent = formatPrice(r.price);

    const q = document.createElement('span');
    q.className = 'order-quantity';
    q.setAttribute('role', 'cell');
    q.textContent = formatQty(r.quantity);

    row.append(bar, p, q);

    if (big) {
      // F-19: the state is now in the accessibility tree, not just the tint
      const tag = document.createElement('span');
      tag.className = 'sr-only';
      tag.textContent = 'Large order level. ';
      row.insertBefore(tag, p);
    }

    container.appendChild(row);
  }
}

function renderOrderBook(book) {
  if (!book.asks.length || !book.bids.length) return;

  const bestAsk = book.asks[0].price;
  const bestBid = book.bids[0].price;
  const mid = (bestAsk + bestBid) / 2;

  if (elements.price) elements.price.textContent = formatPrice(mid);

  if (elements.spread) elements.spread.textContent = formatPrice(bestAsk - bestBid);

  if (elements.spreadBps) elements.spreadBps.textContent = formatBps(bestAsk - bestBid, mid);

  if (elements.priceAsOf) {
    elements.priceAsOf.textContent = `as of ${new Date(book.ts).toLocaleTimeString('en-US', {
      hour12: false
    })}`;
  }

  if (elements.bookNote) {
    elements.bookNote.textContent =
      `Showing the nearest ${DEPTH} levels per side. The indexer returns ${book.asks.length} sell / `
      + `${book.bids.length} buy levels, so walls further out than that are not detected.`;
  }

  // screen readers: announce the price once a minute, not on every refresh
  if (elements.srStatus && Date.now() - lastAnnounceAt > ANNOUNCE_EVERY_MS) {
    lastAnnounceAt = Date.now();
    elements.srStatus.textContent =
      `Mid price ${formatPrice(mid)} USDC, spread ${formatBps(bestAsk - bestBid, mid)}.`;
  }

  renderSide(
    elements.asks,
    [...book.asks].sort((a, b) => a.price - b.price).slice(0, DEPTH).reverse(),
    'asks'
  );

  renderSide(
    elements.bids,
    [...book.bids].sort((a, b) => b.price - a.price).slice(0, DEPTH),
    'bids'
  );
}

// ---------- POLLERS ----------

async function fetchMarketData() {
  if (marketBusy) return;

  marketBusy = true;

  try {
    if (serverTriedAt === 0) await fetchServerData();   // first probe; later ones run on their own timer

    latestBook = await fetchMarketBook();
    lastMarketOkAt = Date.now();

    renderOrderBook(latestBook);
    renderStatusBanner();

  } catch (e) {
    console.error('Yeti Watch market update failed:', e);
    renderStatusBanner();

  } finally {
    marketBusy = false;
  }
}

async function fetchLifecycleData() {
  if (lifecycleBusy || !storageReady) return;

  lifecycleBusy = true;

  try {
    const r = await fetchAndProcessLifecycle(Math.floor(Date.now() / 1000));

    lifecyclePolls++;

    rebuildWallEpisodes();
    renderAll();

    console.log('Yeti Watch tracking update', {
      openOrders: [...trackedOrders.values()].filter(o => o.status === 'Active').length,
      trackedOrders: trackedOrders.size,
      newOrderEvents: r.newEvents,
      newTrades: r.newTrades,
      scanComplete: r.complete,
      saturatedRanges: r.saturated,
      source: serverMode ? 'server' : 'local'
    });

    if (lifecyclePolls % 20 === 0) {
      // F-12: trim regardless of whether IndexedDB is available. Previously
      // this whole block was gated on `db`, so in a private window the map
      // grew without limit for the life of the tab.
      if (trackedOrders.size > MAX_TRACKED_ORDERS) {
        const excess = trackedOrders.size - MAX_TRACKED_ORDERS;

        [...trackedOrders.values()]
          .filter(o => o.status !== 'Active' && o.lastUpdatedAt < Date.now() - HISTORY_MS)
          .sort((a, b) => a.lastUpdatedAt - b.lastUpdatedAt)
          .slice(0, excess)
          .forEach(o => trackedOrders.delete(String(o.orderId)));
      }

      if (db) {
        await pruneStore('orderEvents', MAX_ORDER_EVENTS, 'eventKey', 'timestamp');
        await pruneStore('trades', MAX_SAVED_TRADES, 'tradeId', 'timestamp');
      }
    }

  } catch (e) {
    console.error('Yeti Watch lifecycle update failed:', e);
    renderStatusBanner();

  } finally {
    lifecycleBusy = false;
  }
}

// ---------- START ----------

let pollTimers = [];

function stopPolling() {
  pollTimers.forEach(t => clearInterval(t));
  pollTimers = [];
}

function startPolling() {
  if (pollTimers.length) return;

  fetchMarketData();
  if (storageReady) fetchLifecycleData();

  pollTimers = [
    setInterval(fetchMarketData, MARKET_POLL_MS),
    setInterval(fetchServerData, SERVER_POLL_MS),
    setInterval(() => storageReady && fetchLifecycleData(), LIFECYCLE_POLL_MS),
    setInterval(renderAll, 4000),
    setInterval(tickAges, TICK_MS),
    setInterval(renderStatusBanner, TICK_MS)
  ];
}

// F-06: stop burning battery and indexer quota when the tab isn't visible.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    stopPolling();
    return;
  }

  startPolling();

  // refresh immediately on return rather than waiting for the next tick
  fetchMarketData();
  if (storageReady) fetchLifecycleData();
});

function startYetiWatch() {
  startPolling();

  initializeStorage().finally(() => {
    // The lifecycle interval already exists (startPolling); adding another one
    // here was doubling the /order_updates traffic.
    rebuildWallEpisodes();
    renderAll({ force: true });
    fetchLifecycleData();
  });
}

startYetiWatch();
