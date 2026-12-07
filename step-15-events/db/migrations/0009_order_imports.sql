-- Migration 0009: Background order imports via Cloudflare Queues.
-- Tracks import jobs and per-row failures in Neon under the same forced RLS
-- policies as other business tables. Idempotency is enforced by
-- order_import_processed (org_id, import_id, row_number).

CREATE TABLE IF NOT EXISTS public.order_imports (
  org_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  created_by_user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'processing', 'completed', 'completed_with_errors', 'refused', 'failed')),
  total_rows INTEGER NOT NULL CHECK (total_rows >= 0),
  processed_rows INTEGER NOT NULL DEFAULT 0 CHECK (processed_rows >= 0),
  succeeded_rows INTEGER NOT NULL DEFAULT 0 CHECK (succeeded_rows >= 0),
  failed_rows INTEGER NOT NULL DEFAULT 0 CHECK (failed_rows >= 0),
  refusal_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, import_id)
);

CREATE TABLE IF NOT EXISTS public.order_import_processed (
  org_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  row_number INTEGER NOT NULL CHECK (row_number > 0),
  outcome TEXT NOT NULL CHECK (outcome IN ('succeeded', 'failed')),
  order_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id)
    REFERENCES public.order_imports (org_id, import_id)
    ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS public.order_import_failures (
  org_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  row_number INTEGER NOT NULL CHECK (row_number > 0),
  reason TEXT NOT NULL,
  raw_row TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id)
    REFERENCES public.order_imports (org_id, import_id)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS order_imports_org_created_idx
  ON public.order_imports (org_id, created_at DESC, import_id DESC);

CREATE INDEX IF NOT EXISTS order_import_failures_org_import_row_idx
  ON public.order_import_failures (org_id, import_id, row_number ASC);

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.order_imports,
  public.order_import_processed,
  public.order_import_failures
TO stockroom_connector;

REVOKE TRUNCATE ON TABLE
  public.order_imports,
  public.order_import_processed,
  public.order_import_failures
FROM PUBLIC, stockroom_connector, CURRENT_USER;

ALTER TABLE public.order_imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_imports FORCE ROW LEVEL SECURITY;
ALTER TABLE public.order_import_processed ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_import_processed FORCE ROW LEVEL SECURITY;
ALTER TABLE public.order_import_failures ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_import_failures FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.order_imports;
CREATE POLICY tenant_isolation ON public.order_imports
  AS PERMISSIVE FOR ALL TO stockroom_connector
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS tenant_isolation ON public.order_import_processed;
CREATE POLICY tenant_isolation ON public.order_import_processed
  AS PERMISSIVE FOR ALL TO stockroom_connector
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS tenant_isolation ON public.order_import_failures;
CREATE POLICY tenant_isolation ON public.order_import_failures
  AS PERMISSIVE FOR ALL TO stockroom_connector
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
