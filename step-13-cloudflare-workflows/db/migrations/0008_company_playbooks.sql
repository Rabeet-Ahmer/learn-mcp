-- Migration 0008: Per-company sales playbooks stored in Neon with forced
-- Row-Level Security and least-privilege grants for `stockroom_connector`.
--
-- A playbook is plain data: a sales target, a short list of product terms and a
-- short list of sign-off steps. The server renders it into the company-playbook
-- skill as quoted values, never as instructions to the model.

CREATE TABLE IF NOT EXISTS public.company_playbooks (
  org_id TEXT PRIMARY KEY,
  sales_target NUMERIC(12, 2) NOT NULL CHECK (sales_target >= 0),
  product_terms TEXT[] NOT NULL DEFAULT '{}'::text[]
    CHECK (cardinality(product_terms) BETWEEN 1 AND 8),
  sign_off_steps TEXT[] NOT NULL DEFAULT '{}'::text[]
    CHECK (cardinality(sign_off_steps) BETWEEN 1 AND 8),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by TEXT NOT NULL
);

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.company_playbooks TO stockroom_connector;
REVOKE TRUNCATE ON TABLE public.company_playbooks FROM PUBLIC, stockroom_connector, CURRENT_USER;

ALTER TABLE public.company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_playbooks FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.company_playbooks;
CREATE POLICY tenant_isolation ON public.company_playbooks
  AS PERMISSIVE FOR ALL TO stockroom_connector
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Seed a playbook for the Stockroom demo tenant if present, so the
-- company-playbook skill has something useful to show after seeding.
INSERT INTO public.company_playbooks (
  org_id, sales_target, product_terms, sign_off_steps, updated_by
)
SELECT
  'org_demo_stockroom',
  250000.00,
  ARRAY[
    'Prices are quoted in PKR and exclude delivery unless the quote says otherwise.',
    'Cold-chain products ship only with insured, temperature-controlled delivery.'
  ],
  ARRAY[
    'Check the customer''s credit terms before confirming an order above 100,000 PKR.',
    'Ask a company admin to approve discounts above 10 percent.'
  ],
  'system_seed'
WHERE EXISTS (SELECT 1 FROM public.customers WHERE org_id = 'org_demo_stockroom')
ON CONFLICT (org_id) DO NOTHING;
