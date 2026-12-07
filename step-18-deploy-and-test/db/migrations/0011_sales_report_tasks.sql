-- Migration 0011: MCP Tasks lifecycle fields on `sales_reports`.
-- Adds `input_required` status, multi-year date range tracking (`from_date`,
-- `to_date`, `span_days`), size estimation (`estimated_orders`), pending
-- elicitation payload (`input_requests`), and cancellation metadata.
-- Forced RLS from 0010_sales_reports.sql continues to apply to all rows.

ALTER TABLE public.sales_reports
  DROP CONSTRAINT IF EXISTS sales_reports_status_check;

ALTER TABLE public.sales_reports
  ADD CONSTRAINT sales_reports_status_check
  CHECK (status IN (
    'queued',
    'running',
    'input_required',
    'waiting_for_approval',
    'publishing',
    'completed',
    'refused',
    'failed',
    'cancelled'
  ));

ALTER TABLE public.sales_reports
  ADD COLUMN IF NOT EXISTS from_date DATE,
  ADD COLUMN IF NOT EXISTS to_date DATE,
  ADD COLUMN IF NOT EXISTS span_days INTEGER,
  ADD COLUMN IF NOT EXISTS estimated_orders INTEGER,
  ADD COLUMN IF NOT EXISTS input_requests JSONB,
  ADD COLUMN IF NOT EXISTS cancelled_by_user_id TEXT,
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cancellation_reason TEXT;
