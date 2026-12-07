import { env } from "cloudflare:workers";
import { withSpan } from "../observability/tracing.js";
import {
  SALES_REPORT_APPROVAL_EVENT,
  SALES_REPORT_CONFIRMATION_EVENT,
  type SalesReportApprovalPayload,
  type SalesReportConfirmationPayload,
  type SalesReportWorkflowParams,
} from "../reports/types.js";

export interface ReportWorkflowStatus {
  id: string;
  status: string;
  error?: string;
}

/**
 * Thin, test-stubbable wrapper around the `SALES_REPORT_WORKFLOW` binding.
 * Tools and the Tasks extension never touch the Workflow binding directly,
 * which lets Vitest replace these methods without starting real instances.
 */
export const salesReportWorkflowClient = {
  /** Creates an instance whose ID is the report ID, so status calls can look it up directly. */
  async start(params: SalesReportWorkflowParams): Promise<string> {
    return withSpan(
      {
        name: "workflow.sales_report.start",
        component: "workflow",
        orgId: params.envelope.orgId,
        userId: params.envelope.userId,
        requestId: params.envelope.requestId,
        attributes: { reportId: params.reportId },
      },
      async () => {
        const instance = await env.SALES_REPORT_WORKFLOW.create({
          id: params.reportId,
          params,
        });
        return instance.id;
      },
    );
  },

  /** Returns null when the instance cannot be found, so the stored row still answers. */
  async getStatus(reportId: string): Promise<ReportWorkflowStatus | null> {
    return withSpan(
      {
        name: "workflow.sales_report.get_status",
        component: "workflow",
        attributes: { reportId },
      },
      async () => {
        try {
          const instance = await env.SALES_REPORT_WORKFLOW.get(reportId);
          const status = await instance.status();
          return {
            id: instance.id,
            status: status.status,
            ...(status.error ? { error: status.error.message } : {}),
          };
        } catch {
          return null;
        }
      },
    );
  },

  /** Sends the approval event the final Workflow step is waiting for. */
  async sendApproval(
    reportId: string,
    payload: SalesReportApprovalPayload,
  ): Promise<void> {
    return withSpan(
      {
        name: "workflow.sales_report.send_approval",
        component: "workflow",
        orgId: payload.orgId,
        userId: payload.approvedByUserId,
        attributes: { reportId },
      },
      async () => {
        const instance = await env.SALES_REPORT_WORKFLOW.get(reportId);
        await instance.sendEvent({
          type: SALES_REPORT_APPROVAL_EVENT,
          payload,
        });
      },
    );
  },

  /** Sends the user's confirmation answer from `tasks/update` to a waiting Workflow. */
  async sendConfirmation(
    reportId: string,
    payload: SalesReportConfirmationPayload,
  ): Promise<void> {
    return withSpan(
      {
        name: "workflow.sales_report.send_confirmation",
        component: "workflow",
        orgId: payload.orgId,
        userId: payload.respondedByUserId,
        attributes: { reportId, confirm: payload.confirm, action: payload.action },
      },
      async () => {
        const instance = await env.SALES_REPORT_WORKFLOW.get(reportId);
        await instance.sendEvent({
          type: SALES_REPORT_CONFIRMATION_EVENT,
          payload,
        });
      },
    );
  },

  /** Terminates a running or waiting Workflow instance when a task is cancelled. */
  async terminate(reportId: string): Promise<void> {
    return withSpan(
      {
        name: "workflow.sales_report.terminate",
        component: "workflow",
        attributes: { reportId },
      },
      async () => {
        const instance = await env.SALES_REPORT_WORKFLOW.get(reportId);
        await instance.terminate();
      },
    );
  },
};
