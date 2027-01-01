// Database layer. Production: Postgres via DATABASE_URL (Neon on Vercel). Tests inject PGlite.
import pg from 'pg';

let override = null;
let pool = null;

export function setDb(db) { override = db; }

function getPool() {
  if (!pool) {
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');
    pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
  }
  return pool;
}

// Tables are created automatically the first time the server talks to a fresh database.
let ready = null;
function ensureSchema() {
  if (!ready) ready = getPool().query(SCHEMA).catch((e) => { ready = null; throw e; });
  return ready;
}

export async function query(text, params = []) {
  if (override) return override.query(text, params);
  await ensureSchema();
  return getPool().query(text, params);
}

// Run fn(client) inside a transaction. client.query(text, params) -> { rows }
export async function tx(fn) {
  if (override) {
    return override.transaction(async (t) => fn({ query: (q, p = []) => t.query(q, p) }));
  }
  await ensureSchema();
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    throw e;
  } finally { client.release(); }
}

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS admins (
  id SERIAL PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS invites (
  id SERIAL PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  email TEXT,
  created_by INT REFERENCES admins(id) ON DELETE SET NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS login_attempts (
  email TEXT PRIMARY KEY,
  fails INT NOT NULL DEFAULT 0,
  locked_until TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS competitions (
  id SERIAL PRIMARY KEY,
  event_slug TEXT,
  title TEXT NOT NULL,
  style TEXT,
  level TEXT,
  description TEXT,
  event_date DATE,
  end_date DATE,
  location TEXT,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by INT REFERENCES admins(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS pass_types (
  id SERIAL PRIMARY KEY,
  competition_id INT NOT NULL REFERENCES competitions(id) ON DELETE CASCADE,
  name TEXT,
  role TEXT,
  cap INT CHECK (cap IS NULL OR cap >= 0),
  price_cents INT NOT NULL CHECK (price_cents >= 50),
  early_price_cents INT CHECK (early_price_cents IS NULL OR early_price_cents >= 50),
  early_until TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS orders (
  id SERIAL PRIMARY KEY,
  pass_type_id INT NOT NULL REFERENCES pass_types(id) ON DELETE RESTRICT,
  email TEXT NOT NULL,
  buyer_name TEXT NOT NULL,
  amount_cents INT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','paid','expired','refunded')),
  stripe_session_id TEXT UNIQUE,
  stripe_payment_intent TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  paid_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS orders_pass_status ON orders (pass_type_id, status);
CREATE TABLE IF NOT EXISTS redemptions (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  won_at TEXT NOT NULL,
  event_slug TEXT NOT NULL,
  ticket_type TEXT NOT NULL CHECK (ticket_type IN ('full_weekend','day_pass','competition_pass')),
  competition TEXT,
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','done')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS redemptions_created ON redemptions (created_at DESC);
CREATE TABLE IF NOT EXISTS subscribers (
  id SERIAL PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  source TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS mc_status TEXT;
ALTER TABLE subscribers ADD COLUMN IF NOT EXISTS name TEXT;
CREATE TABLE IF NOT EXISTS listings (
  id SERIAL PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('roommate','partner')),
  event_slug TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  nights TEXT,
  gender_pref TEXT,
  competition TEXT,
  level TEXT,
  role_needed TEXT,
  notes TEXT,
  instagram TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','filled','removed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '60 days'),
  closed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS listings_open ON listings (status, expires_at);
CREATE TABLE IF NOT EXISTS listing_requests (
  id SERIAL PRIMARY KEY,
  listing_id INT NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  message TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','declined')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (listing_id, email)
);
CREATE TABLE IF NOT EXISTS bundles (
  slug TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  price_cents INT NOT NULL CHECK (price_cents >= 50),
  cap INT CHECK (cap IS NULL OR cap >= 0),
  sort INT NOT NULL DEFAULT 0
);
INSERT INTO bundles (slug, name, price_cents, cap, sort) VALUES
  ('bronze', 'Bronze: The Season Pass', 59900, 20, 1),
  ('silver', 'Silver: The Full Experience', 69900, 15, 2),
  ('gold', 'Gold: GCC All Access', 84900, 10, 3)
ON CONFLICT (slug) DO NOTHING;
CREATE TABLE IF NOT EXISTS bundle_orders (
  id SERIAL PRIMARY KEY,
  bundle_slug TEXT NOT NULL REFERENCES bundles(slug) ON DELETE RESTRICT,
  email TEXT NOT NULL,
  buyer_name TEXT NOT NULL,
  amount_cents INT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','paid','expired','refunded')),
  stripe_session_id TEXT UNIQUE,
  stripe_payment_intent TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  paid_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bundle_orders_slug_status ON bundle_orders (bundle_slug, status);
ALTER TABLE bundles ADD COLUMN IF NOT EXISTS plan_down_cents INT;
ALTER TABLE bundles ADD COLUMN IF NOT EXISTS plan_monthly_cents INT;
ALTER TABLE bundles ADD COLUMN IF NOT EXISTS plan_months INT;
-- Monthly plan = pay-in-full price + 4% plan fee: a down payment, then equal monthly payments.
UPDATE bundles SET plan_months = 7, plan_down_cents = CASE slug WHEN 'bronze' THEN 4900 WHEN 'silver' THEN 10400 WHEN 'gold' THEN 14800 END,
  plan_monthly_cents = CASE slug WHEN 'bronze' THEN 8200 WHEN 'silver' THEN 8900 WHEN 'gold' THEN 10500 END
 WHERE plan_months IS NULL AND slug IN ('bronze','silver','gold');
ALTER TABLE bundle_orders ADD COLUMN IF NOT EXISTS plan TEXT NOT NULL DEFAULT 'full';
ALTER TABLE bundle_orders ADD COLUMN IF NOT EXISTS plan_months INT;
ALTER TABLE bundle_orders ADD COLUMN IF NOT EXISTS plan_monthly_cents INT;
ALTER TABLE bundle_orders ADD COLUMN IF NOT EXISTS plan_total_cents INT;
ALTER TABLE bundle_orders ADD COLUMN IF NOT EXISTS plan_status TEXT;
ALTER TABLE bundle_orders ADD COLUMN IF NOT EXISTS stripe_subscription_id TEXT;
ALTER TABLE bundle_orders ADD COLUMN IF NOT EXISTS terms_version TEXT;
ALTER TABLE bundle_orders ADD COLUMN IF NOT EXISTS terms_accepted_at TIMESTAMPTZ;
ALTER TABLE bundle_orders ADD COLUMN IF NOT EXISTS plan_past_due_since TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS bundle_orders_sub ON bundle_orders (stripe_subscription_id);
CREATE TABLE IF NOT EXISTS bundle_payments (
  invoice_id TEXT PRIMARY KEY,
  order_id INT NOT NULL REFERENCES bundle_orders(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('down','monthly')),
  amount_cents INT NOT NULL,
  paid_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Upgrades for databases created by earlier versions (all safe to re-run)
ALTER TABLE competitions ALTER COLUMN event_slug DROP NOT NULL;
ALTER TABLE competitions ALTER COLUMN style DROP NOT NULL;
ALTER TABLE competitions ALTER COLUMN level DROP NOT NULL;
ALTER TABLE competitions ADD COLUMN IF NOT EXISTS event_date DATE;
ALTER TABLE competitions ADD COLUMN IF NOT EXISTS end_date DATE;
ALTER TABLE competitions ADD COLUMN IF NOT EXISTS location TEXT;
ALTER TABLE competitions ADD COLUMN IF NOT EXISTS prize TEXT;
ALTER TABLE pass_types ADD COLUMN IF NOT EXISTS name TEXT;
ALTER TABLE pass_types DROP CONSTRAINT IF EXISTS pass_types_role_check;
ALTER TABLE pass_types DROP CONSTRAINT IF EXISTS pass_types_competition_id_role_key;
ALTER TABLE pass_types ALTER COLUMN role DROP NOT NULL;
UPDATE pass_types SET role = NULL WHERE role = 'any';
UPDATE pass_types SET name = CASE role WHEN 'lead' THEN 'Lead' WHEN 'follow' THEN 'Follow' ELSE 'Pass' END WHERE name IS NULL;
ALTER TABLE pass_types ADD CONSTRAINT pass_types_role_check CHECK (role IS NULL OR role IN ('lead','follow'));
ALTER TABLE admins ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'admin' CHECK (role IN ('admin','judge'));
ALTER TABLE invites ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'admin' CHECK (role IN ('admin','judge'));
ALTER TABLE competitions ADD COLUMN IF NOT EXISTS results_published BOOLEAN NOT NULL DEFAULT FALSE;
CREATE TABLE IF NOT EXISTS judge_assignments (
  competition_id INT NOT NULL REFERENCES competitions(id) ON DELETE CASCADE,
  judge_id INT NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
  PRIMARY KEY (competition_id, judge_id)
);
ALTER TABLE competitions ADD COLUMN IF NOT EXISTS current_round TEXT NOT NULL DEFAULT 'prelims' CHECK (current_round IN ('prelims','semis','finals'));
CREATE TABLE IF NOT EXISTS round_entries (
  order_id INT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  round TEXT NOT NULL CHECK (round IN ('semis','finals')),
  PRIMARY KEY (order_id, round)
);
CREATE TABLE IF NOT EXISTS marks (
  order_id INT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  judge_id INT NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
  round TEXT NOT NULL CHECK (round IN ('prelims','semis')),
  mark TEXT NOT NULL CHECK (mark IN ('yes','alt1','alt2','no')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (order_id, judge_id, round)
);
CREATE TABLE IF NOT EXISTS placements (
  order_id INT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  judge_id INT NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
  place INT NOT NULL CHECK (place >= 1),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (order_id, judge_id)
);
CREATE TABLE IF NOT EXISTS scores (
  order_id INT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  judge_id INT NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
  score NUMERIC(4,1) CHECK (score IS NULL OR (score >= 0 AND score <= 10)),
  callback BOOLEAN NOT NULL DEFAULT FALSE,
  comment TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (order_id, judge_id)
);
`;

export async function migrate() {
  // pg Pool can run multi-statement strings via simple query; PGlite needs exec.
  if (override && override.exec) return override.exec(SCHEMA);
  return getPool().query(SCHEMA);
}
