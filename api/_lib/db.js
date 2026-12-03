// Turso / libSQL client. SQLite dialect, works locally with a file and in prod with Turso.
//   TURSO_DATABASE_URL=libsql://magis-xxx.turso.io  TURSO_AUTH_TOKEN=...
//   (local) TURSO_DATABASE_URL=file:data/magis.db
const { createClient } = require('@libsql/client');
const fs = require('fs');
const path = require('path');

// Where the data lives:
//   turso      TURSO_DATABASE_URL set (production)
//   local      no Turso, running on your machine → data/magis.db
//   ephemeral  no Turso, running on Vercel → /tmp (only writable dir). Site works, but orders vanish on redeploy. Set TURSO_* !
let url = process.env.TURSO_DATABASE_URL, DB_MODE = 'turso';
if (!url) {
  if (process.env.VERCEL) { url = 'file:/tmp/magis.db'; DB_MODE = 'ephemeral'; console.warn('TURSO_DATABASE_URL not set — using /tmp SQLite. Orders will NOT persist. Add TURSO_DATABASE_URL + TURSO_AUTH_TOKEN in Vercel env.'); }
  else { url = 'file:data/magis.db'; DB_MODE = 'local'; }
}
if (url.startsWith('file:')) {
  try { fs.mkdirSync(path.dirname(path.resolve(url.slice(5))), { recursive: true }); }
  catch (e) { console.error('could not create db dir', e.message); }
}

const client = createClient({ url, authToken: process.env.TURSO_AUTH_TOKEN });

// Order pipeline, in order. Changing this list = changing the Kanban.
const STATUSES = ['awaiting_payment', 'paid', 'printing', 'shipped', 'delivered', 'cancelled'];
const STATUS_LABEL = { awaiting_payment: 'Awaiting payment', paid: 'Paid · to print', printing: 'Printing', shipped: 'Shipped', delivered: 'Delivered', cancelled: 'Cancelled' };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS orders (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  order_no        TEXT UNIQUE,
  token           TEXT NOT NULL,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
  status          TEXT NOT NULL DEFAULT 'awaiting_payment',
  payment_status  TEXT NOT NULL DEFAULT 'unpaid',
  name            TEXT NOT NULL,
  email           TEXT NOT NULL,
  phone           TEXT,
  address1        TEXT NOT NULL,
  address2        TEXT,
  city            TEXT NOT NULL,
  state           TEXT NOT NULL,
  zip             TEXT NOT NULL,
  country         TEXT NOT NULL DEFAULT 'US',
  bundle_key      TEXT NOT NULL,
  bundle_name     TEXT NOT NULL,
  qty             INTEGER NOT NULL,
  subtotal_cents  INTEGER NOT NULL,
  shipping_cents  INTEGER NOT NULL,
  total_cents     INTEGER NOT NULL,
  paypal_order_id   TEXT,
  paypal_capture_id TEXT,
  checkout_url    TEXT,
  paid_at         TEXT,
  carrier         TEXT,
  tracking_number TEXT,
  shipped_at      TEXT,
  gift_note       TEXT,
  notes           TEXT,
  source          TEXT DEFAULT 'website',
  utm_source      TEXT,
  utm_medium      TEXT,
  utm_campaign    TEXT,
  utm_term        TEXT,
  utm_content     TEXT,
  gclid           TEXT,
  fbclid          TEXT,
  ttclid          TEXT,
  first_source    TEXT,
  first_medium    TEXT,
  first_campaign  TEXT,
  landing_page    TEXT,
  referrer        TEXT,
  device          TEXT,
  vid             TEXT,
  session_id      TEXT,
  cogs_cents      INTEGER,
  fee_cents       INTEGER,
  ship_cost_cents INTEGER,
  inventory_deducted INTEGER NOT NULL DEFAULT 0,
  payment_reminder_sent INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
CREATE INDEX IF NOT EXISTS idx_orders_email ON orders(email);

CREATE TABLE IF NOT EXISTS order_photos (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id      INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  position      INTEGER NOT NULL,
  url           TEXT NOT NULL,
  key           TEXT,
  px_w          INTEGER,
  px_h          INTEGER,
  orientation   TEXT NOT NULL DEFAULT 'portrait'
);
CREATE INDEX IF NOT EXISTS idx_photos_order ON order_photos(order_id);

CREATE TABLE IF NOT EXISTS uploads (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  key           TEXT NOT NULL UNIQUE,
  url           TEXT NOT NULL,
  bytes         INTEGER,
  px_w          INTEGER,
  px_h          INTEGER,
  order_id      INTEGER
);
CREATE INDEX IF NOT EXISTS idx_uploads_order ON uploads(order_id);

CREATE TABLE IF NOT EXISTS activities (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id      INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  type          TEXT NOT NULL,
  body          TEXT,
  actor         TEXT DEFAULT 'system'
);
CREATE INDEX IF NOT EXISTS idx_act_order ON activities(order_id);

CREATE TABLE IF NOT EXISTS inquiries (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  name          TEXT NOT NULL,
  email         TEXT NOT NULL,
  phone         TEXT,
  company       TEXT,
  topic         TEXT,
  message       TEXT,
  status        TEXT NOT NULL DEFAULT 'new',
  utm_source    TEXT,
  utm_medium    TEXT,
  utm_campaign  TEXT,
  vid           TEXT
);

-- ---- Marketing: visitors, funnel events, ad spend ----
CREATE TABLE IF NOT EXISTS visitors (
  vid             TEXT PRIMARY KEY,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  last_seen_at    TEXT NOT NULL DEFAULT (datetime('now')),
  sessions        INTEGER NOT NULL DEFAULT 1,
  last_session    TEXT,
  device          TEXT,
  first_source    TEXT, first_medium TEXT, first_campaign TEXT, first_term TEXT, first_content TEXT, first_referrer TEXT, first_landing TEXT,
  last_source     TEXT, last_medium TEXT, last_campaign TEXT, last_term TEXT, last_content TEXT, last_referrer TEXT, last_landing TEXT,
  gclid           TEXT, fbclid TEXT, ttclid TEXT,
  ip              TEXT, country TEXT, region TEXT, city TEXT,
  ua              TEXT, browser TEXT, os TEXT,
  email           TEXT, name TEXT,
  page_views      INTEGER NOT NULL DEFAULT 0,
  last_page       TEXT,
  first_ip        TEXT,
  latitude        REAL, longitude REAL, timezone TEXT,
  language        TEXT, screen TEXT, hints TEXT,
  isp             TEXT, asn TEXT,
  fingerprint     TEXT,
  checkouts       INTEGER NOT NULL DEFAULT 0,
  relinks         INTEGER NOT NULL DEFAULT 0
);
-- IP enrichment cache (ipinfo.io when IPINFO_TOKEN is set)
CREATE TABLE IF NOT EXISTS ip_info (
  ip            TEXT PRIMARY KEY,
  fetched_at    TEXT NOT NULL DEFAULT (datetime('now')),
  org           TEXT, asn TEXT, city TEXT, region TEXT, country TEXT, loc TEXT, timezone TEXT, hostname TEXT
);
-- Audit trail when two visitor records turn out to be the same person (shared email)
CREATE TABLE IF NOT EXISTS visitor_merges (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  survivor      TEXT NOT NULL,
  merged        TEXT NOT NULL,
  reason        TEXT
);
CREATE TABLE IF NOT EXISTS events (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  vid           TEXT NOT NULL,
  session_id    TEXT,
  name          TEXT NOT NULL,
  page          TEXT,
  props         TEXT,
  source        TEXT,
  medium        TEXT,
  campaign      TEXT,
  device        TEXT,
  order_id      INTEGER,
  ip            TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_created ON events(created_at);
CREATE INDEX IF NOT EXISTS idx_events_vid ON events(vid);
CREATE INDEX IF NOT EXISTS idx_events_name ON events(name);
CREATE TABLE IF NOT EXISTS ad_spend (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  date          TEXT NOT NULL,
  platform      TEXT NOT NULL,
  campaign      TEXT,
  spend_cents   INTEGER NOT NULL DEFAULT 0,
  clicks        INTEGER,
  impressions   INTEGER,
  notes         TEXT
);
CREATE INDEX IF NOT EXISTS idx_spend_date ON ad_spend(date);

-- ---- Costs: inventory, bill of materials, settings ----
CREATE TABLE IF NOT EXISTS inventory_items (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
  sku             TEXT,
  name            TEXT NOT NULL,
  unit            TEXT NOT NULL DEFAULT 'each',
  unit_cost_cents INTEGER NOT NULL DEFAULT 0,
  qty_on_hand     REAL NOT NULL DEFAULT 0,
  reorder_at      REAL NOT NULL DEFAULT 0,
  supplier        TEXT,
  notes           TEXT,
  archived        INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS inventory_txns (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  item_id         INTEGER NOT NULL REFERENCES inventory_items(id) ON DELETE CASCADE,
  type            TEXT NOT NULL,
  qty             REAL NOT NULL,
  unit_cost_cents INTEGER,
  total_cents     INTEGER,
  order_id        INTEGER,
  note            TEXT
);
CREATE INDEX IF NOT EXISTS idx_txn_item ON inventory_txns(item_id);
CREATE TABLE IF NOT EXISTS bom (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  bundle_key      TEXT NOT NULL,
  item_id         INTEGER NOT NULL REFERENCES inventory_items(id) ON DELETE CASCADE,
  qty_per_magnet  REAL NOT NULL DEFAULT 0,
  qty_per_order   REAL NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_bom_bundle ON bom(bundle_key);
CREATE TABLE IF NOT EXISTS settings (
  key           TEXT PRIMARY KEY,
  value         TEXT
);

CREATE TABLE IF NOT EXISTS outbox (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  channel       TEXT NOT NULL,
  to_addr       TEXT NOT NULL,
  from_addr     TEXT,
  subject       TEXT,
  body          TEXT NOT NULL,
  html          TEXT,
  status        TEXT NOT NULL DEFAULT 'pending',
  error         TEXT,
  sent_at       TEXT,
  attempts      INTEGER NOT NULL DEFAULT 0,
  direction     TEXT NOT NULL DEFAULT 'out',
  kind          TEXT NOT NULL DEFAULT 'auto',
  read          INTEGER NOT NULL DEFAULT 1,
  order_id      INTEGER
);

CREATE TABLE IF NOT EXISTS attachments (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  outbox_id     INTEGER,
  filename      TEXT NOT NULL,
  content_type  TEXT,
  size          INTEGER,
  url           TEXT NOT NULL,
  key           TEXT
);
CREATE INDEX IF NOT EXISTS idx_att_outbox ON attachments(outbox_id);

CREATE TABLE IF NOT EXISTS receipts (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  filename       TEXT,
  content_type   TEXT,
  size           INTEGER,
  url            TEXT NOT NULL,
  key            TEXT,
  status         TEXT NOT NULL DEFAULT 'new',
  vendor         TEXT,
  purchased_on   TEXT,
  subtotal_cents INTEGER,
  tax_cents      INTEGER,
  shipping_cents INTEGER,
  total_cents    INTEGER,
  data           TEXT,
  error          TEXT,
  notes          TEXT,
  applied_at     TEXT
);

CREATE TABLE IF NOT EXISTS shipments (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  order_id       INTEGER NOT NULL,
  ship_date      TEXT,
  carrier        TEXT,
  service        TEXT,
  tracking_number TEXT,
  magnets        INTEGER,
  weight_oz      REAL,
  length_in      REAL,
  width_in       REAL,
  height_in      REAL,
  cost_cents     INTEGER NOT NULL DEFAULT 0,
  lines          TEXT,
  shipped_from   TEXT,
  notes          TEXT
);
CREATE INDEX IF NOT EXISTS idx_ship_order ON shipments(order_id);

CREATE TABLE IF NOT EXISTS order_costs (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  order_id       INTEGER NOT NULL,
  label          TEXT NOT NULL,
  cents          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ocost_order ON order_costs(order_id);

CREATE TABLE IF NOT EXISTS documents (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  email          TEXT,
  order_id       INTEGER,
  shipment_id    INTEGER,
  kind           TEXT NOT NULL DEFAULT 'file',
  filename       TEXT,
  content_type   TEXT,
  size           INTEGER,
  url            TEXT NOT NULL,
  key            TEXT,
  notes          TEXT
);
CREATE INDEX IF NOT EXISTS idx_docs_email ON documents(email);
CREATE INDEX IF NOT EXISTS idx_docs_order ON documents(order_id);
CREATE INDEX IF NOT EXISTS idx_docs_ship ON documents(shipment_id);
`;
// shipments: one package per row (an order can have more, e.g. a reprint). lines = JSON [{ label, cents }], cost_cents = their sum.
// order_costs: extra costs on an order (reprint, packaging…). documents.kind: shipping (a shipping receipt/label) | file
// direction: out (we sent) | in (customer replied: Twilio inbound SMS, or Resend inbound email)
// attachments: files on a message (outbox_id), or uploaded in the composer and not sent yet (outbox_id NULL)
// receipts.status: new (uploaded) | read (AI filled in the lines) | applied (added to stock) | failed (AI couldn't read it)
// receipts.data: JSON { lines: [{ description, qty, unit, line_total_cents, item_id, inv_qty, ... }], notes }
// kind: auto (system email/SMS) | manual (typed in admin) | alert (notification to the owner) | customer (inbound)

let migrated = null;
function migrate() {
  if (!migrated) {
    migrated = (async () => {
      const stmts = SCHEMA.split(';').map(s => s.trim()).filter(Boolean);
      for (const s of stmts) { if (/^CREATE INDEX/i.test(s)) await client.execute(s).catch(e => console.error("index", e.message)); else await client.execute(s); }
      // Additive migrations for databases created by earlier versions (errors = column already there).
      for (const col of ['paypal_order_id TEXT', 'paypal_capture_id TEXT']) await client.execute(`ALTER TABLE orders ADD COLUMN ${col}`).catch(() => {});
      await client.execute('CREATE INDEX IF NOT EXISTS idx_orders_paypal ON orders(paypal_order_id)').catch(() => {});
      for (const col of [`from_addr TEXT`, `direction TEXT NOT NULL DEFAULT 'out'`, `kind TEXT NOT NULL DEFAULT 'auto'`, `read INTEGER NOT NULL DEFAULT 1`, `order_id INTEGER`]) await client.execute(`ALTER TABLE outbox ADD COLUMN ${col}`).catch(() => {});
      for (const col of ['utm_term TEXT', 'utm_content TEXT', 'gclid TEXT', 'fbclid TEXT', 'ttclid TEXT', 'first_source TEXT', 'first_medium TEXT', 'first_campaign TEXT', 'landing_page TEXT', 'referrer TEXT', 'device TEXT', 'vid TEXT', 'session_id TEXT', 'cogs_cents INTEGER', 'fee_cents INTEGER', 'ship_cost_cents INTEGER', 'inventory_deducted INTEGER NOT NULL DEFAULT 0']) await client.execute(`ALTER TABLE orders ADD COLUMN ${col}`).catch(() => {});
      for (const col of ['utm_source TEXT', 'utm_medium TEXT', 'utm_campaign TEXT', 'vid TEXT']) await client.execute(`ALTER TABLE inquiries ADD COLUMN ${col}`).catch(() => {});
      await client.execute('CREATE INDEX IF NOT EXISTS idx_orders_vid ON orders(vid)').catch(() => {});
      for (const col of ['ip TEXT', 'country TEXT', 'region TEXT', 'city TEXT', 'ua TEXT', 'browser TEXT', 'os TEXT', 'email TEXT', 'name TEXT', 'page_views INTEGER NOT NULL DEFAULT 0', 'last_page TEXT']) await client.execute(`ALTER TABLE visitors ADD COLUMN ${col}`).catch(() => {});
      await client.execute('ALTER TABLE events ADD COLUMN ip TEXT').catch(() => {});
      for (const col of ['first_ip TEXT', 'latitude REAL', 'longitude REAL', 'timezone TEXT', 'language TEXT', 'screen TEXT', 'hints TEXT', 'isp TEXT', 'asn TEXT', 'fingerprint TEXT', 'checkouts INTEGER NOT NULL DEFAULT 0', 'relinks INTEGER NOT NULL DEFAULT 0']) await client.execute(`ALTER TABLE visitors ADD COLUMN ${col}`).catch(() => {});
      for (const s of ['CREATE INDEX IF NOT EXISTS idx_visitors_seen ON visitors(last_seen_at)', 'CREATE INDEX IF NOT EXISTS idx_visitors_ip ON visitors(ip)', 'CREATE INDEX IF NOT EXISTS idx_visitors_email ON visitors(email)', 'CREATE INDEX IF NOT EXISTS idx_visitors_fp ON visitors(fingerprint)']) await client.execute(s).catch(() => {});
      // mock = 1 marks rows written by the mock-data engine (api/_lib/mock.js) so they can be wiped in one go
      for (const t of ['orders', 'inquiries', 'outbox', 'events', 'visitors', 'ad_spend', 'inventory_items', 'inventory_txns', 'ip_info']) await client.execute(`ALTER TABLE ${t} ADD COLUMN mock INTEGER NOT NULL DEFAULT 0`).catch(() => {});
      await client.execute('CREATE INDEX IF NOT EXISTS idx_orders_mock ON orders(mock)').catch(() => {});
      await client.execute('CREATE INDEX IF NOT EXISTS idx_outbox_to ON outbox(to_addr)').catch(() => {});
      await client.execute('CREATE INDEX IF NOT EXISTS idx_outbox_order ON outbox(order_id)').catch(() => {});
      // ext_id = Resend's email id (bounce updates, inbound de-dupe); msg_id = the RFC Message-ID of an inbound email (reply threading)
      for (const col of ['ext_id TEXT', 'msg_id TEXT']) await client.execute(`ALTER TABLE outbox ADD COLUMN ${col}`).catch(() => {});
      await client.execute('ALTER TABLE inventory_items ADD COLUMN url TEXT').catch(() => {});   // "buy again" link (filled from Amazon receipts)
      await client.execute('ALTER TABLE orders ADD COLUMN extra_cost_cents INTEGER NOT NULL DEFAULT 0').catch(() => {});   // sum of order_costs
      // 1Z… numbers are always UPS: correct any saved under the ship form's old USPS default (changes nothing once they're right).
      for (const t of ['shipments', 'orders']) await client.execute(`UPDATE ${t} SET carrier = 'UPS' WHERE length(tracking_number) = 18 AND tracking_number LIKE '1Z%' AND (carrier IS NULL OR carrier IN ('USPS', 'FedEx', 'DHL'))`).catch(e => console.error('carrier fix', e.message));
      await client.execute('ALTER TABLE shipments ADD COLUMN package_id INTEGER').catch(() => {});
      await client.execute(`ALTER TABLE orders ADD COLUMN delivery TEXT NOT NULL DEFAULT 'ship'`).catch(() => {});   // ship | local (free, hand-delivered)   // shared package: id of its first row, on every order's row
      await client.execute('CREATE INDEX IF NOT EXISTS idx_outbox_ext ON outbox(ext_id)').catch(() => {});
      await client.execute('PRAGMA foreign_keys = ON').catch(() => {});
    })();
  }
  return migrated;
}

// ---- tiny query helpers (all async) ----
async function all(sql, args = []) { await migrate(); return (await client.execute({ sql, args })).rows; }
async function one(sql, args = []) { return (await all(sql, args))[0] || null; }
async function run(sql, args = []) {
  await migrate();
  const r = await client.execute({ sql, args });
  return { changes: r.rowsAffected, lastInsertRowid: Number(r.lastInsertRowid) };
}

async function logActivity(order_id, type, body, actor = 'system') {
  await run(`INSERT INTO activities (order_id, type, body, actor) VALUES (?, ?, ?, ?)`, [order_id, type, body, actor]);
}

module.exports = { client, DB_MODE, STATUSES, STATUS_LABEL, migrate, all, one, run, logActivity };
