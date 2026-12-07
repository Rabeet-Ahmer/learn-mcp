import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { checkWriteRateLimit } from "../durable-objects/client.js";
import { getSalesReport, recordReportEvent } from "../reports/store.js";
import { requireTenantContext } from "../tenant/context.js";
import { logTenantEvent } from "../tenant/logger.js";
import { salesReportWorkflowClient } from "../workflows/client.js";
import { toolError, toToolError } from "./errors.js";

const approveReportInputSchema = z.object({
  reportId: z
    .string()
    .trim()
    .min(1, "reportId is required.")
    .max(80, "reportId is too long.")
    .describe("Report ID returned by start_sales_report."),
});

const approveReportOutputSchema = z.object({
  orgId: z.string(),
  reportId: z.string(),
  outcome: z.enum(["approval_sent", "already_published", "already_publishing"]),
  reportStatus: z.string(),
  approvedByUserId: z.string().nullable(),
  approvedAt: z.string().nullable(),
  message: z.string(),
});

const TERMINAL_FAILURES = new Set(["refused", "failed", "cancelled"]);

/**
 * Company-admin-only approval. The tool sends the event that the Workflow's
 * publish step is waiting for; it does not publish anything itself. The
 * Workflow re-checks the approver's role and the starter's membership in D1
 * immediately before the report becomes visible.
 */
export function registerApproveReportTool(server: McpServer): void {
  server.registerTool(
    "approve_report",
    {
      title: "Approve Sales Report",
      description:
        "Approve a generated year-end sales report for publishing. Only a company admin can approve. Call this after get_report_status shows waiting_for_approval. The Workflow re-checks that the approver is still an admin and the report's starter is still a member before publishing.",
      inputSchema: approveReportInputSchema,
      outputSchema: approveReportOutputSchema,
      annotations: {
        title: "Approve Sales Report",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ reportId }) => {
      try {
        const ctx = requireTenantContext();

        if (ctx.role !== "admin") {
          return toolError(
            "Forbidden (403): Only company admins can call approve_report. Ask an admin of your company to approve the report.",
          );
        }

        const limited = await checkWriteRateLimit(ctx);
        if (limited) {
          return toolError(limited);
        }

        const report = await getSalesReport(ctx, reportId);
        if (!report) {
          return toolError(
            `Report "${reportId}" was not found for your company. Check the report ID and make sure it was started in the company you are currently signed in to.`,
          );
        }

        if (report.status === "completed") {
          const message = `Report ${report.reportId} was already published at ${report.publishedAt ?? report.updatedAt}. No new approval was sent.`;
          return {
            content: [{ type: "text", text: message }],
            structuredContent: {
              orgId: report.orgId,
              reportId: report.reportId,
              outcome: "already_published" as const,
              reportStatus: report.status,
              approvedByUserId: report.approvedByUserId,
              approvedAt: report.approvedAt,
              message,
            },
          };
        }

        if (report.status === "publishing") {
          const message = `Report ${report.reportId} was already approved and is publishing. Check get_report_status for the result.`;
          return {
            content: [{ type: "text", text: message }],
            structuredContent: {
              orgId: report.orgId,
              reportId: report.reportId,
              outcome: "already_publishing" as const,
              reportStatus: report.status,
              approvedByUserId: report.approvedByUserId,
              approvedAt: report.approvedAt,
              message,
            },
          };
        }

        if (TERMINAL_FAILURES.has(report.status)) {
          const reason =
            report.refusalReason ??
            report.errorMessage ??
            "The report did not reach the approval step.";
          return toolError(
            `Report ${report.reportId} is ${report.status} and cannot be approved. ${reason}`,
          );
        }

        if (report.status !== "waiting_for_approval") {
          return toolError(
            `Report ${report.reportId} is still ${report.status}. Wait until get_report_status shows waiting_for_approval, then call approve_report.`,
          );
        }

        const approvedAt = new Date().toISOString();
        try {
          await salesReportWorkflowClient.sendApproval(reportId, {
            reportId,
            orgId: ctx.orgId,
            approvedByUserId: ctx.userId,
            approvedAt,
          });
        } catch (error) {
          // The instance may have completed between the read and the send. If
          // it did, treat the approval as an idempotent no-op; otherwise report
          // a recoverable error and let the user retry.
          const latest = await getSalesReport(ctx, reportId).catch(() => null);
          if (latest?.status === "completed") {
            const message = `Report ${report.reportId} was already published at ${latest.publishedAt ?? latest.updatedAt}. No new approval was sent.`;
            return {
              content: [{ type: "text", text: message }],
              structuredContent: {
                orgId: latest.orgId,
                reportId: latest.reportId,
                outcome: "already_published" as const,
                reportStatus: latest.status,
                approvedByUserId: latest.approvedByUserId,
                approvedAt: latest.approvedAt,
                message,
              },
            };
          }

          logTenantEvent("warn", "sales_report_approval_send_failed", {
            requestId: ctx.requestId,
            orgId: ctx.orgId,
            userId: ctx.userId,
            reportId,
            error: error instanceof Error ? error.message : "unknown",
          });
          return toolError(
            `The approval for report ${reportId} could not be sent to its Workflow. The instance may have finished or expired. Check get_report_status, then try approve_report again.`,
          );
        }

        await recordReportEvent(ctx, reportId, {
          eventId: `approved:${ctx.userId}`,
          eventType: "approved",
          actorUserId: ctx.userId,
          detail: "Company admin approved the report for publishing.",
        });

        logTenantEvent("info", "sales_report_approved", {
          requestId: ctx.requestId,
          orgId: ctx.orgId,
          userId: ctx.userId,
          reportId,
        });

        const message =
          `Approval sent for report ${reportId}. The Workflow is re-checking that you are still an admin and that the report's starter is still a member, then it will publish the report. Use get_report_status to see the result.`;

        return {
          content: [{ type: "text", text: message }],
          structuredContent: {
            orgId: ctx.orgId,
            reportId,
            outcome: "approval_sent" as const,
            reportStatus: report.status,
            approvedByUserId: ctx.userId,
            approvedAt,
            message,
          },
        };
      } catch (error) {
        return toToolError(
          error,
          "Unable to approve the report right now. Retry approve_report.",
        );
      }
    },
  );
}
