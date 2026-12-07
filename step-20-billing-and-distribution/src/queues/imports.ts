import { env } from "cloudflare:workers";
import { Client, type QueryResultRow } from "pg";
import { checkBackgroundBillingEntitlement } from "../billing/guard.js";
import { SalesDatabaseError } from "../db/client.js";
import { resolveTenantDatabaseRoute } from "../db/router.js";
import { createOrderForTenant } from "../orders/service.js";
import { normalizeCompanyRole, normalizeDbBindingName, normalizeIsolationTier, type CompanyRole } from "../tenant/context.js";
import type { TenantEnvelope } from "../tenant/helpers.js";
import { withSpan } from "../observability/tracing.js";
import { logTenantEvent } from "../tenant/logger.js";

export const IMPORT_QUEUE_NAME = "order-imports-step-20";
export const IMPORT_DLQ_NAME = "order-imports-step-20-dlq";
export const IMPORT_BATCH_SIZE = 50;
export const MAX_IMPORT_ROWS = 500;
export const MAX_CSV_BYTES = 256 * 1024;

export const IMPORT_CSV_HEADERS = [
  "customer_email",
  "sku",
  "quantity",
  "order_date",
  "status",
  "order_ref",
] as const;

export type ImportRowStatus = "pending" | "confirmed";

export interface OrderImportCsvRow {
  rowNumber: number;
  rawRow: string;
  customerEmail: string;
  sku: string;
  quantity: number;
  orderDate?: string;
  status: ImportRowStatus;
  orderRef?: string;
}

/** Message envelope carried on every queue message. */
export interface OrderImportQueueMessage {
  envelope: TenantEnvelope;
  importId: string;
  rows: OrderImportCsvRow[];
}

export interface ImportStatusFailure {
  rowNumber: number;
  reason: string;
  rawRow: string | null;
}

export interface ImportStatus {
  orgId: string;
  importId: string;
  status: string;
  totalRows: number;
  processedRows: number;
  succeededRows: number;
  failedRows: number;
  refusalReason: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
  failures: ImportStatusFailure[];
  failuresTruncated: boolean;
}

export interface TenantImportContext {
  orgId: string;
  userId: string;
  role: CompanyRole;
  tier: "shared" | "enterprise";
  dbBindingName: "HYPERDRIVE" | "HYPERDRIVE_ENTERPRISE";
}

type ImportTenantLookupResult =
  | { ok: true; context: TenantImportContext }
  | { ok: false; reason: string };

function isTransientError(error: unknown): boolean {
  if (error instanceof SalesDatabaseError) {
    return error.code === "DATABASE_UNAVAILABLE" || error.code === "QUERY_ERROR";
  }
  if (error instanceof Error) {
    const message = error.message.toLowerCase();
    return (
      message.includes("timeout") ||
      message.includes("network") ||
      message.includes("connection") ||
      message.includes("temporarily")
    );
  }
  return false;
}

async function lookupImportTenant(
  authDb: D1Database,
  orgId: string,
  userId: string,
): Promise<ImportTenantLookupResult> {
  const row = await authDb
    .prepare(
      `SELECT m.role AS role, t.tier AS tier, t.db_binding_name AS dbBindingName
       FROM member m
       LEFT JOIN tenants t ON t.org_id = m.organizationId
       WHERE m.organizationId = ? AND m.userId = ?
       LIMIT 1`,
    )
    .bind(orgId, userId)
    .first<{ role: string; tier: string | null; dbBindingName: string | null }>();

  if (!row) {
    return {
      ok: false,
      reason: "The user who started this import is no longer a member of this company.",
    };
  }

  const role = normalizeCompanyRole(row.role);
  if (role !== "admin" && role !== "member") {
    return { ok: false, reason: "The user who started this import no longer has a role that may import orders." };
  }

  const tier = normalizeIsolationTier(row.tier);
  const dbBindingName = normalizeDbBindingName(row.dbBindingName, tier);

  const billing = await checkBackgroundBillingEntitlement(authDb, orgId);
  if (!billing.ok) {
    return { ok: false, reason: billing.reason };
  }

  return { ok: true, context: { orgId, userId, role, tier, dbBindingName } };
}

async function withTenantPgClient<T>(
  ctx: TenantImportContext,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const route = resolveTenantDatabaseRoute(ctx);
  const client = new Client({ connectionString: route.connectionString });
  try {
    await client.connect();
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [ctx.orgId]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end().catch(() => {});
  }
}

async function markImportRefused(
  ctx: TenantImportContext,
  importId: string,
  reason: string,
): Promise<void> {
  await withTenantPgClient(ctx, async (client) => {
    await client.query(
      `UPDATE public.order_imports
       SET status = 'refused',
           refusal_reason = $3,
           updated_at = now(),
           finished_at = COALESCE(finished_at, now())
       WHERE org_id = $1 AND import_id = $2`,
      [ctx.orgId, importId, reason],
    );
  });
}

async function refreshImportCounters(
  client: Client,
  orgId: string,
  importId: string,
): Promise<void> {
  await client.query(
    `UPDATE public.order_imports AS i
     SET processed_rows = counts.processed_rows,
         succeeded_rows = counts.succeeded_rows,
         failed_rows = counts.failed_rows,
         status = CASE
           WHEN i.status = 'refused' THEN i.status
           WHEN counts.processed_rows >= i.total_rows AND counts.failed_rows > 0 THEN 'completed_with_errors'
           WHEN counts.processed_rows >= i.total_rows THEN 'completed'
           ELSE 'processing'
         END,
         updated_at = now(),
         finished_at = CASE
           WHEN i.status = 'refused' THEN i.finished_at
           WHEN counts.processed_rows >= i.total_rows THEN COALESCE(i.finished_at, now())
           ELSE NULL
         END
     FROM (
       SELECT
         COUNT(*)::int AS processed_rows,
         COUNT(*) FILTER (WHERE outcome = 'succeeded')::int AS succeeded_rows,
         COUNT(*) FILTER (WHERE outcome = 'failed')::int AS failed_rows
       FROM public.order_import_processed
       WHERE org_id = $1 AND import_id = $2
     ) AS counts
     WHERE i.org_id = $1 AND i.import_id = $2`,
    [orgId, importId],
  );
}

async function recordRowFailure(
  client: Client,
  ctx: TenantImportContext,
  importId: string,
  row: OrderImportCsvRow,
  reason: string,
): Promise<void> {
  await client.query(
    `INSERT INTO public.order_import_processed (org_id, import_id, row_number, outcome)
     VALUES ($1, $2, $3, 'failed')
     ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
    [ctx.orgId, importId, row.rowNumber],
  );
  await client.query(
    `INSERT INTO public.order_import_failures (org_id, import_id, row_number, reason, raw_row)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (org_id, import_id, row_number) DO UPDATE
     SET reason = EXCLUDED.reason, raw_row = EXCLUDED.raw_row`,
    [ctx.orgId, importId, row.rowNumber, reason.slice(0, 500), row.rawRow.slice(0, 1000)],
  );
  await refreshImportCounters(client, ctx.orgId, importId);
}

async function recordRowSuccess(
  client: Client,
  ctx: TenantImportContext,
  importId: string,
  rowNumber: number,
  orderId: string,
): Promise<void> {
  await client.query(
    `INSERT INTO public.order_import_processed (org_id, import_id, row_number, outcome, order_id)
     VALUES ($1, $2, $3, 'succeeded', $4)
     ON CONFLICT (org_id, import_id, row_number) DO UPDATE
     SET outcome = EXCLUDED.outcome, order_id = COALESCE(order_import_processed.order_id, EXCLUDED.order_id)`,
    [ctx.orgId, importId, rowNumber, orderId],
  );
  await refreshImportCounters(client, ctx.orgId, importId);
}

async function rowAlreadyProcessed(
  client: Client,
  orgId: string,
  importId: string,
  rowNumber: number,
): Promise<boolean> {
  const rows = await client.query<QueryResultRow>(
    `SELECT 1 FROM public.order_import_processed
     WHERE org_id = $1 AND import_id = $2 AND row_number = $3
     LIMIT 1`,
    [orgId, importId, rowNumber],
  );
  return (rows.rowCount ?? 0) > 0;
}

async function importBelongsToCompany(
  client: Client,
  orgId: string,
  importId: string,
): Promise<boolean> {
  const rows = await client.query<QueryResultRow>(
    `SELECT 1 FROM public.order_imports WHERE org_id = $1 AND import_id = $2 LIMIT 1`,
    [orgId, importId],
  );
  return (rows.rowCount ?? 0) > 0;
}

async function isImportRefused(
  client: Client,
  orgId: string,
  importId: string,
): Promise<boolean> {
  const rows = await client.query<{ status: string }>(
    `SELECT status FROM public.order_imports WHERE org_id = $1 AND import_id = $2 LIMIT 1`,
    [orgId, importId],
  );
  return rows.rows[0]?.status === "refused";
}

function makeImportOrderRef(importId: string, row: OrderImportCsvRow): string {
  if (row.orderRef?.trim()) return row.orderRef.trim();
  const suffix = importId.replace(/[^A-Za-z0-9]/g, "").slice(-8).toUpperCase() || "IMPORT";
  return `IMP-${suffix}-R${row.rowNumber}`;
}

async function processImportRow(
  client: Client,
  ctx: TenantImportContext,
  importId: string,
  row: OrderImportCsvRow,
): Promise<"ack" | "retry"> {
  if (await rowAlreadyProcessed(client, ctx.orgId, importId, row.rowNumber)) {
    return "ack";
  }

  if (await isImportRefused(client, ctx.orgId, importId)) {
    return "ack";
  }

  // Re-check authority before each consequential write.
  const membership = await lookupImportTenant(env.AUTH_DB, ctx.orgId, ctx.userId);
  if (!membership.ok) {
    await markImportRefused(ctx, importId, membership.reason);
    logTenantEvent("warn", "order_import_refused", {
      requestId: crypto.randomUUID(),
      orgId: ctx.orgId,
      userId: ctx.userId,
      importId,
      reason: membership.reason,
    });
    return "ack";
  }

  const orderRef = makeImportOrderRef(importId, row);
  const outcome = await createOrderForTenant(
    {
      orgId: ctx.orgId,
      userId: ctx.userId,
      role: membership.context.role,
      tier: membership.context.tier,
      dbBindingName: membership.context.dbBindingName,
      scopes: [],
      clientId: "queue-consumer",
      requestId: crypto.randomUUID(),
    },
    {
      customerEmail: row.customerEmail,
      orderRef,
      orderDate: row.orderDate,
      status: row.status,
      items: [{ sku: row.sku, quantity: row.quantity }],
    },
  );

  if (outcome.ok) {
    await recordRowSuccess(client, ctx, importId, row.rowNumber, outcome.order.orderId);
    return "ack";
  }

  const isBusinessFailure =
    outcome.error.includes("not found") ||
    outcome.error.includes("Duplicate") ||
    outcome.error.includes("Invalid") ||
    outcome.error.includes("Provide either");
  if (isBusinessFailure) {
    await recordRowFailure(client, ctx, importId, row, outcome.error);
    return "ack";
  }

  // Unknown non-transient-looking domain error: record as failure to avoid poison loops.
  await recordRowFailure(client, ctx, importId, row, outcome.error);
  return "ack";
}

export async function handleOrderImportsQueue(
  batch: MessageBatch<OrderImportQueueMessage>,
  workerEnv: Env,
): Promise<void> {
  for (const message of batch.messages) {
    const body = message.body;
    const envelope = body?.envelope;
    const importId = body?.importId;
    const rows = Array.isArray(body?.rows) ? body.rows : [];

    if (!envelope?.orgId || !envelope?.userId || !envelope?.requestId || !importId) {
      logTenantEvent("warn", "order_import_invalid_message", {
        requestId: envelope?.requestId ?? crypto.randomUUID(),
        orgId: envelope?.orgId,
        userId: envelope?.userId,
        importId,
      });
      message.ack();
      continue;
    }

    try {
      const membership = await withSpan(
        {
          name: "queue.order_imports.consume",
          component: "queue",
          orgId: envelope.orgId,
          userId: envelope.userId,
          requestId: envelope.requestId,
          attributes: { importId, rowCount: rows.length },
        },
        () => lookupImportTenant(workerEnv.AUTH_DB, envelope.orgId, envelope.userId),
      );
      if (!membership.ok) {
        // Try to mark refused in tenant DB if we can resolve tenant route from D1 tenant record.
        const tenantRow = await workerEnv.AUTH_DB
          .prepare(`SELECT tier, db_binding_name AS dbBindingName FROM tenants WHERE org_id = ? LIMIT 1`)
          .bind(envelope.orgId)
          .first<{ tier: string | null; dbBindingName: string | null }>();
        if (tenantRow) {
          const tier = normalizeIsolationTier(tenantRow.tier);
          const dbBindingName = normalizeDbBindingName(tenantRow.dbBindingName, tier);
          await markImportRefused(
            { orgId: envelope.orgId, userId: envelope.userId, role: "member", tier, dbBindingName },
            importId,
            membership.reason,
          ).catch(() => {});
        }
        message.ack();
        continue;
      }

      const ctx = membership.context;
      await withTenantPgClient(ctx, async (client) => {
        const belongs = await importBelongsToCompany(client, ctx.orgId, importId);
        if (!belongs) {
          logTenantEvent("warn", "order_import_company_mismatch", {
            requestId: envelope.requestId,
            orgId: ctx.orgId,
            userId: ctx.userId,
            importId,
          });
          return;
        }

        if (await isImportRefused(client, ctx.orgId, importId)) {
          return;
        }

        await client.query(
          `UPDATE public.order_imports
           SET status = CASE WHEN status = 'queued' THEN 'processing' ELSE status END,
               updated_at = now()
           WHERE org_id = $1 AND import_id = $2`,
          [ctx.orgId, importId],
        );
      });

      let shouldRetry = false;
      for (const row of rows) {
        try {
          const result = await withTenantPgClient(membership.context, async (client) => {
            const belongs = await importBelongsToCompany(client, membership.context.orgId, importId);
            if (!belongs) return "ack" as const;
            return processImportRow(client, membership.context, importId, row);
          });
          if (result === "retry") {
            shouldRetry = true;
            break;
          }
        } catch (error) {
          if (isTransientError(error)) {
            shouldRetry = true;
            break;
          }
          // Non-transient unexpected error: record row failure and continue.
          await withTenantPgClient(membership.context, async (client) => {
            if (!(await rowAlreadyProcessed(client, membership.context.orgId, importId, row.rowNumber))) {
              await recordRowFailure(
                client,
                membership.context,
                importId,
                row,
                "Unexpected error while importing this row. Check the row and retry the import.",
              );
            }
          }).catch(() => {});
        }
      }

      if (shouldRetry) {
        message.retry({ delaySeconds: 30 });
      } else {
        message.ack();
      }
    } catch (error) {
      if (isTransientError(error)) {
        message.retry({ delaySeconds: 30 });
      } else {
        logTenantEvent("error", "order_import_message_failed", {
          requestId: envelope.requestId,
          orgId: envelope.orgId,
          userId: envelope.userId,
          importId,
          error: error instanceof Error ? error.message : "unknown",
        });
        // Ack to avoid poison message loops; row-level failures are recorded where possible.
        message.ack();
      }
    }
  }
}

export interface ParsedImportCsv {
  rows: OrderImportCsvRow[];
  errors: string[];
}

function splitCsvLine(line: string): string[] {
  const result: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (char === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (char === "," && !inQuotes) {
      result.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }
  result.push(current.trim());
  return result;
}

export function parseImportCsv(csvText: string): ParsedImportCsv {
  const normalized = csvText.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n").filter((line) => line.trim().length > 0);
  if (lines.length === 0) {
    return { rows: [], errors: ["CSV is empty. Provide a header row and at least one data row."] };
  }

  const header = splitCsvLine(lines[0]).map((h) => h.trim().toLowerCase());
  const expected = [...IMPORT_CSV_HEADERS];
  const missing = expected.filter((col) => !header.includes(col));
  if (missing.length > 0) {
    return {
      rows: [],
      errors: [
        `CSV header is missing required column(s): ${missing.join(", ")}. Expected header: ${expected.join(",")}.`,
      ],
    };
  }

  const indexOf = (name: (typeof IMPORT_CSV_HEADERS)[number]) => header.indexOf(name);
  const rows: OrderImportCsvRow[] = [];
  const errors: string[] = [];

  for (let i = 1; i < lines.length; i += 1) {
    const rowNumber = i; // 1-based data row number, stable for idempotency
    const rawRow = lines[i];
    const cols = splitCsvLine(rawRow);
    const get = (name: (typeof IMPORT_CSV_HEADERS)[number]) => (cols[indexOf(name)] ?? "").trim();

    const customerEmail = get("customer_email");
    const sku = get("sku");
    const quantityRaw = get("quantity");
    const orderDate = get("order_date");
    const statusRaw = get("status").toLowerCase();
    const orderRef = get("order_ref");

    const rowErrors: string[] = [];
    if (!customerEmail) rowErrors.push("customer_email is required");
    if (!sku) rowErrors.push("sku is required");
    const quantity = Number.parseInt(quantityRaw, 10);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 10000) {
      rowErrors.push("quantity must be an integer between 1 and 10000");
    }
    if (orderDate && !/^\d{4}-\d{2}-\d{2}$/.test(orderDate)) {
      rowErrors.push("order_date must use YYYY-MM-DD format");
    }
    const status: ImportRowStatus = statusRaw === "confirmed" ? "confirmed" : statusRaw === "" || statusRaw === "pending" ? "pending" : ("" as ImportRowStatus);
    if (statusRaw && statusRaw !== "pending" && statusRaw !== "confirmed") {
      rowErrors.push("status must be pending or confirmed");
    }
    if (orderRef && !/^[A-Za-z0-9][A-Za-z0-9_-]{2,39}$/.test(orderRef)) {
      rowErrors.push("order_ref must be 3-40 chars: letters, digits, '-' or '_'");
    }

    if (rowErrors.length > 0) {
      errors.push(`Row ${rowNumber}: ${rowErrors.join("; ")}.`);
      continue;
    }

    rows.push({
      rowNumber,
      rawRow: rawRow.slice(0, 1000),
      customerEmail,
      sku,
      quantity,
      ...(orderDate ? { orderDate } : {}),
      status,
      ...(orderRef ? { orderRef } : {}),
    });
  }

  return { rows, errors };
}

export function chunkImportRows<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

export async function createImportRecord(
  ctx: TenantImportContext,
  importId: string,
  totalRows: number,
): Promise<void> {
  await withTenantPgClient(ctx, async (client) => {
    await client.query(
      `INSERT INTO public.order_imports (
         org_id, import_id, created_by_user_id, status, total_rows, processed_rows, succeeded_rows, failed_rows
       ) VALUES ($1, $2, $3, 'queued', $4, 0, 0, 0)`,
      [ctx.orgId, importId, ctx.userId, totalRows],
    );
  });
}

export async function getImportStatusForTenant(
  ctx: TenantImportContext,
  importId: string,
  failureLimit = 25,
): Promise<ImportStatus | null> {
  return withTenantPgClient(ctx, async (client) => {
    const importRows = await client.query<{
      org_id: string;
      import_id: string;
      status: string;
      total_rows: number;
      processed_rows: number;
      succeeded_rows: number;
      failed_rows: number;
      refusal_reason: string | null;
      created_at: string;
      updated_at: string;
      finished_at: string | null;
    }>(
      `SELECT org_id, import_id, status, total_rows, processed_rows, succeeded_rows, failed_rows,
              refusal_reason, created_at::text, updated_at::text, finished_at::text
       FROM public.order_imports
       WHERE org_id = $1 AND import_id = $2
       LIMIT 1`,
      [ctx.orgId, importId],
    );
    const row = importRows.rows[0];
    if (!row) return null;

    const failureRows = await client.query<{ row_number: number; reason: string; raw_row: string | null }>(
      `SELECT row_number, reason, raw_row
       FROM public.order_import_failures
       WHERE org_id = $1 AND import_id = $2
       ORDER BY row_number ASC
       LIMIT $3`,
      [ctx.orgId, importId, failureLimit + 1],
    );
    const failuresTruncated = failureRows.rows.length > failureLimit;
    const failures = failureRows.rows.slice(0, failureLimit).map((f) => ({
      rowNumber: f.row_number,
      reason: f.reason,
      rawRow: f.raw_row,
    }));

    return {
      orgId: row.org_id,
      importId: row.import_id,
      status: row.status,
      totalRows: row.total_rows,
      processedRows: row.processed_rows,
      succeededRows: row.succeeded_rows,
      failedRows: row.failed_rows,
      refusalReason: row.refusal_reason,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      finishedAt: row.finished_at,
      failures,
      failuresTruncated,
    };
  });
}
