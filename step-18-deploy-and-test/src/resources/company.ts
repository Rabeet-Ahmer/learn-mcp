import {
  type McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import { forTenant } from "../db/client.js";
import { getCompanySettings } from "../settings/store.js";
import { requireTenantContext } from "../tenant/context.js";

const ORDER_URI_TEMPLATE = "stockroom://orders/{orderId}";
const ORDER_ID_RE = /^[A-Za-z0-9_-]{3,80}$/;

function extractVar(value: string | string[] | undefined): string {
  if (typeof value === "string") {
    return value;
  }
  return Array.isArray(value) ? (value[0] ?? "") : "";
}

interface OrderResourceHeaderRow {
  order_id: string;
  order_ref: string;
  order_date: string;
  status: string;
  customer_name: string;
  customer_city: string;
  order_total_pkr: string;
}

/**
 * Registers tenant-scoped Stockroom resources (`stockroom://company/settings` and
 * `stockroom://orders/{orderId}`), both resolving `TenantContext` from the verified token.
 */
export function registerCompanyResources(server: McpServer): void {
  server.registerResource(
    "company_settings",
    "stockroom://company/settings",
    {
      title: "Company Settings",
      description:
        "Per-company settings (currency, fiscal year start, sales threshold) scoped to the signed-in company.",
      mimeType: "application/json",
    },
    async (uri) => {
      const ctx = requireTenantContext();
      const settings = await getCompanySettings(ctx);
      return {
        _meta: { cacheScope: "private" },
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(settings, null, 2),
          },
        ],
      };
    },
  );

  const orderTemplate = new ResourceTemplate(ORDER_URI_TEMPLATE, {
    list: async () => {
      const ctx = requireTenantContext();
      const rows = await forTenant(ctx, (tx) =>
        tx.query<{ order_id: string; order_ref: string; order_date: string; status: string }>(
          `SELECT order_id, order_ref, order_date::text AS order_date, status
           FROM public.orders
           WHERE org_id = $1
           ORDER BY order_date DESC, order_id DESC
           LIMIT 25`,
          [ctx.orgId],
        ),
      );
      return {
        _meta: { cacheScope: "private" },
        resources: rows.map((row) => ({
          uri: `stockroom://orders/${row.order_id}`,
          name: row.order_ref,
          title: `Order ${row.order_ref}`,
          description: `${row.order_date} (${row.status})`,
          mimeType: "application/json",
        })),
      };
    },
  });

  server.registerResource(
    "company_order",
    orderTemplate,
    {
      title: "Stockroom Sales Order",
      description:
        "Read-only sales order scoped strictly to the signed-in user's company (`stockroom://orders/{orderId}`).",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      const ctx = requireTenantContext();
      const orderId = extractVar(variables.orderId).trim();
      if (!ORDER_ID_RE.test(orderId)) {
        throw new ResourceNotFoundError(
          uri.href,
          `Order resource "${uri.href}" was not found for this company.`,
        );
      }

      const rows = await forTenant(ctx, (tx) =>
        tx.query<OrderResourceHeaderRow>(
          `SELECT
             o.order_id,
             o.order_ref,
             o.order_date::text AS order_date,
             o.status,
             c.name AS customer_name,
             c.city AS customer_city,
             COALESCE(SUM(oi.line_total), 0)::numeric(12, 2)::text AS order_total_pkr
           FROM public.orders AS o
           JOIN public.customers AS c
             ON c.org_id = o.org_id AND c.customer_id = o.customer_id
           LEFT JOIN public.order_items AS oi
             ON oi.org_id = o.org_id AND oi.order_id = o.order_id
           WHERE o.org_id = $1 AND o.order_id = $2
           GROUP BY o.org_id, o.order_id, o.order_ref, o.order_date, o.status, c.name, c.city
           LIMIT 1`,
          [ctx.orgId, orderId],
        ),
      );

      const order = rows[0];
      if (!order) {
        // Identical error message whether the order doesn't exist or belongs to another company.
        throw new ResourceNotFoundError(
          uri.href,
          `Order resource "${uri.href}" was not found for this company.`,
        );
      }

      return {
        _meta: { cacheScope: "private" },
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(
              {
                orgId: ctx.orgId,
                cacheScope: "private",
                orderId: order.order_id,
                orderRef: order.order_ref,
                orderDate: order.order_date,
                status: order.status,
                customerName: order.customer_name,
                customerCity: order.customer_city,
                orderTotalPkr: order.order_total_pkr,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );
}
