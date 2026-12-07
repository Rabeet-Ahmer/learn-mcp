import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { checkCompanyPlanAndUsage } from "../billing/guard.js";
import {
  getPlanDefinition,
  getToolUnitCost,
  requiresCostConfirmation,
} from "../billing/plans.js";
import { getCompanyBillingState } from "../billing/store.js";
import { createSalesReportRecord, markReportFailed } from "../reports/store.js";
import {
  resolveReportRange,
  TASK_POLL_INTERVAL_MS,
  TASK_TTL_MS,
} from "../reports/types.js";
import { auditToolCall } from "../security/audit.js";
import {
  confirmationInputFields,
  confirmationOutputSchema,
  requireDestructiveConfirmation,
} from "../security/confirmation.js";
import { guardToolAccess } from "../security/guard.js";
import { TASKS_EXTENSION_ID } from "../tasks/extension.js";
import { currentTenantEnvelope, requireTenantContext } from "../tenant/context.js";
import { logTenantEvent } from "../tenant/logger.js";
import { registerTaskStatusResource, TASK_STATUS_URI } from "../widgets/resources.js";
import { salesReportWorkflowClient } from "../workflows/client.js";
import { toolError, toToolError } from "./errors.js";

const generateSalesReportInputSchema = z.object({
  year: z
    .number()
    .int("year must be a whole calendar year.")
    .min(2000, "year must be 2000 or later.")
    .max(2100, "year must be 2100 or earlier.")
    .optional()
    .describe(
      "Four-digit calendar year to report on, for example 2026. Ignored when fromDate/toDate are provided.",
    ),
  fromDate: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "fromDate must be YYYY-MM-DD.")
    .optional()
    .describe("Optional inclusive start date (YYYY-MM-DD) for custom or multi-year reports."),
  toDate: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "toDate must be YYYY-MM-DD.")
    .optional()
    .describe("Optional inclusive end date (YYYY-MM-DD) for custom or multi-year reports."),
  ...confirmationInputFields,
});

const generateSalesReportOutputSchema = z.union([
  z.object({
    orgId: z.string(),
    taskId: z.string(),
    reportId: z.string(),
    year: z.number().int(),
    fromDate: z.string(),
    toDate: z.string(),
    spanDays: z.number().int(),
    requiresConfirmation: z.boolean(),
    status: z.enum(["working", "input_required"]),
    workflowId: z.string(),
    message: z.string(),
  }),
  confirmationOutputSchema,
]);

function clientSupportsTasks(server: McpServer, ctx: ServerContext): boolean {
  const metaCaps = ctx.mcpReq._meta?.["io.modelcontextprotocol/clientCapabilities"] as
    | { extensions?: Record<string, unknown>; tasks?: unknown }
    | undefined;
  if (
    metaCaps?.tasks ||
    (metaCaps?.extensions && TASKS_EXTENSION_ID in metaCaps.extensions)
  ) {
    return true;
  }
  const legacyCaps = server.server.getClientCapabilities();
  return Boolean(
    legacyCaps?.tasks ||
      (legacyCaps?.extensions && TASKS_EXTENSION_ID in legacyCaps.extensions),
  );
}

/**
 * Exposes `generate_sales_report` as a standard MCP Task (`io.modelcontextprotocol/tasks`)
 * backed by the durable `GenerateSalesReportWorkflow` and rendered with the
 * `TaskStatus` MCP Apps widget. When a client session does not advertise Tasks
 * support, it returns a standard `CallToolResult` so the client can poll with
 * `get_report_status` instead of failing on an unexpected `task` result.
 */
export function registerGenerateSalesReportTool(server: McpServer): void {
  registerTaskStatusResource(server);
  registerAppTool(
    server,
    "generate_sales_report",
    {
      title: "Generate Sales Report",
      description:
        "Start a durable sales report as a standard MCP task and show its TaskStatus widget. Returns a task handle immediately while a Cloudflare Workflow reads Neon orders in pages. Reports spanning more than one year pause in input_required for user confirmation via tasks/update. Clients with Tasks support poll tasks/get and cancel with tasks/cancel; clients without Tasks support can use get_report_status.",
      inputSchema: generateSalesReportInputSchema,
      outputSchema: generateSalesReportOutputSchema,
      annotations: {
        title: "Generate Sales Report",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: TASK_STATUS_URI,
        },
      },
    },
    async ({ year, fromDate, toDate, requestState, confirmationToken, confirmationPhrase }, extra) => {
      const ctx = requireTenantContext();
      try {
        const denied = await guardToolAccess(ctx, {
          tool: "generate_sales_report",
          scope: "mcp:write",
          deferPlanUsage: true,
        });
        if (denied) {
          return denied;
        }

        let range;
        try {
          range = resolveReportRange({ year, fromDate, toDate });
        } catch (error) {
          return toolError(error instanceof Error ? error.message : "Invalid report date range.");
        }

        const unitCost = getToolUnitCost("generate_sales_report", {
          spanDays: range.spanDays,
        });
        const billing = await getCompanyBillingState(env.AUTH_DB, ctx.orgId);
        const plan = getPlanDefinition(billing.planId);

        if (requiresCostConfirmation(unitCost, plan.monthlyUnitLimit)) {
          const sharePct = Math.round((unitCost / plan.monthlyUnitLimit) * 100);
          const confirmation = await requireDestructiveConfirmation({
            server,
            extra,
            ctx,
            toolName: "generate_sales_report",
            args: {
              year: year ?? null,
              fromDate: fromDate ?? null,
              toDate: toDate ?? null,
            },
            expectedPhrase: "CONFIRM",
            actionSummary: `This ${range.spanDays}-day report will use ${unitCost} of your ${plan.monthlyUnitLimit.toLocaleString()} monthly units (~${sharePct}% of your ${plan.name} plan).`,
            requestState,
            confirmationToken,
            confirmationPhrase,
          });
          if (!confirmation.confirmed) {
            auditToolCall({
              ctx,
              tool: "generate_sales_report",
              outcome: confirmation.status,
              reason: "cost_confirmation_required",
            });
            return confirmation.result;
          }
        }

        const planDenied = await checkCompanyPlanAndUsage(ctx, {
          tool: "generate_sales_report",
          unitCost,
        });
        if (planDenied) {
          return planDenied;
        }

        const reportId = `rpt_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
        const envelope = currentTenantEnvelope();
        const tenantScope = {
          orgId: ctx.orgId,
          tier: ctx.tier,
          dbBindingName: ctx.dbBindingName,
        };

        await createSalesReportRecord(tenantScope, {
          reportId,
          year: range.year,
          userId: ctx.userId,
          fromDate: range.fromDate,
          toDate: range.toDate,
          spanDays: range.spanDays,
        });

        let workflowId: string;
        try {
          workflowId = await salesReportWorkflowClient.start({
            envelope,
            reportId,
            year: range.year,
            fromDate: range.fromDate,
            toDate: range.toDate,
            spanDays: range.spanDays,
            requireApproval: false,
          });
        } catch (error) {
          const reason =
            "The report task was recorded but its Workflow could not be started. Check the Cloudflare Workflows binding and retry generate_sales_report.";
          await markReportFailed(tenantScope, reportId, reason, "start-workflow").catch(
            () => undefined,
          );
          logTenantEvent("error", "sales_report_task_start_failed", {
            requestId: ctx.requestId,
            orgId: ctx.orgId,
            userId: ctx.userId,
            reportId,
            error: error instanceof Error ? error.message : "unknown",
          });
          return toolError(reason);
        }

        logTenantEvent("info", "sales_report_task_started", {
          requestId: ctx.requestId,
          orgId: ctx.orgId,
          userId: ctx.userId,
          reportId,
          workflowId,
          year: range.year,
          fromDate: range.fromDate,
          toDate: range.toDate,
          spanDays: range.spanDays,
        });

        const nowIso = new Date().toISOString();
        const tasksSupported = clientSupportsTasks(server, extra);
        const statusMessage = tasksSupported
          ? range.requiresConfirmation
            ? `Started ${range.spanDays}-day sales report task ${reportId} (${range.fromDate} to ${range.toDate}). Because it spans more than one year, it will pause in input_required for confirmation.`
            : `Started sales report task ${reportId} (${range.fromDate} to ${range.toDate}).`
          : `Started sales report ${reportId} (${range.fromDate} to ${range.toDate}) in the background. Use get_report_status with reportId "${reportId}" to check progress and retrieve the finished report.`;

        const structuredContent = {
          orgId: ctx.orgId,
          taskId: reportId,
          reportId,
          year: range.year,
          fromDate: range.fromDate,
          toDate: range.toDate,
          spanDays: range.spanDays,
          requiresConfirmation: range.requiresConfirmation,
          status: "working" as const,
          workflowId,
          message: statusMessage,
        };

        if (!tasksSupported) {
          return {
            content: [{ type: "text", text: statusMessage }],
            structuredContent,
          };
        }

        return {
          resultType: "task",
          task: {
            taskId: reportId,
            status: "working" as const,
            ttl: TASK_TTL_MS,
            createdAt: nowIso,
            lastUpdatedAt: nowIso,
            pollInterval: TASK_POLL_INTERVAL_MS,
            statusMessage,
          },
          content: [{ type: "text", text: statusMessage }],
          structuredContent,
        };
      } catch (error) {
        return toToolError(
          error,
          "Unable to start the sales report task right now. Retry generate_sales_report.",
        );
      }
    },
  );
}
