-- Twiggy Genie: DB-backed Group Orders (additive, idempotent)
-- Safe to re-run after the base schema exists. Does not alter existing tables.

BEGIN;

CREATE TABLE IF NOT EXISTS group_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL,
  host_user_id uuid NOT NULL REFERENCES users(id),
  restaurant_id text NOT NULL REFERENCES restaurants(id),
  host_name text NOT NULL,
  status text NOT NULL DEFAULT 'OPEN',
  created_at timestamp NOT NULL DEFAULT NOW(),
  expires_at timestamp NOT NULL,
  CONSTRAINT group_orders_code_unique UNIQUE (code),
  CONSTRAINT group_orders_status_check CHECK (status IN ('OPEN', 'LOCKED', 'MERGED', 'CANCELLED'))
);

CREATE TABLE IF NOT EXISTS group_order_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_order_id uuid NOT NULL REFERENCES group_orders(id) ON DELETE CASCADE,
  participant_name text NOT NULL,
  dish_id text NOT NULL REFERENCES dishes(id),
  quantity integer NOT NULL,
  unit_price integer NOT NULL,
  created_at timestamp NOT NULL DEFAULT NOW(),
  CONSTRAINT group_order_items_participant_dish_unique UNIQUE (group_order_id, participant_name, dish_id)
);

CREATE INDEX IF NOT EXISTS group_order_items_group_order_id_idx
  ON group_order_items (group_order_id);

COMMIT;
