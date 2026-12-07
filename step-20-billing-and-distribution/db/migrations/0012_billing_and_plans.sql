-- Migration 0012: Billing plans, company subscriptions, Stripe checkout sessions,
-- and idempotent Stripe webhook event log.
--
-- Multi-tenancy & security:
-- - `public.plans` is a global read-only catalog for `stockroom_connector`.
-- - `company_subscriptions`, `stripe_checkout_sessions`, and `stripe_webhook_events`
--   all carry `org_id` with forced row-level security (`app.tenant_id`).

CREATE TABLE IF NOT EXISTS public.plans (
  id TEXT PRIMARY KEY CHECK (id IN ('free', 'pro', 'team')),
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  monthly_price_cents INTEGER NOT NULL CHECK (monthly_price_cents >= 0),
  monthly_unit_limit INTEGER NOT NULL CHECK (monthly_unit_limit > 0),
  max_bulk_import_rows INTEGER NOT NULL CHECK (max_bulk_import_rows > 0),
  allow_year_reports BOOLEAN NOT NULL DEFAULT true,
  stripe_product_id TEXT,
  stripe_price_id TEXT,
  features_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO public.plans (
  id,
  name,
  description,
  monthly_price_cents,
  monthly_unit_limit,
  max_bulk_import_rows,
  allow_year_reports,
  features_json
)
VALUES
  (
    'free',
    'Free',
    'Starter tier for small Stockroom teams evaluating MCP sales workflows.',
    0,
    100,
    50,
    true,
    '["100 monthly tool units", "Up to 50 rows per bulk CSV import", "Standard sales KPIs, orders & draft orders", "Community support"]'::jsonb
  ),
  (
    'pro',
    'Pro',
    'Production tier for growing distributors running daily analytics and imports.',
    2900,
    5000,
    250,
    true,
    '["5,000 monthly tool units", "Up to 250 rows per bulk CSV import", "Full sales dashboard & durable reports", "Email support"]'::jsonb
  ),
  (
    'team',
    'Team',
    'High-volume tier for multi-user sales teams, bulk imports, and enterprise SSO.',
    9900,
    25000,
    500,
    true,
    '["25,000 monthly tool units", "Up to 500 rows per bulk CSV import", "Priority durable workflows & event webhooks", "Dedicated onboarding"]'::jsonb
  )
ON CONFLICT (id) DO UPDATE SET
  name = EXCLUDED.name,
  description = EXCLUDED.description,
  monthly_price_cents = EXCLUDED.monthly_price_cents,
  monthly_unit_limit = EXCLUDED.monthly_unit_limit,
  max_bulk_import_rows = EXCLUDED.max_bulk_import_rows,
  allow_year_reports = EXCLUDED.allow_year_reports,
  features_json = EXCLUDED.features_json,
  updated_at = now();

CREATE TABLE IF NOT EXISTS public.company_subscriptions (
  org_id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL DEFAULT 'free' REFERENCES public.plans(id),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'trialing', 'past_due', 'canceled')),
  stripe_customer_id TEXT,
  stripe_subscription_id TEXT,
  current_period_start TIMESTAMPTZ NOT NULL DEFAULT date_trunc('month', now()),
  current_period_end TIMESTAMPTZ NOT NULL DEFAULT (date_trunc('month', now()) + interval '1 month'),
  last_event_created_at BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.stripe_checkout_sessions (
  session_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  plan_id TEXT NOT NULL REFERENCES public.plans(id),
  created_by_user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'complete', 'expired')),
  checkout_url TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS stripe_checkout_sessions_org_idx
  ON public.stripe_checkout_sessions (org_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.stripe_webhook_events (
  event_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  stripe_created_at BIGINT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS stripe_webhook_events_org_idx
  ON public.stripe_webhook_events (org_id, processed_at DESC);

-- Forced Row-Level Security on all tenant-owned billing tables.
ALTER TABLE public.company_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_subscriptions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS company_subscriptions_tenant_isolation ON public.company_subscriptions;
CREATE POLICY company_subscriptions_tenant_isolation
  ON public.company_subscriptions
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.stripe_checkout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stripe_checkout_sessions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS stripe_checkout_sessions_tenant_isolation ON public.stripe_checkout_sessions;
CREATE POLICY stripe_checkout_sessions_tenant_isolation
  ON public.stripe_checkout_sessions
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.stripe_webhook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stripe_webhook_events FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS stripe_webhook_events_tenant_isolation ON public.stripe_webhook_events;
CREATE POLICY stripe_webhook_events_tenant_isolation
  ON public.stripe_webhook_events
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Least-privilege grants for the Worker's `stockroom_connector` role.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_connector') THEN
    GRANT SELECT ON public.plans TO stockroom_connector;
    GRANT SELECT, INSERT, UPDATE ON public.company_subscriptions TO stockroom_connector;
    GRANT SELECT, INSERT, UPDATE ON public.stripe_checkout_sessions TO stockroom_connector;
    GRANT SELECT, INSERT ON public.stripe_webhook_events TO stockroom_connector;
  END IF;
END $$;
