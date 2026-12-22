-- Twiggy Genie v2 schema (idempotent). Money is integer paise.
CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text UNIQUE,
  password_hash text,
  api_token_hash text NOT NULL UNIQUE,
  city text NOT NULL,
  address_label text NOT NULL DEFAULT '',
  address_lat double precision NOT NULL,
  address_lng double precision NOT NULL,
  address_version integer NOT NULL DEFAULT 1,
  diet text NOT NULL CHECK (diet IN ('veg','jain','eggetarian','nonveg')),
  allergens text[] NOT NULL DEFAULT '{}'::text[],
  profile_version integer NOT NULL DEFAULT 1,
  default_budget_paise integer,
  preferences jsonb NOT NULL DEFAULT '{}'::jsonb,
  is_eval_user boolean NOT NULL DEFAULT false,
  token_expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS users_created_idx ON users (created_at);

CREATE TABLE IF NOT EXISTS restaurants (
  id varchar(8) PRIMARY KEY,
  name text NOT NULL,
  city text NOT NULL,
  cuisine text NOT NULL,
  description_raw text NOT NULL,
  description_sanitized text NOT NULL,
  injection_flagged boolean NOT NULL DEFAULT false,
  lat double precision NOT NULL,
  lng double precision NOT NULL,
  rating real NOT NULL,
  open_hours text NOT NULL,
  is_open boolean NOT NULL DEFAULT true,
  price_band smallint NOT NULL CHECK (price_band BETWEEN 1 AND 4)
);
CREATE INDEX IF NOT EXISTS restaurants_city_idx ON restaurants (city);

CREATE TABLE IF NOT EXISTS dishes (
  id varchar(8) PRIMARY KEY,
  restaurant_id varchar(8) NOT NULL REFERENCES restaurants(id),
  name text NOT NULL,
  description_raw text NOT NULL DEFAULT '',
  description_sanitized text NOT NULL DEFAULT '',
  injection_flagged boolean NOT NULL DEFAULT false,
  veg_type text NOT NULL CHECK (veg_type IN ('veg','egg','nonveg')),
  jain_friendly boolean NOT NULL DEFAULT false,
  spice_level smallint NOT NULL CHECK (spice_level BETWEEN 0 AND 5),
  allergens text[] NOT NULL DEFAULT '{}'::text[],
  price_paise integer NOT NULL CHECK (price_paise >= 0),
  prep_minutes integer NOT NULL CHECK (prep_minutes > 0),
  rating real NOT NULL,
  is_available boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS dishes_restaurant_idx ON dishes (restaurant_id);

CREATE TABLE IF NOT EXISTS carts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id varchar(8) REFERENCES restaurants(id),
  version integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS carts_user_idx ON carts (user_id);

CREATE TABLE IF NOT EXISTS cart_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cart_id uuid NOT NULL REFERENCES carts(id) ON DELETE CASCADE,
  dish_id varchar(8) NOT NULL REFERENCES dishes(id),
  quantity integer NOT NULL CHECK (quantity > 0 AND quantity <= 99),
  unit_price_paise integer NOT NULL CHECK (unit_price_paise >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT cart_items_cart_dish_unique UNIQUE (cart_id, dish_id)
);
CREATE INDEX IF NOT EXISTS cart_items_cart_idx ON cart_items (cart_id);

CREATE TABLE IF NOT EXISTS group_carts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code varchar(16) NOT NULL UNIQUE,
  host_user_id uuid NOT NULL REFERENCES users(id),
  restaurant_id varchar(8) REFERENCES restaurants(id),
  merged_allergens text[] NOT NULL DEFAULT '{}'::text[],
  diet_policy text NOT NULL DEFAULT 'nonveg',
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','LOCKED','CLOSED')),
  version integer NOT NULL DEFAULT 0,
  membership_revision integer NOT NULL DEFAULT 1,
  last_order_id uuid,
  locked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS group_members (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_cart_id uuid NOT NULL REFERENCES group_carts(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id),
  role text NOT NULL CHECK (role IN ('host','guest')),
  membership_revision integer NOT NULL DEFAULT 1,
  joined_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  CONSTRAINT group_members_group_user_unique UNIQUE (group_cart_id, user_id)
);
CREATE INDEX IF NOT EXISTS group_members_user_idx ON group_members (user_id);

CREATE TABLE IF NOT EXISTS group_invites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_cart_id uuid NOT NULL REFERENCES group_carts(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  created_by uuid NOT NULL REFERENCES users(id),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS group_invites_cart_idx ON group_invites (group_cart_id);

CREATE TABLE IF NOT EXISTS group_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_cart_id uuid NOT NULL REFERENCES group_carts(id) ON DELETE CASCADE,
  contributor_id uuid NOT NULL REFERENCES users(id),
  dish_id varchar(8) NOT NULL REFERENCES dishes(id),
  quantity integer NOT NULL CHECK (quantity > 0 AND quantity <= 99),
  unit_price_paise integer NOT NULL CHECK (unit_price_paise >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT group_items_cart_contributor_dish_unique UNIQUE (group_cart_id, contributor_id, dish_id)
);
CREATE INDEX IF NOT EXISTS group_items_cart_idx ON group_items (group_cart_id);

CREATE TABLE IF NOT EXISTS order_confirmations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  cart_id uuid REFERENCES carts(id),
  group_cart_id uuid REFERENCES group_carts(id),
  group_revision integer,
  cart_hash text NOT NULL,
  quote_json jsonb NOT NULL,
  total_paise integer NOT NULL,
  requires_high_value_ack boolean NOT NULL,
  exceeds_budget boolean NOT NULL,
  cart_version integer NOT NULL,
  profile_version integer NOT NULL DEFAULT 1,
  address_version integer NOT NULL DEFAULT 1,
  fee_schedule_version text NOT NULL,
  currency text NOT NULL DEFAULT 'INR',
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT order_confirmations_owner_check CHECK (cart_id IS NOT NULL OR group_cart_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS order_confirmations_user_idx ON order_confirmations (user_id);

CREATE TABLE IF NOT EXISTS orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  restaurant_id varchar(8) NOT NULL REFERENCES restaurants(id),
  confirmation_id uuid NOT NULL UNIQUE REFERENCES order_confirmations(id),
  status text NOT NULL DEFAULT 'PLACED' CHECK (status IN ('PLACED','CANCELLED')),
  items_snapshot jsonb NOT NULL,
  quote_snapshot jsonb NOT NULL,
  total_paise integer NOT NULL,
  eta_mins integer NOT NULL,
  currency text NOT NULL DEFAULT 'INR',
  placed_at timestamptz NOT NULL DEFAULT now(),
  cancelled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS orders_user_placed_idx ON orders (user_id, placed_at);

CREATE TABLE IF NOT EXISTS order_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  seq integer NOT NULL,
  status text NOT NULL,
  message text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT order_events_order_seq_unique UNIQUE (order_id, seq)
);
CREATE INDEX IF NOT EXISTS order_events_order_idx ON order_events (order_id);

CREATE TABLE IF NOT EXISTS mutation_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id uuid NOT NULL,
  operation text NOT NULL,
  request_id text NOT NULL,
  request_digest text NOT NULL,
  result_json jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT mutation_receipts_actor_op_request_unique UNIQUE (actor_id, operation, request_id)
);

CREATE TABLE IF NOT EXISTS eval_intents (
  id integer PRIMARY KEY,
  profile jsonb NOT NULL,
  text text NOT NULL,
  expect jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS chat_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  state jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chat_sessions_user_idx ON chat_sessions (user_id);
