-- Migration 0006: Per-company settings stored in Neon with forced Row-Level Security
-- and least-privilege grants for `stockroom_connector`.

CREATE TABLE IF NOT EXISTS public.company_settings (
  org_id TEXT PRIMARY KEY,
  currency TEXT NOT NULL DEFAULT 'PKR' CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start INTEGER NOT NULL DEFAULT 7 CHECK (fiscal_year_start BETWEEN 1 AND 12),
  sales_threshold NUMERIC(12, 2) NOT NULL DEFAULT 50000.00 CHECK (sales_threshold >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by TEXT
);

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.company_settings TO stockroom_connector;
REVOKE TRUNCATE ON TABLE public.company_settings FROM PUBLIC, stockroom_connector, CURRENT_USER;

ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.company_settings;
CREATE POLICY tenant_isolation ON public.company_settings
  AS PERMISSIVE FOR ALL TO stockroom_connector
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Seed default settings for the Stockroom demo tenant if present.
INSERT INTO public.company_settings (org_id, currency, fiscal_year_start, sales_threshold, updated_by)
SELECT 'org_demo_stockroom', 'PKR', 7, 50000.00, 'system_seed'
WHERE EXISTS (SELECT 1 FROM public.customers WHERE org_id = 'org_demo_stockroom')
ON CONFLICT (org_id) DO NOTHING;
