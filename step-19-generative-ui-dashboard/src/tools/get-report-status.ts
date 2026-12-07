import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { getSalesReport } from "../reports/store.js";
import { auditToolCall } from "../security/audit.js";
import { guardToolAccess } from "../security/guard.js";
import { requireTenantContext } from "../tenant/context.js";
import { TASK_STATUS_URI } from "../widgets/resources.js";
import { salesReportWorkflowClient } from "../workflows/client.js";
import { toolError, toToolError } from "./errors.js";

const getReportStatusInputSchema = z.object({
  reportId: z
    .string()
    .trim()
    .min(1, "reportId is required.")
    .max(80, "reportId is too long.")
    .describe("Report ID returned by start_sales_report."),
});

const reportTotalsSchema = z.object({
  orderCount: z.number().int(),
  unitsSold: z.number().int(),
  totalRevenuePkr: z.string(),
});

const reportMonthSchema = z.object({
  month: z.string(),
  orderCount: z.number().int(),
  unitsSold: z.number().int(),
  revenuePkr: z.string(),
});

const reportProductSchema = z.object({
  sku: z.string(),
  productName: z.string(),
  categoryName: z.string(),
  unitsSold: z.number().int(),
  revenuePkr: z.string(),
});

const reportCustomerSchema = z.object({
  customerId: z.string(),
  customerName: z.string(),
  email: z.string(),
  city: z.string(),
  orderCount: z.number().int(),
  unitsSold: z.number().int(),
  totalSpendPkr: z.string(),
});

const salesReportDataSchema = z.object({
  year: z.number().int(),
  generatedAt: z.string(),
  range: z.object({ from: z.string(), to: z.string() }),
  totals: reportTotalsSchema,
  monthly: z.array(reportMonthSchema),
  topProducts: z.array(reportProductSchema),
  topCustomers: z.array(reportCustomerSchema),
  productCount: z.number().int(),
  customerCount: z.number().int(),
  ordersRead: z.number().int(),
  pagesRead: z.number().int(),
  summary: z.string(),
});

const getReportStatusOutputSchema = z.object({
  orgId: z.string(),
  reportId: z.string(),
  year: z.number().int(),
  status: z.string(),
  currentStep: z.string(),
  workflowStatus: z.string(),
  workflowError: z.string().nullable(),
  progressOrdersRead: z.number().int(),
  progressPagesRead: z.number().int(),
  approvedByUserId: z.string().nullable(),
  approvedAt: z.string().nullable(),
  refusalReason: z.string().nullable(),
  errorMessage: z.string().nullable(),
  summary: z.string().nullable(),
  report: salesReportDataSchema.nullable(),
  finished: z.boolean(),
  requiresApproval: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
  finishedAt: z.string().nullable(),
  publishedAt: z.string().nullable(),
  cacheScope: z.literal("private"),
});

const FINISHED_STATUSES = new Set(["completed", "refused", "failed", "cancelled"]);

/** Registers the read-only `get_report_status` tool. */
export function registerGetReportStatusTool(server: McpServer): void {
  registerAppTool(
    server,
    "get_report_status",
    {
      title: "Get Report Status",
      description:
        "Get the status and results of a sales report started by start_sales_report or generate_sales_report in an interactive TaskStatus report widget. Shows the current Workflow step, progress, any error, and, when the report is complete, its summary, KPIs, and breakdown tables. A report in waiting_for_approval needs a company admin to call approve_report.",
      inputSchema: getReportStatusInputSchema,
      outputSchema: getReportStatusOutputSchema,
      annotations: {
        title: "Get Report Status",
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
    async ({ reportId }) => {
      const ctx = requireTenantContext();
      try {
        const denied = await guardToolAccess(ctx, {
          tool: "get_report_status",
          scope: "mcp:read",
        });
        if (denied) {
          return denied;
        }
        const report = await getSalesReport(ctx, reportId);
        if (!report) {
          auditToolCall({ ctx, tool: "get_report_status", outcome: "denied", reason: "not_found" });
          return toolError(
            `Report "${reportId}" was not found for your company. Check the report ID and make sure it was started in the company you are currently signed in to.`,
          );
        }
        auditToolCall({ ctx, tool: "get_report_status", outcome: "allowed" });

        // The Workflow binding reports queue/running/waiting/complete/errored.
        // The Neon row is the source of truth for the business status and step,
        // because InstanceStatus does not expose the current step name.
        const workflow = await salesReportWorkflowClient.getStatus(reportId);
        const workflowStatus = workflow?.status ?? "unavailable";
        const workflowError = workflow?.error ?? null;
        const finished = FINISHED_STATUSES.has(report.status);
        const requiresApproval =
          report.status === "waiting_for_approval" && workflowStatus !== "errored";

        const lines = [
          `Report ${report.reportId} for ${report.year} in company ${report.orgId}: ${report.status}.`,
        ];
        if (report.status === "waiting_for_approval") {
          lines.push(
            "The report is generated and waiting for a company admin. Call approve_report to publish it.",
          );
        } else if (report.status === "publishing") {
          lines.push("An admin approved the report and the publish step is running.");
        } else if (!finished) {
          lines.push(
            `Current step: ${report.currentStep}. Read ${report.progressOrdersRead} order(s) in ${report.progressPagesRead} page(s) so far.`,
          );
        }
        if (report.summary) {
          lines.push(report.summary);
        }
        if (report.refusalReason) {
          lines.push(`Refusal reason: ${report.refusalReason}`);
        }
        if (report.errorMessage) {
          lines.push(`Error: ${report.errorMessage}`);
        }
        if (workflowError) {
          lines.push(`Workflow error: ${workflowError}`);
        }
        if (report.publishedAt) {
          lines.push(`Published at ${report.publishedAt}.`);
        }

        return {
          content: [{ type: "text", text: lines.join("\n") }],
          structuredContent: {
            orgId: report.orgId,
            reportId: report.reportId,
            year: report.year,
            status: report.status,
            currentStep: report.currentStep,
            workflowStatus,
            workflowError,
            progressOrdersRead: report.progressOrdersRead,
            progressPagesRead: report.progressPagesRead,
            approvedByUserId: report.approvedByUserId,
            approvedAt: report.approvedAt,
            refusalReason: report.refusalReason,
            errorMessage: report.errorMessage,
            summary: report.summary,
            report: report.report,
            finished,
            requiresApproval,
            createdAt: report.createdAt,
            updatedAt: report.updatedAt,
            finishedAt: report.finishedAt,
            publishedAt: report.publishedAt,
            cacheScope: "private" as const,
          },
        };
      } catch (error) {
        return toToolError(
          error,
          "Unable to get the report status right now. Retry get_report_status.",
        );
      }
    },
  );
}
