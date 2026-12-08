import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { listPurchaseOrders } from "../db/inventory-queries.js";
import { guardToolAccess } from "../security/guard.js";
import { requireTenantContext } from "../tenant/context.js";
import { PO_CARD_URI, registerPoCardResource } from "../widgets/resources.js";
import { toToolError } from "./errors.js";

const InputSchema = z.object({
  status: z.enum(["draft", "submitted", "approved", "received", "cancelled"]).optional(),
  poNumber: z.string().trim().max(64).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

const OutputSchema = z.object({
  orgId: z.string(),
  purchaseOrders: z.array(
    z.object({
      id: z.number().int(),
      poNumber: z.string(),
      supplierId: z.number().int(),
      supplierName: z.string(),
      status: z.enum(["draft", "submitted", "approved", "received", "cancelled"]),
      notes: z.string(),
      totalCents: z.number().int(),
      createdByUserId: z.string(),
      approvedByUserId: z.string().nullable(),
      createdAt: z.string(),
      updatedAt: z.string(),
      items: z.array(
        z.object({
          productId: z.number().int(),
          sku: z.string(),
          productName: z.string(),
          quantity: z.number().int(),
          unitCostCents: z.number().int(),
          lineTotalCents: z.number().int(),
        }),
      ),
    }),
  ),
});

export function registerListPurchaseOrdersTool(server: McpServer): void {
  registerPoCardResource(server);

  registerAppTool(
    server,
    "list_purchase_orders",
    {
      title: "List Purchase Orders",
      description:
        "Lists purchase orders and their line items for the signed-in company, optionally filtered by status or PO number. Renders the Purchase Order Card widget.",
      inputSchema: InputSchema,
      outputSchema: OutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: { resourceUri: PO_CARD_URI },
      },
    },
    async (args) => {
      try {
        const ctx = requireTenantContext();
        const denied = await guardToolAccess(ctx, {
          tool: "list_purchase_orders",
          scope: "mcp:read",
        });
        if (denied) return denied;

        const purchaseOrders = await listPurchaseOrders(ctx, args);
        return {
          structuredContent: { orgId: ctx.orgId, purchaseOrders },
          content: [
            {
              type: "text",
              text:
                purchaseOrders.length === 0
                  ? "No purchase orders found."
                  : `Found ${purchaseOrders.length} purchase order(s).`,
            },
          ],
        };
      } catch (error) {
        return toToolError(error, "list_purchase_orders");
      }
    },
  );
}
