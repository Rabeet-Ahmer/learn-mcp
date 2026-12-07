import { env } from "cloudflare:workers";
import {
  type McpServer,
  ProtocolError,
  ProtocolErrorCode,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  getSalesReport,
  listSalesReports,
  markReportCancelled,
} from "../reports/store.js";
import { lookupReportActor } from "../reports/tenant.js";
import {
  type ReportStatusRecord,
  TASK_POLL_INTERVAL_MS,
  TASK_TTL_MS,
} from "../reports/types.js";
import { requireTenantContext } from "../tenant/context.js";
import { logTenantEvent } from "../tenant/logger.js";
import { salesReportWorkflowClient } from "../workflows/client.js";

export const TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks";

export type McpTaskStatus =
  | "working"
  | "input_required"
  | "completed"
  | "failed"
  | "cancelled";

export interface McpTaskView {
  [x: string]: unknown;
  taskId: string;
  status: McpTaskStatus;
  ttl: number | null;
  createdAt: string;
  lastUpdatedAt: string;
  pollInterval?: number;
  statusMessage?: string;
  progress?: {
    currentStep: string;
    ordersRead: number;
    pagesRead: number;
  };
  inputRequests?: ReportStatusRecord["inputRequests"];
  result?: {
    content: Array<{ type: "text"; text: string }>;
    structuredContent: NonNullable<ReportStatusRecord["report"]>;
  };
}

const getTaskParamsSchema = z.object({
  taskId: z.string().trim().min(1, "taskId is required.").max(80),
});

const cancelTaskParamsSchema = z.object({
  taskId: z.string().trim().min(1, "taskId is required.").max(80),
});

const getTaskResultParamsSchema = z.object({
  taskId: z.string().trim().min(1, "taskId is required.").max(80),
});

const listTasksParamsSchema = z
  .object({
    cursor: z.string().optional(),
  })
  .optional();

const updateTaskParamsSchema = z.object({
  taskId: z.string().trim().min(1, "taskId is required.").max(80),
  inputResponses: z.record(z.string(), z.unknown()).optional(),
});

const confirmResponseSchema = z.object({
  action: z.enum(["accept", "decline", "cancel"]),
  content: z
    .object({
      confirm: z.boolean().optional(),
    })
    .optional(),
});

/** Maps the internal report row status to the MCP Tasks specification status. */
export function mapReportStatusToTaskStatus(
  status: ReportStatusRecord["status"],
): McpTaskStatus {
  switch (status) {
    case "input_required":
      return "input_required";
    case "completed":
      return "completed";
    case "cancelled":
      return "cancelled";
    case "refused":
    case "failed":
      return "failed";
    case "queued":
    case "running":
    case "waiting_for_approval":
    case "publishing":
      return "working";
  }
}

function buildStatusMessage(
  report: ReportStatusRecord,
  workflowStatus?: string | null,
): string {
  switch (report.status) {
    case "queued":
      return `Queued ${report.year} sales report (${workflowStatus ?? "queued"}).`;
    case "running":
      return `Step ${report.currentStep}: read ${report.progressOrdersRead} order(s) across ${report.progressPagesRead} page(s).`;
    case "input_required": {
      const prompt = report.inputRequests?.confirm_large_report?.params?.message;
      return (
        prompt ??
        `Confirmation required for ${report.spanDays ?? "multi-year"} day report (${report.estimatedOrders ?? 0} orders).`
      );
    }
    case "waiting_for_approval":
      return "Report generated and waiting for company admin approval.";
    case "publishing":
      return "Publishing report.";
    case "completed":
      return report.summary ?? "Sales report completed.";
    case "cancelled":
      return report.cancellationReason ?? "Sales report task was cancelled.";
    case "refused":
      return report.refusalReason ?? "Sales report was refused.";
    case "failed":
      return report.errorMessage ?? "Sales report failed.";
  }
}

export function toMcpTaskView(
  report: ReportStatusRecord,
  workflowStatus?: string | null,
  includeResult = false,
): McpTaskView {
  const status = mapReportStatusToTaskStatus(report.status);
  const view: McpTaskView = {
    taskId: report.reportId,
    status,
    ttl: TASK_TTL_MS,
    createdAt: report.createdAt,
    lastUpdatedAt: report.updatedAt,
    statusMessage: buildStatusMessage(report, workflowStatus),
    progress: {
      currentStep: report.currentStep,
      ordersRead: report.progressOrdersRead,
      pagesRead: report.progressPagesRead,
    },
  };

  if (status === "working" || status === "input_required") {
    view.pollInterval = TASK_POLL_INTERVAL_MS;
  }

  if (status === "input_required" && report.inputRequests) {
    view.inputRequests = report.inputRequests;
  }

  if (includeResult && status === "completed" && report.report) {
    view.result = {
      content: [
        {
          type: "text",
          text: report.summary ?? report.report.summary,
        },
      ],
      structuredContent: report.report,
    };
  }

  return view;
}

/**
 * Registers the MCP Tasks extension (`io.modelcontextprotocol/tasks`) on a
 * per-request `McpServer`.
 *
 * Uses the 3-argument `server.setRequestHandler(method, { params }, handler)`
 * form so `tasks/get` and `tasks/cancel` pass the SDK's 2026-07-28 era gate
 * (`_customSchemaRequestMethods`) as well as working on 2025-11-25 clients.
 */
export function registerTasksExtension(mcp: McpServer): void {
  const lowLevel = mcp.server;

  lowLevel.registerCapabilities({
    extensions: {
      [TASKS_EXTENSION_ID]: {
        list: {},
        cancel: {},
        requests: {
          tools: {
            call: {},
          },
        },
      },
    },
  });

  lowLevel.setRequestHandler(
    "tasks/get",
    { params: getTaskParamsSchema },
    async ({ taskId }) => {
      const ctx = requireTenantContext();
      const report = await getSalesReport(ctx, taskId);
      if (!report) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `Task "${taskId}" was not found for your company.`,
        );
      }

      const wf = await salesReportWorkflowClient.getStatus(taskId);
      return toMcpTaskView(report, wf?.status ?? null, true);
    },
  );

  lowLevel.setRequestHandler(
    "tasks/result",
    { params: getTaskResultParamsSchema },
    async ({ taskId }) => {
      const ctx = requireTenantContext();
      const report = await getSalesReport(ctx, taskId);
      if (!report) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `Task "${taskId}" was not found for your company.`,
        );
      }

      if (report.status !== "completed" || !report.report) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `Task "${taskId}" is ${mapReportStatusToTaskStatus(report.status)} and does not have a completed result yet.`,
        );
      }

      return {
        content: [
          {
            type: "text" as const,
            text: report.summary ?? report.report.summary,
          },
        ],
        structuredContent: report.report,
      };
    },
  );

  lowLevel.setRequestHandler(
    "tasks/list",
    { params: listTasksParamsSchema },
    async () => {
      const ctx = requireTenantContext();
      const reports = await listSalesReports(ctx, 20);
      return {
        tasks: reports.map((report) => toMcpTaskView(report, null, false)),
      };
    },
  );

  lowLevel.setRequestHandler(
    "tasks/cancel",
    { params: cancelTaskParamsSchema },
    async ({ taskId }) => {
      const ctx = requireTenantContext();
      const report = await getSalesReport(ctx, taskId);
      if (!report) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `Task "${taskId}" was not found for your company.`,
        );
      }

      if (report.status === "completed") {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `Task "${taskId}" is already completed and cannot be cancelled.`,
        );
      }

      if (report.status === "cancelled") {
        return toMcpTaskView(report, null, false);
      }

      try {
        await salesReportWorkflowClient.terminate(taskId);
      } catch {
        // The Workflow instance may already be stopped or not yet created in tests;
        // still mark the durable record cancelled.
      }

      const updated = await markReportCancelled(
        ctx,
        taskId,
        "Cancelled by client via tasks/cancel.",
        "tasks-cancel",
        ctx.userId,
      );

      logTenantEvent("info", "sales_report_task_cancelled", {
        requestId: ctx.requestId,
        orgId: ctx.orgId,
        userId: ctx.userId,
        reportId: taskId,
      });

      return toMcpTaskView(updated ?? report, "terminated", false);
    },
  );

  lowLevel.setRequestHandler(
    "tasks/update",
    { params: updateTaskParamsSchema },
    async ({ taskId, inputResponses }) => {
      const ctx = requireTenantContext();
      const report = await getSalesReport(ctx, taskId);
      if (!report) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `Task "${taskId}" was not found for your company.`,
        );
      }

      if (report.createdByUserId !== ctx.userId) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          "Only the user who started this task can answer its confirmation prompt.",
        );
      }

      // Authority at run time: if the starter was removed while the task waited
      // in `input_required`, cancel the task with a clear reason instead of
      // sending the confirmation event to the Workflow.
      const actor = await lookupReportActor(env.AUTH_DB, ctx.orgId, ctx.userId);
      if (!actor.ok) {
        try {
          await salesReportWorkflowClient.terminate(taskId);
        } catch {
          // Ignore if instance is not active.
        }
        const cancelled = await markReportCancelled(
          ctx,
          taskId,
          actor.reason,
          "tasks-update-actor-removed",
          ctx.userId,
        );
        logTenantEvent("warn", "sales_report_task_cancelled_removed_actor", {
          requestId: ctx.requestId,
          orgId: ctx.orgId,
          userId: ctx.userId,
          reportId: taskId,
        });
        return toMcpTaskView(cancelled ?? report, "terminated", false);
      }

      if (report.status !== "input_required") {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `Task "${taskId}" is ${mapReportStatusToTaskStatus(report.status)}, not input_required.`,
        );
      }

      const rawConfirm = inputResponses?.confirm_large_report;
      const parsed = confirmResponseSchema.safeParse(rawConfirm);
      if (!parsed.success) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          "Expected inputResponses.confirm_large_report with action ('accept' | 'decline' | 'cancel') and content.confirm.",
        );
      }

      const action = parsed.data.action;
      const confirm = parsed.data.content?.confirm === true;
      const accepted = action === "accept" && confirm;

      await salesReportWorkflowClient.sendConfirmation(taskId, {
        reportId: taskId,
        orgId: ctx.orgId,
        respondedByUserId: ctx.userId,
        action,
        confirm,
        respondedAt: new Date().toISOString(),
      });

      logTenantEvent("info", "sales_report_task_updated", {
        requestId: ctx.requestId,
        orgId: ctx.orgId,
        userId: ctx.userId,
        reportId: taskId,
        action,
        confirm,
      });

      if (!accepted) {
        const cancelled = await markReportCancelled(
          ctx,
          taskId,
          "Multi-year report cancelled because the user declined confirmation.",
          "confirmation-declined",
          ctx.userId,
        );
        return toMcpTaskView(cancelled ?? report, "terminated", false);
      }

      return {
        ...toMcpTaskView(report, "running", false),
        status: "working" as const,
        statusMessage: "Confirmation accepted; resuming report generation.",
        inputRequests: undefined,
      };
    },
  );
}
