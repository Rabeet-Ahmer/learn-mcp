import { forTenant, type QueryRunner } from "../db/client.js";
import type { TenantScope } from "../db/client.js";
import type {
  ReportStatusRecord,
  SalesReportData,
  SalesReportStatus,
  TaskInputRequests,
} from "./types.js";

interface SalesReportRow {
  org_id: string;
  report_id: string;
  created_by_user_id: string;
  year: number;
  from_date: string | Date | null;
  to_date: string | Date | null;
  span_days: number | null;
  estimated_orders: number | null;
  input_requests: TaskInputRequests | string | null;
  status: SalesReportStatus;
  current_step: string;
  progress_orders_read: number;
  progress_pages_read: number;
  approved_by_user_id: string | null;
  approved_at: string | Date | null;
  refusal_reason: string | null;
  error_message: string | null;
  cancelled_by_user_id: string | null;
  cancelled_at: string | Date | null;
  cancellation_reason: string | null;
  summary: string | null;
  report: SalesReportData | string | null;
  created_at: string | Date;
  updated_at: string | Date;
  finished_at: string | Date | null;
  published_at: string | Date | null;
}

const REPORT_COLUMNS = `org_id, report_id, created_by_user_id, year,
  from_date::text, to_date::text, span_days, estimated_orders, input_requests,
  status, current_step, progress_orders_read, progress_pages_read,
  approved_by_user_id, approved_at::text, refusal_reason, error_message,
  cancelled_by_user_id, cancelled_at::text, cancellation_reason,
  summary, report, created_at::text, updated_at::text,
  finished_at::text, published_at::text`;

/**
 * `pg` returns a TIMESTAMPTZ as a JavaScript `Date` unless the query casts it to
 * text. The MCP output schemas (and the model-facing JSON) expect strings, so
 * normalize here as well; otherwise a report with an approval timestamp fails
 * its own status validation with "expected string, received Date".
 */
function timestampToText(value: string | Date | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

function parseJsonColumn<T>(value: T | string | null): T | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as T;
    } catch {
      return null;
    }
  }
  return value;
}

function mapReportRow(row: SalesReportRow): ReportStatusRecord {
  return {
    orgId: row.org_id,
    reportId: row.report_id,
    createdByUserId: row.created_by_user_id,
    year: row.year,
    fromDate: timestampToText(row.from_date)?.slice(0, 10) ?? null,
    toDate: timestampToText(row.to_date)?.slice(0, 10) ?? null,
    spanDays: row.span_days ?? null,
    estimatedOrders: row.estimated_orders ?? null,
    inputRequests: parseJsonColumn(row.input_requests),
    status: row.status,
    currentStep: row.current_step,
    progressOrdersRead: row.progress_orders_read,
    progressPagesRead: row.progress_pages_read,
    approvedByUserId: row.approved_by_user_id,
    approvedAt: timestampToText(row.approved_at),
    refusalReason: row.refusal_reason,
    errorMessage: row.error_message,
    cancelledByUserId: row.cancelled_by_user_id,
    cancelledAt: timestampToText(row.cancelled_at),
    cancellationReason: row.cancellation_reason,
    summary: row.summary,
    report: parseJsonColumn(row.report),
    createdAt: timestampToText(row.created_at)!,
    updatedAt: timestampToText(row.updated_at)!,
    finishedAt: timestampToText(row.finished_at),
    publishedAt: timestampToText(row.published_at),
  };
}

async function readReportRow(
  tx: QueryRunner,
  orgId: string,
  reportId: string,
): Promise<ReportStatusRecord | null> {
  const rows = await tx.query<SalesReportRow>(
    `SELECT ${REPORT_COLUMNS}
     FROM public.sales_reports
     WHERE org_id = $1 AND report_id = $2
     LIMIT 1`,
    [orgId, reportId],
  );
  return rows[0] ? mapReportRow(rows[0]) : null;
}

/**
 * Creates the status row before the Workflow instance starts, so a status call
 * has something to read even if instance creation is slow. `ON CONFLICT DO
 * NOTHING` makes a retried create safe.
 */
export async function createSalesReportRecord(
  ctx: TenantScope,
  input: {
    reportId: string;
    year: number;
    userId: string;
    fromDate?: string;
    toDate?: string;
    spanDays?: number;
  },
): Promise<void> {
  await forTenant(ctx, async (tx) => {
    await tx.query(
      `INSERT INTO public.sales_reports (
         org_id, report_id, created_by_user_id, year,
         from_date, to_date, span_days, status, current_step
       ) VALUES ($1, $2, $3, $4, $5::date, $6::date, $7, 'queued', 'queued')
       ON CONFLICT (org_id, report_id) DO NOTHING`,
      [
        ctx.orgId,
        input.reportId,
        input.userId,
        input.year,
        input.fromDate ?? null,
        input.toDate ?? null,
        input.spanDays ?? null,
      ],
    );
  });
}

/** Reads one report inside the caller's company. A guessed ID from another company returns null. */
export async function getSalesReport(
  ctx: TenantScope,
  reportId: string,
): Promise<ReportStatusRecord | null> {
  return forTenant(ctx, (tx) => readReportRow(tx, ctx.orgId, reportId));
}

/** Lists reports (tasks) for the caller's company, newest first. */
export async function listSalesReports(
  ctx: TenantScope,
  limit = 20,
): Promise<ReportStatusRecord[]> {
  return forTenant(ctx, async (tx) => {
    const rows = await tx.query<SalesReportRow>(
      `SELECT ${REPORT_COLUMNS}
       FROM public.sales_reports
       WHERE org_id = $1
       ORDER BY created_at DESC, report_id DESC
       LIMIT $2`,
      [ctx.orgId, Math.max(1, Math.min(limit, 100))],
    );
    return rows.map(mapReportRow);
  });
}

/**
 * Writes page progress inside the page step's own transaction. `GREATEST`
 * means a retried page can never move progress backwards.
 */
export async function updateReportProgressWithRunner(
  tx: QueryRunner,
  orgId: string,
  reportId: string,
  progress: {
    currentStep: string;
    ordersRead: number;
    pagesRead: number;
  },
): Promise<void> {
  await tx.query(
    `UPDATE public.sales_reports
     SET status = CASE WHEN status = 'queued' THEN 'running' ELSE status END,
         current_step = $3,
         progress_orders_read = GREATEST(progress_orders_read, $4),
         progress_pages_read = GREATEST(progress_pages_read, $5),
         updated_at = now()
     WHERE org_id = $1 AND report_id = $2
       AND status NOT IN ('completed', 'refused', 'failed', 'cancelled')`,
    [orgId, reportId, progress.currentStep, progress.ordersRead, progress.pagesRead],
  );
}

export async function updateReportProgress(
  ctx: TenantScope,
  reportId: string,
  progress: { currentStep: string; ordersRead: number; pagesRead: number },
): Promise<void> {
  await forTenant(ctx, (tx) =>
    updateReportProgressWithRunner(tx, ctx.orgId, reportId, progress),
  );
}

/**
 * Saves the finished report and moves the run to `waiting_for_approval` in one
 * transaction. Writing the same report twice produces the same row, so the step
 * is safe to retry. Terminal rows are never overwritten.
 */
export async function saveGeneratedReport(
  ctx: TenantScope,
  reportId: string,
  report: SalesReportData,
): Promise<void> {
  await forTenant(ctx, async (tx) => {
    await tx.query(
      `UPDATE public.sales_reports
       SET status = CASE
             WHEN status IN ('completed', 'refused', 'failed', 'cancelled') THEN status
             ELSE 'waiting_for_approval'
           END,
           current_step = 'waiting-for-approval',
           report = $3::jsonb,
           summary = $4,
           progress_orders_read = GREATEST(progress_orders_read, $5),
           progress_pages_read = GREATEST(progress_pages_read, $6),
           updated_at = now()
       WHERE org_id = $1 AND report_id = $2`,
      [
        ctx.orgId,
        reportId,
        JSON.stringify(report),
        report.summary,
        report.ordersRead,
        report.pagesRead,
      ],
    );
    await tx.query(
      `INSERT INTO public.sales_report_events (org_id, report_id, event_id, event_type, detail)
       VALUES ($1, $2, 'generated', 'generated', $3)
       ON CONFLICT (org_id, report_id, event_id) DO NOTHING`,
      [ctx.orgId, reportId, report.summary.slice(0, 500)],
    );
  });
}

/** Records a refusal with a reason the model can repeat to the user. Idempotent. */
export async function markReportRefused(
  ctx: TenantScope,
  reportId: string,
  reason: string,
  currentStep: string,
): Promise<void> {
  await forTenant(ctx, async (tx) => {
    await tx.query(
      `UPDATE public.sales_reports
       SET status = CASE WHEN status = 'completed' THEN status ELSE 'refused' END,
           current_step = $3,
           refusal_reason = $4,
           updated_at = now(),
           finished_at = CASE WHEN status = 'completed' THEN finished_at ELSE COALESCE(finished_at, now()) END
       WHERE org_id = $1 AND report_id = $2`,
      [ctx.orgId, reportId, currentStep, reason.slice(0, 1000)],
    );
    await tx.query(
      `INSERT INTO public.sales_report_events (org_id, report_id, event_id, event_type, detail)
       VALUES ($1, $2, $3, 'refused', $4)
       ON CONFLICT (org_id, report_id, event_id) DO NOTHING`,
      [ctx.orgId, reportId, `refused:${currentStep}`, reason.slice(0, 500)],
    );
  });
}

/** Records a failure that stopped the run from producing a report. Idempotent. */
export async function markReportFailed(
  ctx: TenantScope,
  reportId: string,
  message: string,
  currentStep = "failed",
): Promise<void> {
  await forTenant(ctx, async (tx) => {
    await tx.query(
      `UPDATE public.sales_reports
       SET status = CASE
             WHEN status IN ('completed', 'refused', 'cancelled') THEN status
             ELSE 'failed'
           END,
           current_step = $3,
           error_message = $4,
           updated_at = now(),
           finished_at = CASE
             WHEN status IN ('completed', 'refused', 'cancelled') THEN finished_at
             ELSE COALESCE(finished_at, now())
           END
       WHERE org_id = $1 AND report_id = $2`,
      [ctx.orgId, reportId, currentStep, message.slice(0, 1000)],
    );
  });
}

/** Marks the run as publishing, so the status tool can show the last stage. */
export async function markReportPublishing(
  ctx: TenantScope,
  reportId: string,
  approverUserId: string,
  approvedAt: string,
): Promise<void> {
  await forTenant(ctx, async (tx) => {
    await tx.query(
      `UPDATE public.sales_reports
       SET status = CASE WHEN status = 'waiting_for_approval' THEN 'publishing' ELSE status END,
           current_step = 'publishing',
           approved_by_user_id = COALESCE(approved_by_user_id, $3),
           approved_at = COALESCE(approved_at, $4::timestamptz),
           updated_at = now()
       WHERE org_id = $1 AND report_id = $2
         AND status NOT IN ('completed', 'refused', 'failed', 'cancelled')`,
      [ctx.orgId, reportId, approverUserId, approvedAt],
    );
  });
}

/** Moves a task into `input_required` with an elicitation form while the Workflow waits. */
export async function markReportInputRequired(
  ctx: TenantScope,
  reportId: string,
  input: {
    estimatedOrders: number;
    currentStep: string;
    inputRequests: TaskInputRequests;
  },
): Promise<void> {
  await forTenant(ctx, async (tx) => {
    await tx.query(
      `UPDATE public.sales_reports
       SET status = CASE
             WHEN status IN ('completed', 'refused', 'failed', 'cancelled') THEN status
             ELSE 'input_required'
           END,
           current_step = $3,
           estimated_orders = COALESCE(estimated_orders, $4),
           input_requests = $5::jsonb,
           updated_at = now()
       WHERE org_id = $1 AND report_id = $2`,
      [
        ctx.orgId,
        reportId,
        input.currentStep,
        input.estimatedOrders,
        JSON.stringify(input.inputRequests),
      ],
    );
    await tx.query(
      `INSERT INTO public.sales_report_events (org_id, report_id, event_id, event_type, detail)
       VALUES ($1, $2, $3, 'input_required', $4)
       ON CONFLICT (org_id, report_id, event_id) DO NOTHING`,
      [
        ctx.orgId,
        reportId,
        `input_required:${input.currentStep}`,
        `Awaiting confirmation for ~${input.estimatedOrders} orders.`,
      ],
    );
  });
}

/** Resumes a task after the user confirmed the multi-year report. */
export async function markReportConfirmationAccepted(
  ctx: TenantScope,
  reportId: string,
  userId: string,
): Promise<void> {
  await forTenant(ctx, async (tx) => {
    await tx.query(
      `UPDATE public.sales_reports
       SET status = CASE
             WHEN status IN ('completed', 'refused', 'failed', 'cancelled') THEN status
             ELSE 'running'
           END,
           current_step = 'confirmation-accepted',
           input_requests = NULL,
           updated_at = now()
       WHERE org_id = $1 AND report_id = $2`,
      [ctx.orgId, reportId],
    );
    await tx.query(
      `INSERT INTO public.sales_report_events (org_id, report_id, event_id, event_type, actor_user_id, detail)
       VALUES ($1, $2, 'confirmed', 'confirmed', $3, 'User confirmed multi-year report.')
       ON CONFLICT (org_id, report_id, event_id) DO NOTHING`,
      [ctx.orgId, reportId, userId],
    );
  });
}

/** Cancels a task and clears any pending `input_requests`. Idempotent. */
export async function markReportCancelled(
  ctx: TenantScope,
  reportId: string,
  reason: string,
  currentStep = "cancelled",
  cancelledByUserId?: string,
): Promise<ReportStatusRecord | null> {
  return forTenant(ctx, async (tx) => {
    await tx.query(
      `UPDATE public.sales_reports
       SET status = CASE
             WHEN status IN ('completed', 'refused', 'failed') THEN status
             ELSE 'cancelled'
           END,
           current_step = CASE
             WHEN status IN ('completed', 'refused', 'failed') THEN current_step
             ELSE $3
           END,
           input_requests = NULL,
           cancellation_reason = COALESCE(cancellation_reason, $4),
           cancelled_by_user_id = COALESCE(cancelled_by_user_id, $5),
           cancelled_at = CASE
             WHEN status IN ('completed', 'refused', 'failed') THEN cancelled_at
             ELSE COALESCE(cancelled_at, now())
           END,
           updated_at = now(),
           finished_at = CASE
             WHEN status IN ('completed', 'refused', 'failed') THEN finished_at
             ELSE COALESCE(finished_at, now())
           END
       WHERE org_id = $1 AND report_id = $2`,
      [
        ctx.orgId,
        reportId,
        currentStep,
        reason.slice(0, 1000),
        cancelledByUserId ?? null,
      ],
    );
    await tx.query(
      `INSERT INTO public.sales_report_events (org_id, report_id, event_id, event_type, actor_user_id, detail)
       VALUES ($1, $2, $3, 'cancelled', $4, $5)
       ON CONFLICT (org_id, report_id, event_id) DO NOTHING`,
      [
        ctx.orgId,
        reportId,
        `cancelled:${currentStep}`,
        cancelledByUserId ?? null,
        reason.slice(0, 500),
      ],
    );
    return readReportRow(tx, ctx.orgId, reportId);
  });
}

/**
 * Publishes the report. `COALESCE(published_at, now())` makes a retried publish
 * return the original timestamp instead of moving it forward.
 */
export async function markReportPublished(
  ctx: TenantScope,
  reportId: string,
  approval: { approvedByUserId: string; approvedAt: string },
): Promise<ReportStatusRecord | null> {
  return forTenant(ctx, async (tx) => {
    await tx.query(
      `UPDATE public.sales_reports
       SET status = CASE WHEN status IN ('refused', 'cancelled') THEN status ELSE 'completed' END,
           current_step = CASE WHEN status IN ('refused', 'cancelled') THEN current_step ELSE 'published' END,
           approved_by_user_id = COALESCE(approved_by_user_id, $3),
           approved_at = COALESCE(approved_at, $4::timestamptz),
           published_at = CASE
             WHEN status IN ('refused', 'cancelled') THEN published_at
             ELSE COALESCE(published_at, now())
           END,
           updated_at = now(),
           finished_at = CASE
             WHEN status IN ('refused', 'cancelled') THEN finished_at
             ELSE COALESCE(finished_at, now())
           END
       WHERE org_id = $1 AND report_id = $2`,
      [ctx.orgId, reportId, approval.approvedByUserId, approval.approvedAt],
    );
    await tx.query(
      `INSERT INTO public.sales_report_events (org_id, report_id, event_id, event_type, actor_user_id, detail)
       VALUES ($1, $2, 'published', 'published', $3, 'Report published.')
       ON CONFLICT (org_id, report_id, event_id) DO NOTHING`,
      [ctx.orgId, reportId, approval.approvedByUserId],
    );
    return readReportRow(tx, ctx.orgId, reportId);
  });
}

export async function recordReportEvent(
  ctx: TenantScope,
  reportId: string,
  event: {
    eventId: string;
    eventType: string;
    actorUserId?: string;
    detail?: string;
  },
): Promise<void> {
  await forTenant(ctx, async (tx) => {
    await tx.query(
      `INSERT INTO public.sales_report_events (org_id, report_id, event_id, event_type, actor_user_id, detail)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (org_id, report_id, event_id) DO NOTHING`,
      [
        ctx.orgId,
        reportId,
        event.eventId,
        event.eventType,
        event.actorUserId ?? null,
        event.detail?.slice(0, 500) ?? null,
      ],
    );
  });
}
