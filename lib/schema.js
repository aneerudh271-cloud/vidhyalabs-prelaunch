'use strict';
/* Table definitions, created automatically on first request. Mirrored in db/schema.sql for reference. */
module.exports = [
  `CREATE TABLE IF NOT EXISTS orders (
  id text PRIMARY KEY, at bigint NOT NULL, status text NOT NULL DEFAULT 'Placed',
  name text, phone text NOT NULL, area text, address text, payment text, slot text, when_text text, notes text,
  total numeric NOT NULL DEFAULT 0, unpriced integer NOT NULL DEFAULT 0, items jsonb NOT NULL DEFAULT '[]',
  updated bigint NOT NULL, driver text NOT NULL DEFAULT '', store text NOT NULL DEFAULT ''
)`,
  `CREATE INDEX IF NOT EXISTS orders_phone ON orders(phone)`,
  `CREATE INDEX IF NOT EXISTS orders_at ON orders(at DESC)`,
  `CREATE INDEX IF NOT EXISTS orders_driver ON orders(driver) WHERE driver <> ''`,
  `CREATE INDEX IF NOT EXISTS orders_store ON orders(store) WHERE store <> ''`,
  `CREATE TABLE IF NOT EXISTS messages (id bigserial PRIMARY KEY, at bigint NOT NULL, phone text NOT NULL, name text, sender text NOT NULL, text text NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS messages_phone ON messages(phone, at)`,
  `CREATE TABLE IF NOT EXISTS waitlist (id bigserial PRIMARY KEY, at bigint NOT NULL, name text, phone text NOT NULL, area text, interests text)`,
  `CREATE TABLE IF NOT EXISTS drivers (id text PRIMARY KEY, name text NOT NULL, phone text NOT NULL UNIQUE, pinhash text NOT NULL, active boolean NOT NULL DEFAULT true, created bigint NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS stores (
  id text PRIMARY KEY, at bigint NOT NULL, status text NOT NULL DEFAULT 'Pending', name text NOT NULL, owner text, phone text NOT NULL,
  area text, address text, categories text, fssai text, notes text, pinhash text NOT NULL DEFAULT '', updated bigint NOT NULL
)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS stores_active_phone ON stores(phone) WHERE status IN ('Pending','Approved')`,
  `CREATE TABLE IF NOT EXISTS store_items (store_id text NOT NULL, item_id text NOT NULL, name text NOT NULL, variant text NOT NULL DEFAULT '', price numeric NOT NULL DEFAULT 0, stock integer NOT NULL DEFAULT 0, available boolean NOT NULL DEFAULT true, updated bigint NOT NULL, PRIMARY KEY (store_id, item_id))`,
  `ALTER TABLE store_items ADD COLUMN IF NOT EXISTS barcode text NOT NULL DEFAULT ''`,
  `ALTER TABLE store_items ADD COLUMN IF NOT EXISTS mrp numeric NOT NULL DEFAULT 0`,
  `ALTER TABLE store_items ADD COLUMN IF NOT EXISTS image text NOT NULL DEFAULT ''`,
  `CREATE UNIQUE INDEX IF NOT EXISTS store_items_barcode ON store_items(store_id, barcode) WHERE barcode <> ''`,
  `CREATE TABLE IF NOT EXISTS store_sales (id text PRIMARY KEY, store_id text NOT NULL, at bigint NOT NULL, status text NOT NULL DEFAULT 'Active', payment text NOT NULL DEFAULT 'Cash', customer text NOT NULL DEFAULT '', phone text NOT NULL DEFAULT '', total numeric NOT NULL DEFAULT 0, lines jsonb NOT NULL DEFAULT '[]', updated bigint NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS store_sales_store ON store_sales(store_id, at DESC)`,
  `CREATE TABLE IF NOT EXISTS rl (k text PRIMARY KEY, n integer NOT NULL, until bigint NOT NULL)`
];
