import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { requireVerifiedAuthContext } from "../auth/context.js";
import { forTenant } from "../db/client.js";
import { registerOrdersTableResource, ORDERS_TABLE_URI } from "../widgets/resources.js";
import { auditToolCall } from "../security/audit.js";
import { guardToolAccess } from "../security/guard.js";
import { UNTRUSTED_DATA_NOTICE, wrapUntrustedData } from "../security/untrusted.js";
import { toolError, toToolError } from "./errors.js";
import { isValidIsoCalendarDate, toContainsLikePattern } from "./validation.js";

const ORDER_STATUSES = [
  "pending",
  "confirmed",
  "shipped",
  "delivered",
  "cancelled",
] as const;

const listOrdersInputSchema = z.object({
  fromDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "fromDate must use YYYY-MM-DD format.")
    .optional()
    .describe("Optional inclusive start order_date (YYYY-MM-DD)."),
  toDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "toDate must use YYYY-MM-DD format.")
    .optional()
    .describe("Optional inclusive end order_date (YYYY-MM-DD)."),
  customer: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .optional()
    .describe("Optional filter by customer_id, exact email, or partial customer name."),
  product: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .optional()
    .describe("Optional filter to orders containing a product by product_id, SKU, or partial name."),
  status: z
    .enum(ORDER_STATUSES)
    .optional()
    .describe("Optional order status filter."),
  limit: z
    .number()
    .int()
    .min(1, "Limit must be at least 1.")
    .max(25, "Limit must be 25 or fewer to keep responses compact.")
    .default(10)
    .describe("Integer page size (1–25, default 10). Pass as a JSON integer (e.g. 10) when the user specifies a count."),
  cursor: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .optional()
    .describe("Opaque pagination cursor returned as nextCursor by a previous list_orders call."),
});

const orderLineItemSchema = z.object({
  lineNumber: z.number().int(),
  sku: z.string(),
  productName: z.string(),
  quantity: z.number().int(),
  unitPricePkr: z.string(),
  lineTotalPkr: z.string(),
});

const orderSummaryItemSchema = z.object({
  orderId: z.string(),
  orderRef: z.string(),
  orderDate: z.string(),
  status: z.enum(ORDER_STATUSES),
  customerId: z.string(),
  customerName: z.string(),
  customerCity: z.string(),
  lineCount: z.number().int(),
  orderTotalPkr: z.string(),
  items: z.array(orderLineItemSchema),
});

const listOrdersOutputSchema = z.object({
  orgId: z.string(),
  count: z.number().int(),
  hasMore: z.boolean(),
  nextCursor: z.string().nullable(),
  orders: z.array(orderSummaryItemSchema),
});

const cursorPayloadSchema = z.object({
  d: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  id: z.string().min(1).max(80),
});

interface OrderHeaderRow {
  order_id: string;
  order_ref: string;
  order_date: string;
  status: (typeof ORDER_STATUSES)[number];
  customer_id: string;
  customer_name: string;
  customer_city: string;
  line_count: number;
  order_total_pkr: string;
}

interface OrderLineRow {
  order_id: string;
  line_number: number;
  sku: string;
  product_name: string;
  quantity: number;
  unit_price_pkr: string;
  line_total_pkr: string;
}

function encodeCursor(orderDate: string, orderId: string): string {
  const bytes = new TextEncoder().encode(JSON.stringify({ d: orderDate, id: orderId }));
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeCursor(raw: string): { d: string; id: string } | null {
  try {
    const normalized = raw.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    const validated = cursorPayloadSchema.safeParse(parsed);
    if (!validated.success || !isValidIsoCalendarDate(validated.data.d)) {
      return null;
    }
    return validated.data;
  } catch {
    return null;
  }
}

/** Registers the read-only, cursor-paginated `list_orders` tool on a per-request `McpServer`. */
export function registerListOrdersTool(server: McpServer): void {
  registerOrdersTableResource(server);
  registerAppTool(
    server,
    "list_orders",
    {
      title: "List Orders",
      description:
        "Return individual orders with their line items in an interactive table widget. Supports date, customer, product, and status filters, plus keyset cursor pagination.",
      inputSchema: listOrdersInputSchema,
      outputSchema: listOrdersOutputSchema,
      annotations: {
        title: "List Orders",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: ORDERS_TABLE_URI,
        },
      },
    },
    async ({ fromDate, toDate, customer, product, status, limit, cursor }) => {
      const ctx = requireVerifiedAuthContext();
      try {
        const denied = await guardToolAccess(ctx, {
          tool: "list_orders",
          scope: "mcp:read",
        });
        if (denied) {
          return denied;
        }
        if (fromDate && !isValidIsoCalendarDate(fromDate)) {
          return toolError(`Invalid fromDate "${fromDate}". Use a valid YYYY-MM-DD calendar date.`);
        }
        if (toDate && !isValidIsoCalendarDate(toDate)) {
          return toolError(`Invalid toDate "${toDate}". Use a valid YYYY-MM-DD calendar date.`);
        }
        if (fromDate && toDate && fromDate > toDate) {
          return toolError("fromDate must be on or before toDate.");
        }

        const decodedCursor = cursor ? decodeCursor(cursor) : null;
        if (cursor && !decodedCursor) {
          return toolError(
            "Invalid pagination cursor. Omit cursor to start from page 1, or pass nextCursor from a previous list_orders call.",
          );
        }

        const conditions: string[] = ["o.org_id = $1"];
        const params: unknown[] = [ctx.orgId];

        if (fromDate) {
          params.push(fromDate);
          conditions.push(`o.order_date >= $${params.length}::date`);
        }
        if (toDate) {
          params.push(toDate);
          conditions.push(`o.order_date <= $${params.length}::date`);
        }
        if (status) {
          params.push(status);
          conditions.push(`o.status = $${params.length}`);
        }
        if (customer) {
          params.push(customer);
          const exactParam = `$${params.length}`;
          params.push(toContainsLikePattern(customer));
          const likeParam = `$${params.length}`;
          conditions.push(
            `(c.customer_id = ${exactParam} OR lower(c.email) = lower(${exactParam}) OR c.name ILIKE ${likeParam} ESCAPE '\\')`,
          );
        }
        if (product) {
          params.push(product);
          const exactParam = `$${params.length}`;
          params.push(toContainsLikePattern(product));
          const likeParam = `$${params.length}`;
          conditions.push(
            `EXISTS (
              SELECT 1
              FROM public.order_items AS oi_filter
              JOIN public.products AS p_filter
                ON p_filter.org_id = oi_filter.org_id AND p_filter.product_id = oi_filter.product_id
              WHERE oi_filter.org_id = o.org_id
                AND oi_filter.order_id = o.order_id
                AND (p_filter.product_id = ${exactParam} OR upper(p_filter.sku) = upper(${exactParam}) OR p_filter.name ILIKE ${likeParam} ESCAPE '\\')
            )`,
          );
        }
        if (decodedCursor) {
          params.push(decodedCursor.d);
          const dateParam = `$${params.length}`;
          params.push(decodedCursor.id);
          const idParam = `$${params.length}`;
          conditions.push(
            `(o.order_date < ${dateParam}::date OR (o.order_date = ${dateParam}::date AND o.order_id < ${idParam}))`,
          );
        }

        params.push(limit + 1);
        const limitParam = `$${params.length}`;

        const headerSql = `SELECT
                             o.order_id,
                             o.order_ref,
                             o.order_date::text AS order_date,
                             o.status,
                             c.customer_id,
                             c.name AS customer_name,
                             c.city AS customer_city,
                             COUNT(oi.line_number)::int AS line_count,
                             COALESCE(SUM(oi.line_total), 0)::numeric(12, 2)::text AS order_total_pkr
                           FROM public.orders AS o
                           JOIN public.customers AS c
                             ON c.org_id = o.org_id AND c.customer_id = o.customer_id
                           LEFT JOIN public.order_items AS oi
                             ON oi.org_id = o.org_id AND oi.order_id = o.order_id
                           WHERE ${conditions.join("\n                             AND ")}
                           GROUP BY o.org_id, o.order_id, o.order_ref, o.order_date, o.status, c.customer_id, c.name, c.city
                           ORDER BY o.order_date DESC, o.order_id DESC
                           LIMIT ${limitParam}`;

        const { pageHeaders, lineRows } = await forTenant(ctx, async (tx) => {
          const headers = await tx.query<OrderHeaderRow>(headerSql, params);
          const pageSlice = headers.slice(0, limit);
          if (pageSlice.length === 0) {
            return { pageHeaders: headers, lineRows: [] as OrderLineRow[] };
          }
          const orderIds = pageSlice.map((h) => h.order_id);
          const lines = await tx.query<OrderLineRow>(
            `SELECT
               oi.order_id,
               oi.line_number,
               p.sku,
               p.name AS product_name,
               oi.quantity,
               oi.unit_price::text AS unit_price_pkr,
               oi.line_total::text AS line_total_pkr
             FROM public.order_items AS oi
             JOIN public.products AS p
               ON p.org_id = oi.org_id AND p.product_id = oi.product_id
             WHERE oi.org_id = $1
               AND oi.order_id = ANY($2::text[])
             ORDER BY oi.order_id ASC, oi.line_number ASC`,
            [ctx.orgId, orderIds],
          );
          return { pageHeaders: headers, lineRows: lines };
        });

        const hasMore = pageHeaders.length > limit;
        const pageSlice = pageHeaders.slice(0, limit);
        const lastRow = pageSlice[pageSlice.length - 1];
        const nextCursor = hasMore && lastRow ? encodeCursor(lastRow.order_date, lastRow.order_id) : null;

        const itemsByOrder = new Map<string, Array<z.infer<typeof orderLineItemSchema>>>();
        for (const line of lineRows) {
          const existing = itemsByOrder.get(line.order_id) ?? [];
          existing.push({
            lineNumber: line.line_number,
            sku: line.sku,
            productName: line.product_name,
            quantity: line.quantity,
            unitPricePkr: line.unit_price_pkr,
            lineTotalPkr: line.line_total_pkr,
          });
          itemsByOrder.set(line.order_id, existing);
        }

        const orders = pageSlice.map((row) => ({
          orderId: row.order_id,
          orderRef: row.order_ref,
          orderDate: row.order_date,
          status: row.status,
          customerId: row.customer_id,
          customerName: row.customer_name,
          customerCity: row.customer_city,
          lineCount: row.line_count,
          orderTotalPkr: row.order_total_pkr,
          items: itemsByOrder.get(row.order_id) ?? [],
        }));

        const summary =
          orders.length === 0
            ? `No matching orders found for company ${ctx.orgId}.`
            : [
                UNTRUSTED_DATA_NOTICE,
                `Showing ${orders.length} order(s) for company ${ctx.orgId}${hasMore ? " (more available via nextCursor)" : ""}:`,
                ...orders.map((o) => {
                  const itemText = o.items
                    .map((i) => `${wrapUntrustedData("sku", i.sku, 40)}×${i.quantity}`)
                    .join(", ");
                  return `- ${wrapUntrustedData("orderRef", o.orderRef, 80)} (${o.orderDate}, ${o.status}) — ${wrapUntrustedData("customer", o.customerName, 120)} (${wrapUntrustedData("city", o.customerCity, 60)}): ${o.orderTotalPkr} PKR [${itemText}]`;
                }),
              ].join("\n");

        auditToolCall({ ctx, tool: "list_orders", outcome: "allowed" });

        return {
          content: [{ type: "text", text: summary }],
          structuredContent: {
            orgId: ctx.orgId,
            count: orders.length,
            hasMore,
            nextCursor,
            orders,
          },
        };
      } catch (error) {
        return toToolError(error, "Unable to list orders right now. Retry list_orders.");
      }
    },
  );
}
