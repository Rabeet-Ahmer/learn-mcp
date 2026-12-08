import { McpServer } from "@modelcontextprotocol/server";
import { instrumentMcpServer } from "./observability/instrument.js";
import { registerGetCompanySettingsTool } from "./tools/get-company-settings.js";
import { registerGetInventoryKpisTool } from "./tools/get-inventory-kpis.js";
import { registerGetMyPlanTool } from "./tools/get-my-plan.js";
import { registerInviteMemberTool } from "./tools/invite-member.js";
import { registerListCompanyMembersTool } from "./tools/list-company-members.js";
import { registerListMyCompaniesTool } from "./tools/list-my-companies.js";
import { registerListPurchaseOrdersTool } from "./tools/list-purchase-orders.js";
import { registerListStockTool } from "./tools/list-stock.js";
import { registerListSuppliersTool } from "./tools/list-suppliers.js";
import { registerManageProductsTools } from "./tools/manage-products.js";
import { registerManagePurchaseOrdersTools } from "./tools/manage-purchase-orders.js";
import { registerPoDraftTools } from "./tools/po-draft-tools.js";
import { registerRecordStockMovementTool } from "./tools/record-stock-movement.js";
import { registerRemoveMemberTool } from "./tools/remove-member.js";
import { registerShowReorderFormTool } from "./tools/show-reorder-form.js";
import { registerSupplierRetrievalTools } from "./tools/supplier-retrieval-tools.js";
import { registerUpdateCompanySettingsTool } from "./tools/update-company-settings.js";
import { registerUpgradePlanTool } from "./tools/upgrade-plan.js";

/**
 * Per-request MCP server factory for Stockroom Inventory.
 */
export function createServer(): McpServer {
  const server = instrumentMcpServer(
    new McpServer(
      {
        name: "learn-mcp-step-21",
        version: "0.1.0",
      },
      {
        instructions:
          "Stockroom Inventory is a multi-tenant inventory and purchasing assistant backed by Neon Postgres (with row-level security), Durable Objects, pgvector supplier search, and Stripe billing. Choose the tool whose widget matches the user's intent: use get_inventory_kpis (Inventory KPI Dashboard widget) for stock totals, low-stock counts, valuation, and category breakdown; use list_stock (Stock Table widget) for SKU inventory, reorder points, and filtering low-stock items; use show_reorder_form (Reorder Form widget) to build a reorder interactively; use list_purchase_orders, create_purchase_order, approve_purchase_order, receive_purchase_order, or cancel_purchase_order (Purchase Order Card widget) for purchase orders; and use get_my_plan (PlanUsage widget) for the company's plan and monthly usage or upgrade_plan for Stripe Checkout. Build multi-turn PO drafts with add_to_po_draft, view_po_draft, clear_po_draft, and submit_po_draft. Use search_supplier_terms for cited answers from supplier terms, return policies, and catalog specs.",
      },
    ),
  );

  // Core inventory & purchasing tools
  registerGetInventoryKpisTool(server);
  registerListStockTool(server);
  registerListSuppliersTool(server);
  registerRecordStockMovementTool(server);
  registerShowReorderFormTool(server);
  registerListPurchaseOrdersTool(server);
  registerManagePurchaseOrdersTools(server);
  registerManageProductsTools(server);

  // Extra 1: Multi-turn PO drafts & rate limits via Durable Objects
  registerPoDraftTools(server);

  // Extra 2: Semantic search over supplier terms & catalog via pgvector
  registerSupplierRetrievalTools(server);

  // Multi-tenant company, membership, settings & Extra 3: Stripe billing
  registerListMyCompaniesTool(server);
  registerListCompanyMembersTool(server);
  registerGetCompanySettingsTool(server);
  registerUpdateCompanySettingsTool(server);
  registerInviteMemberTool(server);
  registerRemoveMemberTool(server);
  registerGetMyPlanTool(server);
  registerUpgradePlanTool(server);

  return server;
}
