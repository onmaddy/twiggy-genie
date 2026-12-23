-- Twiggy Genie: PG 18.7 post-schema hardening (idempotent)
-- Why: drizzle-kit push can fail on Postgres 18.7 with 42P16 when applying
--      cart_items unique constraints. Run this after the base schema/tables exist
--      (or after `drizzle-kit push` fails at the cart_items constraint stage).
-- Safe to re-run.

BEGIN;

-- 1) Injection audit table (used by prompt-injection defense layer 4).
CREATE TABLE IF NOT EXISTS injection_alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  restaurant_id text REFERENCES restaurants(id),
  source text NOT NULL,
  reason text NOT NULL,
  filtered_clauses integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS injection_alerts_user_id_idx ON injection_alerts (user_id);
CREATE INDEX IF NOT EXISTS injection_alerts_created_at_idx ON injection_alerts (created_at);

-- 2) Cart line-item idempotency / uniqueness (PG 18.7-safe guarded DDL).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'cart_items_cart_id_dish_id_unique'
      AND conrelid = 'cart_items'::regclass
  ) THEN
    ALTER TABLE cart_items
      ADD CONSTRAINT cart_items_cart_id_dish_id_unique UNIQUE (cart_id, dish_id);
  END IF;
END $$;

COMMIT;
