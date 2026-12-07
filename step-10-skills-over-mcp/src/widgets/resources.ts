import type { McpServer } from "@modelcontextprotocol/server";
import {
  registerAppResource,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { ordersTableHtml, salesChartHtml, orderFormHtml } from "./generated.js";

export const ORDERS_TABLE_URI = "ui://stockroom/orders-table.html";
export const SALES_CHART_URI = "ui://stockroom/sales-chart.html";
export const ORDER_FORM_URI = "ui://stockroom/order-form.html";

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
          },
        },
      },
    ],
  }));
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
