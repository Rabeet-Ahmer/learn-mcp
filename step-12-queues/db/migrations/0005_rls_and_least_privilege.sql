-- Migration 0005: Least-privilege connector role, forced Row-Level Security (RLS),
-- lesson 19.10 gap closures, and cursor-pagination indexes.

-- 1. Create or harden the runtime connector role without BYPASSRLS or DDL privileges.
--    Login credentials are configured out-of-band via `scripts/setup-connector-role.ts`
--    so no database password is ever committed to migration files.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_connector') THEN
    CREATE ROLE stockroom_connector NOLOGIN NOCREATEDB NOCREATEROLE;
  ELSE
    ALTER ROLE stockroom_connector NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

-- 2. Lock down schemas: connector may resolve object names via USAGE, never CREATE/ALTER/DROP.
REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON SCHEMA staging FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO stockroom_connector;
GRANT USAGE ON SCHEMA staging TO stockroom_connector;

-- Prevent future objects in public/staging from being exposed by default.
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM PUBLIC, stockroom_connector;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM PUBLIC, stockroom_connector;
ALTER DEFAULT PRIVILEGES IN SCHEMA staging REVOKE ALL ON TABLES FROM PUBLIC, stockroom_connector;
ALTER DEFAULT PRIVILEGES IN SCHEMA staging REVOKE ALL ON FUNCTIONS FROM PUBLIC, stockroom_connector;

-- 3. Grant only the DML permissions each schema requires; hide schema_migrations completely.
REVOKE ALL ON TABLE public.schema_migrations FROM PUBLIC, stockroom_connector;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.customers,
  public.categories,
  public.products,
  public.orders,
  public.order_items
TO stockroom_connector;

GRANT SELECT ON TABLE
  staging.flat_sales,
  staging.sales_1nf,
  staging.orders_2nf,
  staging.order_lines_2nf
TO stockroom_connector;

-- 4. Lesson 19.10: RLS does not govern TRUNCATE; revoke TRUNCATE from both roles and PUBLIC.
REVOKE TRUNCATE ON TABLE
  public.customers,
  public.categories,
  public.products,
  public.orders,
  public.order_items,
  staging.flat_sales,
  staging.sales_1nf,
  staging.orders_2nf,
  staging.order_lines_2nf
FROM PUBLIC, stockroom_connector, CURRENT_USER;

-- 5. Lesson 19.10: ensure connector cannot reach SECURITY DEFINER functions,
--    materialized views, or views that do not have security_invoker enabled.
DO $$
DECLARE
  fn record;
  vw record;
  mv record;
BEGIN
  FOR fn IN
    SELECT n.nspname, p.proname, pg_get_function_identity_arguments(p.oid) AS args
    FROM pg_proc AS p
    JOIN pg_namespace AS n ON n.oid = p.pronamespace
    WHERE n.nspname IN ('public', 'staging')
      AND p.prosecdef = true
  LOOP
    EXECUTE format(
      'REVOKE EXECUTE ON FUNCTION %I.%I(%s) FROM PUBLIC, stockroom_connector',
      fn.nspname,
      fn.proname,
      fn.args
    );
  END LOOP;

  FOR vw IN
    SELECT n.nspname, c.relname
    FROM pg_class AS c
    JOIN pg_namespace AS n ON n.oid = c.relnamespace
    WHERE n.nspname IN ('public', 'staging')
      AND c.relkind = 'v'
      AND NOT COALESCE(
        'security_invoker=true' = ANY(c.reloptions)
        OR 'security_invoker=on' = ANY(c.reloptions),
        false
      )
  LOOP
    EXECUTE format(
      'REVOKE ALL ON TABLE %I.%I FROM PUBLIC, stockroom_connector',
      vw.nspname,
      vw.relname
    );
  END LOOP;

  FOR mv IN
    SELECT n.nspname, c.relname
    FROM pg_class AS c
    JOIN pg_namespace AS n ON n.oid = c.relnamespace
    WHERE n.nspname IN ('public', 'staging')
      AND c.relkind = 'm'
  LOOP
    EXECUTE format(
      'REVOKE ALL ON TABLE %I.%I FROM PUBLIC, stockroom_connector',
      mv.nspname,
      mv.relname
    );
  END LOOP;
END
$$;

-- 6. Lessons 19.8 & 19.9: ENABLE + FORCE Row-Level Security on every business table
--    and fail closed when app.tenant_id is unset or empty.
DO $$
DECLARE
  tbl text;
  business_tables text[] := ARRAY[
    'public.customers',
    'public.categories',
    'public.products',
    'public.orders',
    'public.order_items',
    'staging.flat_sales',
    'staging.sales_1nf',
    'staging.orders_2nf',
    'staging.order_lines_2nf'
  ];
BEGIN
  FOREACH tbl IN ARRAY business_tables
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %s', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s AS PERMISSIVE FOR ALL TO stockroom_connector USING (org_id = current_setting(''app.tenant_id'', true)) WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      tbl
    );
  END LOOP;
END
$$;

-- 7. Indexes for deterministic cursor pagination and filtered summaries.
CREATE INDEX IF NOT EXISTS idx_orders_org_date_id
  ON public.orders (org_id, order_date DESC, order_id DESC);

CREATE INDEX IF NOT EXISTS idx_orders_org_customer_date
  ON public.orders (org_id, customer_id, order_date DESC);

CREATE INDEX IF NOT EXISTS idx_order_items_org_product_order
  ON public.order_items (org_id, product_id, order_id);
