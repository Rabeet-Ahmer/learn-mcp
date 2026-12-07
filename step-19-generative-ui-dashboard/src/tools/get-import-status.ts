import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { requireVerifiedAuthContext } from "../auth/context.js";
import { auditToolCall } from "../security/audit.js";
import { guardToolAccess } from "../security/guard.js";
import { UNTRUSTED_DATA_NOTICE, wrapUntrustedData } from "../security/untrusted.js";
import { TASK_STATUS_URI } from "../widgets/resources.js";
import { toolError, toToolError } from "./errors.js";

const getImportStatusInputSchema = z.object({
  importId: z
    .string()
    .trim()
    .min(1, "importId is required.")
    .max(80, "importId is too long.")
    .describe("Import ID returned by bulk_import_orders."),
});

const failureSchema = z.object({
  rowNumber: z.number().int(),
  reason: z.string(),
  rawRow: z.string().nullable(),
});

const getImportStatusOutputSchema = z.object({
  orgId: z.string(),
  importId: z.string(),
  status: z.string(),
  totalRows: z.number().int(),
  processedRows: z.number().int(),
  succeededRows: z.number().int(),
  failedRows: z.number().int(),
  finished: z.boolean(),
  refusalReason: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  finishedAt: z.string().nullable(),
  failures: z.array(failureSchema),
  failuresTruncated: z.boolean(),
});

/** Registers the read-only `get_import_status` tool. */
export function registerGetImportStatusTool(server: McpServer): void {
  registerAppTool(
    server,
    "get_import_status",
    {
      title: "Get Import Status",
      description:
        "Get the status of a bulk order import started by the signed-in user in an interactive TaskStatus widget. Returns rows processed, succeeded, failed with reasons, and whether the import is finished.",
      inputSchema: getImportStatusInputSchema,
      outputSchema: getImportStatusOutputSchema,
      annotations: {
        title: "Get Import Status",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: TASK_STATUS_URI,
        },
      },
    },
    async ({ importId }) => {
      const ctx = requireVerifiedAuthContext();
      try {
        const denied = await guardToolAccess(ctx, {
          tool: "get_import_status",
          scope: "mcp:read",
        });
        if (denied) {
          return denied;
        }
        const owned = await getImportStatusForTenantByUser(ctx, importId);
        if (!owned) {
          auditToolCall({ ctx, tool: "get_import_status", outcome: "denied", reason: "not_found" });
          return toolError(
            `Import "${importId}" was not found for your account in this company. Check the import ID and make sure you started it.`,
          );
        }

        const finished = ["completed", "completed_with_errors", "refused", "failed"].includes(owned.status);
        const summaryLines = [
          UNTRUSTED_DATA_NOTICE,
          `Import ${owned.importId} (${owned.status}) for company ${owned.orgId}.`,
          `Rows: ${owned.processedRows}/${owned.totalRows} processed, ${owned.succeededRows} succeeded, ${owned.failedRows} failed.`,
          finished ? `Finished at ${owned.finishedAt ?? owned.updatedAt}.` : "Import is still running.",
        ];
        if (owned.refusalReason) {
          summaryLines.push(`Refusal reason: ${owned.refusalReason}`);
        }
        if (owned.failures.length > 0) {
          summaryLines.push("Failed rows:");
          for (const failure of owned.failures.slice(0, 10)) {
            summaryLines.push(`- Row ${failure.rowNumber}: ${wrapUntrustedData("reason", failure.reason, 200)}`);
          }
          auditToolCall({ ctx, tool: "get_import_status", outcome: "allowed" });
          if (owned.failures.length > 10 || owned.failuresTruncated) {
            summaryLines.push("More failures were omitted to keep the response small.");
          }
        }

        return {
          content: [{ type: "text", text: summaryLines.join("\n") }],
          structuredContent: {
            orgId: owned.orgId,
            importId: owned.importId,
            status: owned.status,
            totalRows: owned.totalRows,
            processedRows: owned.processedRows,
            succeededRows: owned.succeededRows,
            failedRows: owned.failedRows,
            finished,
            refusalReason: owned.refusalReason,
            createdAt: owned.createdAt,
            updatedAt: owned.updatedAt,
            finishedAt: owned.finishedAt,
            failures: owned.failures,
            failuresTruncated: owned.failuresTruncated,
          },
        };
      } catch (error) {
        return toToolError(error, "Unable to get import status right now. Retry get_import_status.");
      }
    },
  );
}

async function getImportStatusForTenantByUser(
  ctx: { orgId: string; userId: string; role: "admin" | "member"; tier: "shared" | "enterprise"; dbBindingName: "HYPERDRIVE" | "HYPERDRIVE_ENTERPRISE" },
  importId: string,
) {
  const { Client } = await import("pg");
  const { resolveTenantDatabaseRoute } = await import("../db/router.js");
  const route = resolveTenantDatabaseRoute(ctx);
  const client = new Client({ connectionString: route.connectionString });
  try {
    await client.connect();
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [ctx.orgId]);
    const importRows = await client.query(
      `SELECT org_id, import_id, status, total_rows, processed_rows, succeeded_rows, failed_rows,
              refusal_reason, created_at::text, updated_at::text, finished_at::text
       FROM public.order_imports
       WHERE org_id = $1 AND import_id = $2 AND created_by_user_id = $3
       LIMIT 1`,
      [ctx.orgId, importId, ctx.userId],
    );
    const row = importRows.rows[0] as Record<string, unknown> | undefined;
    if (!row) {
      await client.query("COMMIT");
      return null;
    }
    const failureRows = await client.query(
      `SELECT row_number, reason, raw_row
       FROM public.order_import_failures
       WHERE org_id = $1 AND import_id = $2
       ORDER BY row_number ASC
       LIMIT 26`,
      [ctx.orgId, importId],
    );
    await client.query("COMMIT");
    const failuresTruncated = failureRows.rows.length > 25;
    return {
      orgId: String(row.org_id),
      importId: String(row.import_id),
      status: String(row.status),
      totalRows: Number(row.total_rows),
      processedRows: Number(row.processed_rows),
      succeededRows: Number(row.succeeded_rows),
      failedRows: Number(row.failed_rows),
      refusalReason: (row.refusal_reason as string | null) ?? null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      finishedAt: (row.finished_at as string | null) ?? null,
      failures: failureRows.rows.slice(0, 25).map((f: Record<string, unknown>) => ({
        rowNumber: Number(f.row_number),
        reason: String(f.reason),
        rawRow: (f.raw_row as string | null) ?? null,
      })),
      failuresTruncated,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end().catch(() => {});
  }
}
