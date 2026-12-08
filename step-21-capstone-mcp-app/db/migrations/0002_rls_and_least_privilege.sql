-- Migration 0002: Forced Row-Level Security and least-privilege grants
-- Every tenant-owned table enforces `org_id = current_setting('app.tenant_id', true)`.

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'suppliers',
    'products',
    'stock_movements',
    'purchase_orders',
    'purchase_order_items',
    'company_settings'
  ]
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', tbl || '_tenant_isolation', tbl);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I USING (org_id = current_setting(''app.tenant_id'', true)) WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      tbl || '_tenant_isolation',
      tbl
    );
  END LOOP;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_connector') THEN
    GRANT USAGE ON SCHEMA public TO stockroom_connector;
    GRANT SELECT, INSERT, UPDATE, DELETE ON
      public.suppliers,
      public.products,
      public.stock_movements,
      public.purchase_orders,
      public.purchase_order_items,
      public.company_settings
      TO stockroom_connector;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO stockroom_connector;
  END IF;
END $$;
