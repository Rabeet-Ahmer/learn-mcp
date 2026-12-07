import { McpServer } from "@modelcontextprotocol/server";
import { instrumentMcpServer } from "./observability/instrument.js";
import { registerSalesBriefPrompt } from "./prompts/sales-brief.js";
import { registerCompanyResources } from "./resources/company.js";
import { registerAddPolicyDocumentTool } from "./tools/add-policy-document.js";
import { registerAddToDraftTool } from "./tools/add-to-draft.js";
import { registerAnswerBusinessQuestionTool } from "./tools/answer-business-question.js";
import { registerApproveReportTool } from "./tools/approve-report.js";
import { registerBulkImportOrdersTool } from "./tools/bulk-import-orders.js";
import { registerClearDraftTool } from "./tools/clear-draft.js";
import { registerCompareDesignsTool } from "./tools/compare-designs.js";
import { registerConfigureCompanySsoTool } from "./tools/configure-company-sso.js";
import { registerCreateOrderTool } from "./tools/create-order.js";
import { registerDescribeSchemaTool } from "./tools/describe-schema.js";
import { registerFindProductsTool } from "./tools/find-products.js";
import { registerGetCompanySettingsTool } from "./tools/get-company-settings.js";
import { registerGetImportStatusTool } from "./tools/get-import-status.js";
import { registerGetMyPlanTool } from "./tools/get-my-plan.js";
import { registerGetReportStatusTool } from "./tools/get-report-status.js";
import { registerGetSalesKpisTool } from "./tools/get-sales-kpis.js";
import { registerGetSalesSummaryTool } from "./tools/get-sales-summary.js";
import { registerInviteMemberTool } from "./tools/invite-member.js";
import { registerListCompanyMembersTool } from "./tools/list-company-members.js";
import { registerListMyCompaniesTool } from "./tools/list-my-companies.js";
import { registerListOrdersTool } from "./tools/list-orders.js";
import { registerRemoveMemberTool } from "./tools/remove-member.js";
import { registerSearchSalesPolicyTool } from "./tools/search-sales-policy.js";
import { registerShowOrderFormTool } from "./tools/show-order-form.js";
import { registerStartSalesReportTool } from "./tools/start-sales-report.js";
import { registerGenerateSalesReportTool } from "./tools/generate-sales-report.js";
import { registerSubmitDraftTool } from "./tools/submit-draft.js";
import { registerUpdateCompanyPlaybookTool } from "./tools/update-company-playbook.js";
import { registerUpdateCompanySettingsTool } from "./tools/update-company-settings.js";
import { registerUpgradePlanTool } from "./tools/upgrade-plan.js";
import { registerViewDraftTool } from "./tools/view-draft.js";
import { registerSkills } from "./skills/extension.js";
import { registerTasksExtension } from "./tasks/extension.js";
import { registerEventsExtension } from "./events/extension.js";
import { registerListRecentEventsTool } from "./tools/list-recent-events.js";

/**
 * Per-request MCP server factory.
 *
 * `createMcpHandler` calls this on every request so no server instance or
 * request state is ever shared across concurrent calls in module scope.
 */
export function createServer(): McpServer {
  const server = instrumentMcpServer(
    new McpServer(
      {
        name: "learn-mcp-step-20",
        version: "0.1.0",
      },
      {
        instructions:
          "Stockroom serves an intent-driven, tenant-scoped sales dashboard over live Neon data, Durable Objects, KV settings, Queues, and Workflows. Choose the tool whose widget matches the user's intent: use get_sales_kpis (KPI Card widget) for headline totals, average order value, target attainment, and active draft summary; use get_sales_summary (SalesChart widget) for revenue trends or breakdowns by month, product, or customer; use list_orders (OrdersTable widget) for individual orders and line items; use show_order_form, create_order, or view_draft (OrderForm widget) for entering or reviewing an order/draft; use generate_sales_report, get_report_status, or get_import_status (TaskStatus report widget) for durable Workflow reports and Queue bulk imports; and use get_my_plan (PlanUsage widget) for the company's current plan and monthly usage, or upgrade_plan to open Stripe Checkout outside the chat. Build multi-turn drafts with add_to_draft, view_draft, and submit_draft. Load skill://monthly-sales-review/SKILL.md before preparing a sales review, and skill://company-playbook/SKILL.md when a task depends on the signed-in company's sales target, product terms, or sign-off steps.",
      },
    ),
  );

  // Sales data tools
  registerDescribeSchemaTool(server);
  registerAnswerBusinessQuestionTool(server);
  registerCompareDesignsTool(server);
  registerListOrdersTool(server);
  registerGetSalesKpisTool(server);
  registerGetSalesSummaryTool(server);
  registerCreateOrderTool(server);
  registerShowOrderFormTool(server);

  // Multi-message draft orders, backed by one Durable Object per user.
  registerAddToDraftTool(server);
  registerViewDraftTool(server);
  registerClearDraftTool(server);
  registerSubmitDraftTool(server);

  // Search by meaning: policies, products, and admin-managed policy documents
  registerSearchSalesPolicyTool(server);
  registerFindProductsTool(server);
  registerAddPolicyDocumentTool(server);

  // Multi-tenant company, settings, membership, billing, and SSO tools
  registerListMyCompaniesTool(server);
  registerListCompanyMembersTool(server);
  registerGetCompanySettingsTool(server);
  registerUpdateCompanySettingsTool(server);
  registerUpdateCompanyPlaybookTool(server);
  registerInviteMemberTool(server);
  registerRemoveMemberTool(server);
  registerConfigureCompanySsoTool(server);
  registerGetMyPlanTool(server);
  registerUpgradePlanTool(server);

  // Background bulk imports via Cloudflare Queues.
  registerBulkImportOrdersTool(server);
  registerGetImportStatusTool(server);

  // Durable sales reports: MCP Tasks extension (`generate_sales_report`) plus
  // step 13 fallback tools for clients without Tasks support.
  registerGenerateSalesReportTool(server);
  registerStartSalesReportTool(server);
  registerGetReportStatusTool(server);
  registerApproveReportTool(server);
  registerTasksExtension(server);

  // Business events: MCP Events extension (`order.created`, `sales.threshold_reached`)
  // plus `list_recent_events` fallback for clients without Events support.
  registerListRecentEventsTool(server);
  registerEventsExtension(server);

  // Tenant-scoped resources and prompts
  registerCompanyResources(server);
  registerSalesBriefPrompt(server);

  // Skills over MCP: shared know-how plus a per-company playbook.
  // Attach before the server connects; the handler factory is called per request.
  registerSkills(server);

  return server;
}
