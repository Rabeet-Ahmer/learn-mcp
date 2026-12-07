import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { requireVerifiedAuthContext } from "../auth/context.js";
import { checkCompanyPlanAndUsage } from "../billing/guard.js";
import { getToolUnitCost } from "../billing/plans.js";
import { checkWriteRateLimit } from "../durable-objects/client.js";
import {
  chunkImportRows,
  createImportRecord,
  IMPORT_BATCH_SIZE,
  MAX_CSV_BYTES,
  MAX_IMPORT_ROWS,
  parseImportCsv,
  type OrderImportQueueMessage,
} from "../queues/imports.js";
import { currentTenantEnvelope } from "../tenant/context.js";
import { withSpan } from "../observability/tracing.js";
import { auditToolCall } from "../security/audit.js";
import {
  confirmationInputFields,
  confirmationOutputSchema,
  requireDestructiveConfirmation,
} from "../security/confirmation.js";
import { checkToolScope } from "../security/scopes.js";
import { toolError, toToolError } from "./errors.js";

const bulkImportOrdersInputSchema = z.object({
  csvText: z
    .string()
    .min(1, "csvText is required.")
    .max(MAX_CSV_BYTES, `csvText must be ${MAX_CSV_BYTES} bytes or fewer.`)
    .describe(
      "CSV text with header: customer_email,sku,quantity,order_date,status,order_ref. Each data row becomes one imported order with one line item.",
    ),
  ...confirmationInputFields,
});

const bulkImportOrdersOutputSchema = z.union([
  z.object({
    orgId: z.string(),
    importId: z.string(),
    status: z.literal("queued"),
    totalRows: z.number().int(),
    batches: z.number().int(),
    message: z.string(),
  }),
  confirmationOutputSchema,
]);

/** Registers the background `bulk_import_orders` tool. */
export function registerBulkImportOrdersTool(server: McpServer): void {
  server.registerTool(
    "bulk_import_orders",
    {
      title: "Bulk Import Orders",
      description:
        "Import orders from CSV in the background. Validates the header and size limits, records an import, splits rows into queue batches, and returns an import ID immediately. Each row becomes one order with one line item. Required CSV columns: customer_email,sku,quantity,order_date,status,order_ref (order_date/status/order_ref may be blank). Use get_import_status to check progress and failed rows.",
      inputSchema: bulkImportOrdersInputSchema,
      outputSchema: bulkImportOrdersOutputSchema,
      annotations: {
        title: "Bulk Import Orders",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ csvText, requestState, confirmationToken, confirmationPhrase }, extra) => {
      const ctx = requireVerifiedAuthContext();
      try {
        const scopeError = checkToolScope(ctx, "mcp:write");
        if (scopeError) {
          auditToolCall({ ctx, tool: "bulk_import_orders", outcome: "denied", reason: "missing_scope" });
          return toolError(scopeError);
        }

        const limited = await checkWriteRateLimit(ctx);
        if (limited) {
          auditToolCall({ ctx, tool: "bulk_import_orders", outcome: "rate_limited" });
          return toolError(limited);
        }

        const csvBytes = new TextEncoder().encode(csvText).byteLength;
        if (csvBytes > MAX_CSV_BYTES) {
          return toolError(
            `CSV is too large (${csvBytes} bytes). The limit is ${MAX_CSV_BYTES} bytes. Split the file into smaller imports.`,
          );
        }

        const parsed = parseImportCsv(csvText);
        if (parsed.errors.length > 0 && parsed.rows.length === 0) {
          return toolError(
            [
              "Could not start the import because the CSV is invalid.",
              ...parsed.errors.slice(0, 10),
              parsed.errors.length > 10 ? `...and ${parsed.errors.length - 10} more error(s).` : "",
            ]
              .filter(Boolean)
              .join("\n"),
          );
        }

        if (parsed.rows.length === 0) {
          return toolError("CSV contains no valid data rows to import.");
        }

        if (parsed.rows.length > MAX_IMPORT_ROWS) {
          return toolError(
            `CSV has ${parsed.rows.length} valid data rows. The limit is ${MAX_IMPORT_ROWS} rows per import. Split the file into smaller imports.`,
          );
        }

        const confirmation = await requireDestructiveConfirmation({
          server,
          extra,
          ctx,
          toolName: "bulk_import_orders",
          args: { csvText },
          expectedPhrase: "IMPORT",
          actionSummary: `This will queue ${parsed.rows.length} order(s) for background insertion into company ${ctx.orgId}.`,
          requestState,
          confirmationToken,
          confirmationPhrase,
        });
        if (!confirmation.confirmed) {
          auditToolCall({ ctx, tool: "bulk_import_orders", outcome: confirmation.status });
          return confirmation.result;
        }

        const planDenied = await checkCompanyPlanAndUsage(ctx, {
          tool: "bulk_import_orders",
          unitCost: getToolUnitCost("bulk_import_orders", {
            importRows: parsed.rows.length,
          }),
        });
        if (planDenied) {
          return planDenied;
        }

        const importId = `imp_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
        await createImportRecord(
          {
            orgId: ctx.orgId,
            userId: ctx.userId,
            role: ctx.role,
            tier: ctx.tier,
            dbBindingName: ctx.dbBindingName,
          },
          importId,
          parsed.rows.length,
        );

        const envelope = currentTenantEnvelope();
        const batches = chunkImportRows(parsed.rows, IMPORT_BATCH_SIZE);
        const messages: MessageSendRequest<OrderImportQueueMessage>[] = batches.map((rows) => ({
          body: {
            envelope,
            importId,
            rows,
          },
        }));

        await withSpan(
          {
            name: "queue.order_imports.send_batch",
            component: "queue",
            orgId: ctx.orgId,
            userId: ctx.userId,
            requestId: ctx.requestId,
            tier: ctx.tier,
            attributes: { importId, batches: batches.length, totalRows: parsed.rows.length },
          },
          () => env.ORDER_IMPORTS_QUEUE.sendBatch(messages),
        );

        const warning =
          parsed.errors.length > 0
            ? ` ${parsed.errors.length} row(s) were rejected during validation and were not queued.`
            : "";
        const message =
          `Queued import ${importId} for company ${ctx.orgId}: ${parsed.rows.length} row(s) in ${batches.length} batch(es).` +
          warning +
          " Use get_import_status to check progress.";

        auditToolCall({ ctx, tool: "bulk_import_orders", outcome: "allowed" });

        return {
          content: [{ type: "text", text: message }],
          structuredContent: {
            orgId: ctx.orgId,
            importId,
            status: "queued" as const,
            totalRows: parsed.rows.length,
            batches: batches.length,
            message,
          },
        };
      } catch (error) {
        auditToolCall({ ctx, tool: "bulk_import_orders", outcome: "error" });
        return toToolError(error, "Unable to start bulk import right now. Retry bulk_import_orders.");
      }
    },
  );
}
