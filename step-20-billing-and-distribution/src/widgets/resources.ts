import type { McpServer } from "@modelcontextprotocol/server";
import {
  registerAppResource,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import {
  kpiCardHtml,
  ordersTableHtml,
  salesChartHtml,
  orderFormHtml,
  taskStatusHtml,
  planUsageHtml,
} from "./generated.js";

export const KPI_CARD_URI = "ui://stockroom/kpi-card.html";
export const ORDERS_TABLE_URI = "ui://stockroom/orders-table.html";
export const SALES_CHART_URI = "ui://stockroom/sales-chart.html";
export const ORDER_FORM_URI = "ui://stockroom/order-form.html";
export const TASK_STATUS_URI = "ui://stockroom/task-status.html";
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

export function registerKpiCardResource(server: McpServer): void {
  registerHtmlResource(server, "Sales KPI Card Widget", KPI_CARD_URI, kpiCardHtml);
}

export function registerOrdersTableResource(server: McpServer): void {
  registerHtmlResource(server, "Orders Table Widget", ORDERS_TABLE_URI, ordersTableHtml);
}

export function registerSalesChartResource(server: McpServer): void {
  registerHtmlResource(server, "Sales Chart Widget", SALES_CHART_URI, salesChartHtml);
}

export function registerOrderFormResource(server: McpServer): void {
  registerHtmlResource(server, "Order Form Widget", ORDER_FORM_URI, orderFormHtml);
}

export function registerTaskStatusResource(server: McpServer): void {
  registerHtmlResource(server, "Task Status Widget", TASK_STATUS_URI, taskStatusHtml);
}

export function registerPlanUsageResource(server: McpServer): void {
  registerHtmlResource(server, "Plan & Monthly Usage Widget", PLAN_USAGE_URI, planUsageHtml);
}
