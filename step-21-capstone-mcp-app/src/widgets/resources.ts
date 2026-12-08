import type { McpServer } from "@modelcontextprotocol/server";
import {
  registerAppResource,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import {
  stockTableHtml,
  reorderFormHtml,
  poCardHtml,
  kpiDashboardHtml,
  planUsageHtml,
} from "./generated.js";

export const STOCK_TABLE_URI = "ui://stockroom/stock-table.html";
export const REORDER_FORM_URI = "ui://stockroom/reorder-form.html";
export const PO_CARD_URI = "ui://stockroom/po-card.html";
export const KPI_DASHBOARD_URI = "ui://stockroom/kpi-dashboard.html";
export const PLAN_USAGE_URI = "ui://stockroom/plan-usage.html";

function registerHtmlResource(
  server: McpServer,
  name: string,
  uri: string,
  html: string,
): void {
  registerAppResource(server, name, uri, {}, async () => ({
    contents: [
      {
        uri,
        mimeType: RESOURCE_MIME_TYPE,
        text: html,
        _meta: {
          ui: {
            prefersBorder: true,
            csp: {
              connectDomains: [],
              resourceDomains: [],
              baseUriDomains: [],
            },
          },
        },
      },
    ],
  }));
}

export function registerStockTableResource(server: McpServer): void {
  registerHtmlResource(server, "Stock Table Widget", STOCK_TABLE_URI, stockTableHtml);
}

export function registerReorderFormResource(server: McpServer): void {
  registerHtmlResource(server, "Reorder Form Widget", REORDER_FORM_URI, reorderFormHtml);
}

export function registerPoCardResource(server: McpServer): void {
  registerHtmlResource(server, "Purchase Order Card Widget", PO_CARD_URI, poCardHtml);
}

export function registerKpiDashboardResource(server: McpServer): void {
  registerHtmlResource(server, "Inventory KPI Dashboard Widget", KPI_DASHBOARD_URI, kpiDashboardHtml);
}

export function registerPlanUsageResource(server: McpServer): void {
  registerHtmlResource(server, "Plan & Monthly Usage Widget", PLAN_USAGE_URI, planUsageHtml);
}
