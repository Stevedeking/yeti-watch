-- Yeti Watch — D1 schema
-- apply with: wrangler d1 migrations apply yeti-watch --remote

CREATE TABLE IF NOT EXISTS order_events (
  event_key         TEXT PRIMARY KEY,
  order_id          TEXT NOT NULL,
  side              TEXT NOT NULL,      -- 'ask' | 'bid'
  price             REAL NOT NULL,
  original_quantity REAL NOT NULL,
  remaining_quantity REAL,
  filled_quantity   REAL,               -- as reported by indexer (usually 0.0 — see F-01)
  status            TEXT NOT NULL,      -- Placed | Modified | Canceled | Filled
  ts                INTEGER NOT NULL,   -- ms epoch
  ingested_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_ts    ON order_events(ts);
CREATE INDEX IF NOT EXISTS idx_events_order ON order_events(order_id);

CREATE TABLE IF NOT EXISTS orders (
  order_id          TEXT PRIMARY KEY,
  side              TEXT NOT NULL,      -- 'ask' | 'bid'
  first_price       REAL NOT NULL,
  last_price        REAL NOT NULL,
  cancel_price      REAL,               -- F-07: frozen at completion, never mutated after
  original_quantity REAL NOT NULL,
  filled_quantity   REAL NOT NULL DEFAULT 0,
  remaining_quantity REAL,
  status            TEXT NOT NULL,      -- Active | Canceled | Filled
  first_seen        INTEGER NOT NULL,
  last_updated      INTEGER NOT NULL,
  completed_at      INTEGER,
  -- observed resting on the book at least once
  saw_active        INTEGER NOT NULL DEFAULT 0,
  -- observed from birth (first event we saw was its Placed). Only these orders
  -- can honestly be labelled "cancelled with no fill".
  full_life         INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
CREATE INDEX IF NOT EXISTS idx_orders_last   ON orders(last_updated);
CREATE INDEX IF NOT EXISTS idx_orders_done   ON orders(completed_at);
CREATE INDEX IF NOT EXISTS idx_orders_bucket ON orders(side, status, cancel_price);

CREATE TABLE IF NOT EXISTS trades (
  trade_id        TEXT PRIMARY KEY,
  maker_order_id  TEXT,
  taker_order_id  TEXT,
  price           REAL NOT NULL,
  base_volume     REAL NOT NULL,
  ts              INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_trades_maker ON trades(maker_order_id);
CREATE INDEX IF NOT EXISTS idx_trades_ts    ON trades(ts);

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
