import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { requireVerifiedAuthContext } from "../auth/context.js";
import { emitOrderEvents } from "../events/emitter.js";
import { createOrderForTenant, formatCreatedOrder } from "../orders/service.js";
import { auditToolCall } from "../security/audit.js";
import { guardToolAccess } from "../security/guard.js";
import { registerOrderFormResource, ORDER_FORM_URI } from "../widgets/resources.js";
import { toolError, toToolError } from "./errors.js";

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

/** Registers the transactional `create_order` tool on a per-request `McpServer`. */
export function registerCreateOrderTool(server: McpServer): void {
  registerOrderFormResource(server);
  registerAppTool(
    server,
    "create_order",
    {
      title: "Create Order",
      description:
        "Create a new sales order from complete arguments. Only call this with a customer and at least one line item (for example when the user gives you the values, or when the order form submits itself). To build an order over several messages, use add_to_draft instead, then view_draft and submit_draft. To let the user fill in a blank form, call show_order_form: this tool validates its input before any UI appears, so an empty call fails. The server looks up customer and product SKUs within the signed-in company and copies current catalog prices in one atomic transaction. For browsing existing orders, use list_orders. For sales totals/charts, use get_sales_summary.",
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
      const ctx = requireVerifiedAuthContext();
      try {
        // Every write tool checks scope and per-user rate limit first.
        const denied = await guardToolAccess(ctx, {
          tool: "create_order",
          scope: "mcp:write",
        });
        if (denied) {
          return denied;
        }

        const outcome = await createOrderForTenant(ctx, {
          customerId,
          customerEmail,
          orderRef,
          orderDate,
          status,
          items,
        });
        if (!outcome.ok) {
          return toolError(outcome.error);
        }

        await emitOrderEvents(ctx, outcome.order);
        auditToolCall({ ctx, tool: "create_order", outcome: "allowed" });

        return {
          content: [{ type: "text", text: formatCreatedOrder(outcome.order) }],
          structuredContent: outcome.order,
        };
      } catch (error) {
        return toToolError(error, "Unable to create order right now. Retry create_order.");
      }
    },
  );
}
