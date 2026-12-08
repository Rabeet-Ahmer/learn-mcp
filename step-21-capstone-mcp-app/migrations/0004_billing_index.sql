-- D1 control-plane billing index:
-- 1. Maps Stripe Checkout session IDs and Stripe customer/subscription IDs to
--    the authoritative `org_id` recorded on the server (never trusting Stripe
--    metadata from a client).
-- 2. Caches each company's current plan and subscription status so every tool
--    call and background job (Queues / Workflows) can check plan entitlements
--    without an extra Neon round-trip.

CREATE TABLE IF NOT EXISTS "stripe_session_org_index" (
  "session_id" text NOT NULL PRIMARY KEY,
  "org_id" text NOT NULL REFERENCES "organization" ("id") ON DELETE CASCADE,
  "plan_id" text NOT NULL CHECK ("plan_id" IN ('free', 'pro', 'team')),
  "created_by_user_id" text NOT NULL,
  "created_at" text NOT NULL
);

CREATE INDEX IF NOT EXISTS "stripe_session_org_idx"
  ON "stripe_session_org_index" ("org_id");

CREATE TABLE IF NOT EXISTS "stripe_customer_org_index" (
  "stripe_customer_id" text NOT NULL PRIMARY KEY,
  "org_id" text NOT NULL REFERENCES "organization" ("id") ON DELETE CASCADE,
  "stripe_subscription_id" text,
  "updated_at" text NOT NULL
);

CREATE INDEX IF NOT EXISTS "stripe_customer_sub_idx"
  ON "stripe_customer_org_index" ("stripe_subscription_id");

CREATE TABLE IF NOT EXISTS "company_billing_state" (
  "org_id" text NOT NULL PRIMARY KEY REFERENCES "organization" ("id") ON DELETE CASCADE,
  "plan_id" text NOT NULL DEFAULT 'free' CHECK ("plan_id" IN ('free', 'pro', 'team')),
  "status" text NOT NULL DEFAULT 'active' CHECK ("status" IN ('active', 'trialing', 'past_due', 'canceled')),
  "stripe_customer_id" text,
  "stripe_subscription_id" text,
  "last_event_created_at" integer NOT NULL DEFAULT 0,
  "updated_at" text NOT NULL
);

CREATE TABLE IF NOT EXISTS "stripe_processed_events" (
  "event_id" text NOT NULL PRIMARY KEY,
  "org_id" text NOT NULL,
  "event_type" text NOT NULL,
  "stripe_created_at" integer NOT NULL,
  "processed_at" text NOT NULL
);
