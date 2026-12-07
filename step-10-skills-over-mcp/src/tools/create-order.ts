import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { requireVerifiedAuthContext } from "../auth/context.js";
import { forTenant } from "../db/client.js";
import { registerOrderFormResource, ORDER_FORM_URI } from "../widgets/resources.js";
import { toolError, toToolError } from "./errors.js";
import { isValidIsoCalendarDate } from "./validation.js";

const orderItemInputSchema = z.object({
  sku: z
    .string()
    .trim()
    .min(1, "SKU is required.")
    .max(40, "SKU must be 40 characters or fewer.")
    .describe("Product SKU (e.g. 'GRN-001'). Unit price is always read from catalog_price."),
  quantity: z
    .number()
    .int("Quantity must be an integer.")
    .min(1, "Quantity must be at least 1.")
    .max(10000, "Quantity must be 10000 or fewer per line item.")
    .describe("Positive integer quantity for this product."),
});

const createOrderInputSchema = z.object({
  customerId: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .optional()
    .describe("Customer ID (e.g. 'cust_...'). Provide customerId or customerEmail."),
  customerEmail: z
    .string()
    .trim()
    .email("customerEmail must be a valid email address.")
    .max(200)
    .optional()
    .describe("Customer email address (e.g. 'orders@karachifoods.pk'). Used if customerId is omitted."),
  orderRef: z
    .string()
    .trim()
    .regex(
      /^[A-Za-z0-9][A-Za-z0-9_-]{2,39}$/,
      "orderRef must be 3–40 characters (letters, digits, '-' or '_').",
    )
    .optional()
    .describe("Optional unique order reference (e.g. 'ORD-2026-020'). Auto-generated if omitted."),
  orderDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "orderDate must use YYYY-MM-DD format.")
    .optional()
    .describe("Order date (YYYY-MM-DD). Defaults to today's UTC date."),
  status: z
    .enum(["pending", "confirmed"])
    .default("pending")
    .describe("Initial order status ('pending' or 'confirmed', default 'pending')."),
  items: z
    .array(orderItemInputSchema)
    .min(1, "At least one order line item is required.")
    .max(25, "An order may contain at most 25 line items.")
    .describe("Line items to insert atomically with the order."),
});

const createdLineItemSchema = z.object({
  lineNumber: z.number().int(),
  productId: z.string(),
  sku: z.string(),
  productName: z.string(),
  quantity: z.number().int(),
  unitPricePkr: z.string(),
  lineTotalPkr: z.string(),
});

const createOrderOutputSchema = z.object({
  orgId: z.string(),
  orderId: z.string(),
  orderRef: z.string(),
  orderDate: z.string(),
  status: z.enum(["pending", "confirmed"]),
  customerId: z.string(),
  customerName: z.string(),
  orderTotalPkr: z.string(),
  items: z.array(createdLineItemSchema),
});

interface CustomerLookupRow {
  customer_id: string;
  name: string;
  email: string;
}

interface ProductLookupRow {
  product_id: string;
  sku: string;
  name: string;
  catalog_price: string;
}

interface InsertedOrderRow {
  order_id: string;
  order_ref: string;
  order_date: string;
  status: "pending" | "confirmed";
}

interface InsertedLineRow {
  line_number: number;
  product_id: string;
  quantity: number;
  unit_price: string;
  line_total: string;
}

function generateOrderRef(): string {
  const year = new Date().getUTCFullYear();
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase();
  return `ORD-${year}-${suffix}`;
}

/** Registers the transactional `create_order` tool on a per-request `McpServer`. */
export function registerCreateOrderTool(server: McpServer): void {
  registerOrderFormResource(server);
  registerAppTool(
    server,
    "create_order",
    {
      title: "Create Order",
      description:
        "Create a new sales order from complete arguments. Only call this with a customer and at least one line item (for example when the user gives you the values, or when the order form submits itself). To let the user fill in a blank form, call show_order_form instead: this tool validates its input before any UI appears, so an empty call fails. The server looks up customer and product SKUs within the signed-in company and copies current catalog prices in one atomic transaction. For browsing existing orders, use list_orders. For sales totals/charts, use get_sales_summary.",
      inputSchema: createOrderInputSchema,
      outputSchema: createOrderOutputSchema,
      annotations: {
        title: "Create Order",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: ORDER_FORM_URI,
        },
      },
    },
    async ({ customerId, customerEmail, orderRef, orderDate, status, items }) => {
      try {
        if (!customerId && !customerEmail) {
          return toolError(
            "Provide either customerId or customerEmail to identify the customer for this order.",
          );
        }

        const effectiveDate = orderDate ?? new Date().toISOString().slice(0, 10);
        if (!isValidIsoCalendarDate(effectiveDate)) {
          return toolError(
            `Invalid orderDate "${effectiveDate}". Provide a valid YYYY-MM-DD calendar date.`,
          );
        }

        const seenSkus = new Set<string>();
        const normalizedItems: Array<{ normalizedSku: string; rawSku: string; quantity: number }> = [];
        for (const item of items) {
          const normalizedSku = item.sku.toUpperCase();
          if (seenSkus.has(normalizedSku)) {
            return toolError(
              `Duplicate SKU "${item.sku}" in items. Combine quantities for the same SKU into a single line item.`,
            );
          }
          seenSkus.add(normalizedSku);
          normalizedItems.push({ normalizedSku, rawSku: item.sku, quantity: item.quantity });
        }

        const ctx = requireVerifiedAuthContext();
        const effectiveOrderRef = orderRef?.trim() || generateOrderRef();
        const orderId = `ord_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;

        const outcome = await forTenant(ctx, async (tx) => {
          // 1. Resolve customer strictly within the caller's company.
          //    Error message is identical whether missing or owned by another company (lesson 19.10).
          const customerRows = customerId
            ? await tx.query<CustomerLookupRow>(
                `SELECT customer_id, name, email
                 FROM public.customers
                 WHERE org_id = $1 AND customer_id = $2
                 LIMIT 1`,
                [ctx.orgId, customerId],
              )
            : await tx.query<CustomerLookupRow>(
                `SELECT customer_id, name, email
                 FROM public.customers
                 WHERE org_id = $1 AND lower(email) = lower($2)
                 LIMIT 1`,
                [ctx.orgId, customerEmail!],
              );

          const customer = customerRows[0];
          if (
            !customer ||
            (customerEmail && customer.email.toLowerCase() !== customerEmail.toLowerCase())
          ) {
            return { error: "Customer not found for this company." } as const;
          }

          // 2. Resolve all product SKUs and current catalog_price within the caller's company.
          const requestedSkus = normalizedItems.map((i) => i.normalizedSku);
          const productRows = await tx.query<ProductLookupRow>(
            `SELECT product_id, sku, name, catalog_price::text AS catalog_price
             FROM public.products
             WHERE org_id = $1 AND upper(sku) = ANY($2::text[])`,
            [ctx.orgId, requestedSkus],
          );

          const productBySku = new Map(
            productRows.map((p) => [p.sku.toUpperCase(), p]),
          );
          for (const item of normalizedItems) {
            if (!productBySku.has(item.normalizedSku)) {
              return {
                error: `Product not found for SKU "${item.rawSku}" in this company.`,
              } as const;
            }
          }

          // 3. Insert order header and line items in the same transaction.
          const insertedOrders = await tx.query<InsertedOrderRow>(
            `INSERT INTO public.orders (org_id, order_id, customer_id, order_ref, order_date, status)
             VALUES ($1, $2, $3, $4, $5::date, $6)
             RETURNING order_id, order_ref, order_date::text AS order_date, status`,
            [ctx.orgId, orderId, customer.customer_id, effectiveOrderRef, effectiveDate, status],
          );
          const insertedOrder = insertedOrders[0];
          if (!insertedOrder) {
            throw new Error("Order insert returned no row.");
          }

          const lineNumbers = normalizedItems.map((_, index) => index + 1);
          const productIds = normalizedItems.map(
            (i) => productBySku.get(i.normalizedSku)!.product_id,
          );
          const quantities = normalizedItems.map((i) => i.quantity);
          const unitPrices = normalizedItems.map(
            (i) => productBySku.get(i.normalizedSku)!.catalog_price,
          );

          const insertedLines = await tx.query<InsertedLineRow>(
            `INSERT INTO public.order_items (
               org_id, order_id, line_number, product_id, quantity, unit_price
             )
             SELECT
               $1,
               $2,
               v.line_number,
               v.product_id,
               v.quantity,
               v.unit_price
             FROM unnest(
               $3::int[],
               $4::text[],
               $5::int[],
               $6::numeric[]
             ) AS v(line_number, product_id, quantity, unit_price)
             RETURNING
               line_number,
               product_id,
               quantity,
               unit_price::text AS unit_price,
               line_total::text AS line_total`,
            [ctx.orgId, insertedOrder.order_id, lineNumbers, productIds, quantities, unitPrices],
          );

          const totalRows = await tx.query<{ order_total_pkr: string }>(
            `SELECT COALESCE(SUM(line_total), 0)::numeric(12, 2)::text AS order_total_pkr
             FROM public.order_items
             WHERE org_id = $1 AND order_id = $2`,
            [ctx.orgId, insertedOrder.order_id],
          );

          const productById = new Map(productRows.map((p) => [p.product_id, p]));
          const createdItems = insertedLines.map((line) => {
            const prod = productById.get(line.product_id)!;
            return {
              lineNumber: line.line_number,
              productId: line.product_id,
              sku: prod.sku,
              productName: prod.name,
              quantity: line.quantity,
              unitPricePkr: line.unit_price,
              lineTotalPkr: line.line_total,
            };
          });

          return {
            error: null,
            data: {
              orgId: ctx.orgId,
              orderId: insertedOrder.order_id,
              orderRef: insertedOrder.order_ref,
              orderDate: insertedOrder.order_date,
              status: insertedOrder.status,
              customerId: customer.customer_id,
              customerName: customer.name,
              orderTotalPkr: totalRows[0]?.order_total_pkr ?? "0.00",
              items: createdItems,
            },
          } as const;
        });

        if (outcome.error !== null) {
          return toolError(outcome.error);
        }

        const created = outcome.data;
        const summary = [
          `Created order ${created.orderRef} (${created.orderId}) for ${created.customerName} on ${created.orderDate} [${created.status}] — Total: ${created.orderTotalPkr} PKR.`,
          ...created.items.map(
            (i) =>
              `- Line ${i.lineNumber}: ${i.sku} (${i.productName}) × ${i.quantity} @ ${i.unitPricePkr} PKR = ${i.lineTotalPkr} PKR`,
          ),
        ].join("\n");

        return {
          content: [{ type: "text", text: summary }],
          structuredContent: created,
        };
      } catch (error) {
        return toToolError(error, "Unable to create order right now. Retry create_order.");
      }
    },
  );
}
