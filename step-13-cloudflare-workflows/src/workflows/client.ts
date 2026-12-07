import { env } from "cloudflare:workers";
import type {
  SalesReportApprovalPayload,
  SalesReportWorkflowParams,
} from "../reports/types.js";

export interface ReportWorkflowStatus {
  id: string;
  status: string;
  error?: string;
}

/**
 * Thin, test-stubbable wrapper around the `SALES_REPORT_WORKFLOW` binding.
 * Tools never touch the Workflow binding directly, which lets Vitest replace
 * these three methods without starting real instances.
 */
export const salesReportWorkflowClient = {
  /** Creates an instance whose ID is the report ID, so status calls can look it up directly. */
  async start(params: SalesReportWorkflowParams): Promise<string> {
    const instance = await env.SALES_REPORT_WORKFLOW.create({
      id: params.reportId,
      params,
    });
    return instance.id;
  },

  /** Returns null when the instance cannot be found, so the stored row still answers. */
  async getStatus(reportId: string): Promise<ReportWorkflowStatus | null> {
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

  /** Sends the approval event the final Workflow step is waiting for. */
  async sendApproval(
    reportId: string,
    payload: SalesReportApprovalPayload,
  ): Promise<void> {
    const instance = await env.SALES_REPORT_WORKFLOW.get(reportId);
    await instance.sendEvent({
      type: "sales-report-approval",
      payload,
    });
  },
};
