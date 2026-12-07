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
import { registerGetReportStatusTool } from "./tools/get-report-status.js";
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
        name: "learn-mcp-step-17",
        version: "0.1.0",
      },
      {
        instructions:
          "Stockroom serves tenant-scoped sales data, company settings, and skills. Build an order over several messages with add_to_draft, review it with view_draft, then save it with submit_draft. For large CSV imports, use bulk_import_orders and check progress with get_import_status. For sales reports, prefer generate_sales_report (exposed through the MCP Tasks extension with TaskStatus widget, tasks/get, tasks/update, and tasks/cancel); start_sales_report, get_report_status, and approve_report remain available as fallbacks for clients without Tasks support. This server also supports the MCP Events extension (`io.modelcontextprotocol/events` with `order.created` and `sales.threshold_reached`) and `list_recent_events` as a fallback: when `sales.threshold_reached` arrives, start `generate_sales_report` (TaskStatus widget) or call `get_sales_summary` (SalesChart widget); when `order.created` arrives, call `list_orders` (OrdersTable widget). Load skill://monthly-sales-review/SKILL.md before preparing a sales review, and skill://company-playbook/SKILL.md when a task depends on the signed-in company's sales target, product terms, or sign-off steps.",
      },
    ),
  );

  // Sales data tools
  registerDescribeSchemaTool(server);
  registerAnswerBusinessQuestionTool(server);
  registerCompareDesignsTool(server);
  registerListOrdersTool(server);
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

  // Multi-tenant company, settings, membership, and SSO tools
  registerListMyCompaniesTool(server);
  registerListCompanyMembersTool(server);
  registerGetCompanySettingsTool(server);
  registerUpdateCompanySettingsTool(server);
  registerUpdateCompanyPlaybookTool(server);
  registerInviteMemberTool(server);
  registerRemoveMemberTool(server);
  registerConfigureCompanySsoTool(server);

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
