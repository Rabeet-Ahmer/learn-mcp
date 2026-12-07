import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createSalesReportRecord, markReportFailed } from "../reports/store.js";
import { defaultReportYear } from "../reports/types.js";
import { auditToolCall } from "../security/audit.js";
import { guardToolAccess } from "../security/guard.js";
import { currentTenantEnvelope, requireTenantContext } from "../tenant/context.js";
import { logTenantEvent } from "../tenant/logger.js";
import { salesReportWorkflowClient } from "../workflows/client.js";
import { toolError, toToolError } from "./errors.js";

const startSalesReportInputSchema = z.object({
  year: z
    .number()
    .int("year must be a whole calendar year.")
    .min(2000, "year must be 2000 or later.")
    .max(2100, "year must be 2100 or earlier.")
    .optional()
    .describe(
      "Four-digit calendar year to report on, for example 2026. Defaults to the current UTC year.",
    ),
});

const startSalesReportOutputSchema = z.object({
  orgId: z.string(),
  reportId: z.string(),
  year: z.number().int(),
  status: z.literal("queued"),
  workflowId: z.string(),
  message: z.string(),
});

/**
 * Starts the durable `generate_sales_report` Workflow and returns its run ID
 * immediately. The tool never waits for the report: the Workflow reads Neon in
 * pages, writes progress, and later waits for a company admin's approval.
 */
export function registerStartSalesReportTool(server: McpServer): void {
  server.registerTool(
    "start_sales_report",
    {
      title: "Start Sales Report",
      description:
        "Start a durable year-end sales report Workflow for the signed-in company. Returns a report ID immediately while the Workflow reads a year of Neon orders, computes totals by month, product and customer, and waits for a company admin to approve publishing. Use get_report_status to check progress, then approve_report as a company admin when the report is waiting for approval.",
      inputSchema: startSalesReportInputSchema,
      outputSchema: startSalesReportOutputSchema,
      annotations: {
        title: "Start Sales Report",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ year: requestedYear }) => {
      const ctx = requireTenantContext();
      try {
        const denied = await guardToolAccess(ctx, {
          tool: "start_sales_report",
          scope: "mcp:write",
        });
        if (denied) {
          return denied;
        }

        const year = requestedYear ?? defaultReportYear();
        if (year < 2000 || year > 2100) {
          return toolError("year must be between 2000 and 2100.");
        }

        const reportId = `rpt_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
        const envelope = currentTenantEnvelope();
        const tenantScope = {
          orgId: ctx.orgId,
          tier: ctx.tier,
          dbBindingName: ctx.dbBindingName,
        };

        // The row exists before the instance starts, so get_report_status has
        // something durable to read even if instance creation is slow.
        await createSalesReportRecord(tenantScope, {
          reportId,
          year,
          userId: ctx.userId,
        });

        let workflowId: string;
        try {
          workflowId = await salesReportWorkflowClient.start({
            envelope,
            reportId,
            year,
          });
        } catch (error) {
          const reason =
            "The report was recorded but its Workflow could not be started. Check the Cloudflare Workflows binding and retry start_sales_report.";
          await markReportFailed(tenantScope, reportId, reason, "start-workflow").catch(
            () => undefined,
          );
          logTenantEvent("error", "sales_report_start_failed", {
            requestId: ctx.requestId,
            orgId: ctx.orgId,
            userId: ctx.userId,
            reportId,
            error: error instanceof Error ? error.message : "unknown",
          });
          return toolError(reason);
        }

        logTenantEvent("info", "sales_report_started", {
          requestId: ctx.requestId,
          orgId: ctx.orgId,
          userId: ctx.userId,
          reportId,
          workflowId,
          year,
        });

        const message =
          `Started the ${year} sales report for company ${ctx.orgId} as report ${reportId}. ` +
          "It runs as a durable Workflow. Use get_report_status to check progress, then approve_report as a company admin when it is waiting for approval.";

        return {
          content: [{ type: "text", text: message }],
          structuredContent: {
            orgId: ctx.orgId,
            reportId,
            year,
            status: "queued" as const,
            workflowId,
            message,
          },
        };
      } catch (error) {
        return toToolError(
          error,
          "Unable to start the sales report right now. Retry start_sales_report.",
        );
      }
    },
  );
}
