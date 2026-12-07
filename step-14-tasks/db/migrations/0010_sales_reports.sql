-- Migration 0010: Durable year-end sales reports via Cloudflare Workflows.
-- One row is the durable status for one Workflow instance, and one audit row is
-- added for each consequential event. Both tables carry `org_id` and use the
-- same forced RLS policy as every other business table.

CREATE TABLE IF NOT EXISTS public.sales_reports (
  org_id TEXT NOT NULL,
  report_id TEXT NOT NULL,
  created_by_user_id TEXT NOT NULL,
  year INTEGER NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN (
      'queued',
      'running',
      'waiting_for_approval',
      'publishing',
      'completed',
      'refused',
      'failed',
      'cancelled'
    )),
  current_step TEXT NOT NULL DEFAULT 'queued',
  progress_orders_read INTEGER NOT NULL DEFAULT 0 CHECK (progress_orders_read >= 0),
  progress_pages_read INTEGER NOT NULL DEFAULT 0 CHECK (progress_pages_read >= 0),
  approved_by_user_id TEXT,
  approved_at TIMESTAMPTZ,
  refusal_reason TEXT,
  error_message TEXT,
  summary TEXT,
  report JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  published_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, report_id)
);

CREATE TABLE IF NOT EXISTS public.sales_report_events (
  org_id TEXT NOT NULL,
  report_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  actor_user_id TEXT,
  detail TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, report_id, event_id),
  FOREIGN KEY (org_id, report_id)
    REFERENCES public.sales_reports (org_id, report_id)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS sales_reports_org_created_idx
  ON public.sales_reports (org_id, created_at DESC, report_id DESC);

CREATE INDEX IF NOT EXISTS sales_reports_org_status_idx
  ON public.sales_reports (org_id, status);

CREATE INDEX IF NOT EXISTS sales_report_events_org_report_created_idx
  ON public.sales_report_events (org_id, report_id, created_at ASC);

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.sales_reports,
  public.sales_report_events
TO stockroom_connector;

REVOKE TRUNCATE ON TABLE
  public.sales_reports,
  public.sales_report_events
FROM PUBLIC, stockroom_connector, CURRENT_USER;

ALTER TABLE public.sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_reports FORCE ROW LEVEL SECURITY;
ALTER TABLE public.sales_report_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_report_events FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.sales_reports;
CREATE POLICY tenant_isolation ON public.sales_reports
  AS PERMISSIVE FOR ALL TO stockroom_connector
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

DROP POLICY IF EXISTS tenant_isolation ON public.sales_report_events;
CREATE POLICY tenant_isolation ON public.sales_report_events
  AS PERMISSIVE FOR ALL TO stockroom_connector
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
