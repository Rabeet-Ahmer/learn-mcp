import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createPurchaseOrder, transitionPurchaseOrder } from "../db/inventory-queries.js";
import { confirmationInputFields, requireDestructiveConfirmation } from "../security/confirmation.js";
import { guardToolAccess } from "../security/guard.js";
import { requireTenantContext } from "../tenant/context.js";
import { PO_CARD_URI } from "../widgets/resources.js";
import { toToolError } from "./errors.js";

export function registerManagePurchaseOrdersTools(server: McpServer): void {

  registerAppTool(
    server,
    "create_purchase_order",
    {
      title: "Create Purchase Order",
      description:
        "Creates and submits a new purchase order for a supplier. Requires manager role and explicit confirmation.",
      inputSchema: z.object({
        supplierId: z.number().int().positive(),
        items: z
          .array(
            z.object({
              sku: z.string().trim().min(1).max(64),
              quantity: z.number().int().min(1).max(10000),
            }),
          )
          .min(1)
          .max(25),
        notes: z.string().trim().max(500).optional(),
        ...confirmationInputFields,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: { ui: { resourceUri: PO_CARD_URI } },
    },
    async (args, extra) => {
      try {
        const ctx = requireTenantContext();
        const denied = await guardToolAccess(ctx, {
          tool: "create_purchase_order",
          scope: "mcp:write",
          adminOnly: true,
        });
        if (denied) return denied;

        const confirm = await requireDestructiveConfirmation({
          server,
          extra,
          ctx,
          toolName: "create_purchase_order",
          args: { supplierId: args.supplierId, items: args.items },
          expectedPhrase: `CREATE PO SUPPLIER ${args.supplierId}`,
          actionSummary: `Create purchase order for supplier #${args.supplierId} with ${args.items.length} line(s).`,
          requestState: args.requestState,
          confirmationToken: args.confirmationToken,
          confirmationPhrase: args.confirmationPhrase,
        });
        if (!confirm.confirmed) return confirm.result;

        const po = await createPurchaseOrder(ctx, {
          supplierId: args.supplierId,
          items: args.items,
          notes: args.notes,
          status: "submitted",
        });

        return {
          structuredContent: { orgId: ctx.orgId, purchaseOrders: [po] },
          content: [
            {
              type: "text",
              text: `Created purchase order ${po.poNumber} for ${po.supplierName} ($${(po.totalCents / 100).toFixed(2)}).`,
            },
          ],
        };
      } catch (error) {
        return toToolError(error, "create_purchase_order");
      }
    },
  );

  registerAppTool(
    server,
    "approve_purchase_order",
    {
      title: "Approve Purchase Order",
      description: "Approves a submitted purchase order. Requires manager role.",
      inputSchema: z.object({ poNumber: z.string().trim().min(1).max(64) }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: { ui: { resourceUri: PO_CARD_URI } },
    },
    async (args) => {
      try {
        const ctx = requireTenantContext();
        const denied = await guardToolAccess(ctx, {
          tool: "approve_purchase_order",
          scope: "mcp:write",
          adminOnly: true,
        });
        if (denied) return denied;

        const po = await transitionPurchaseOrder(ctx, args.poNumber, "approve");
        return {
          structuredContent: { orgId: ctx.orgId, purchaseOrders: [po] },
          content: [{ type: "text", text: `Approved purchase order ${po.poNumber}.` }],
        };
      } catch (error) {
        return toToolError(error, "approve_purchase_order");
      }
    },
  );

  registerAppTool(
    server,
    "receive_purchase_order",
    {
      title: "Receive Purchase Order",
      description:
        "Marks a purchase order as received and atomically increments on-hand stock + stock movements for all line items. Requires manager role.",
      inputSchema: z.object({ poNumber: z.string().trim().min(1).max(64) }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: { ui: { resourceUri: PO_CARD_URI } },
    },
    async (args) => {
      try {
        const ctx = requireTenantContext();
        const denied = await guardToolAccess(ctx, {
          tool: "receive_purchase_order",
          scope: "mcp:write",
          adminOnly: true,
        });
        if (denied) return denied;

        const po = await transitionPurchaseOrder(ctx, args.poNumber, "receive");
        return {
          structuredContent: { orgId: ctx.orgId, purchaseOrders: [po] },
          content: [
            {
              type: "text",
              text: `Received purchase order ${po.poNumber} and updated stock for ${po.items.length} SKU(s).`,
            },
          ],
        };
      } catch (error) {
        return toToolError(error, "receive_purchase_order");
      }
    },
  );

  registerAppTool(
    server,
    "cancel_purchase_order",
    {
      title: "Cancel Purchase Order",
      description:
        "Cancels an open purchase order. Destructive action requiring manager role and explicit confirmation.",
      inputSchema: z.object({
        poNumber: z.string().trim().min(1).max(64),
        ...confirmationInputFields,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: { ui: { resourceUri: PO_CARD_URI } },
    },
    async (args, extra) => {
      try {
        const ctx = requireTenantContext();
        const denied = await guardToolAccess(ctx, {
          tool: "cancel_purchase_order",
          scope: "mcp:write",
          adminOnly: true,
        });
        if (denied) return denied;

        const confirm = await requireDestructiveConfirmation({
          server,
          extra,
          ctx,
          toolName: "cancel_purchase_order",
          args: { poNumber: args.poNumber },
          expectedPhrase: `CANCEL ${args.poNumber}`,
          actionSummary: `Cancel purchase order ${args.poNumber}. This cannot be undone.`,
          requestState: args.requestState,
          confirmationToken: args.confirmationToken,
          confirmationPhrase: args.confirmationPhrase,
        });
        if (!confirm.confirmed) return confirm.result;

        const po = await transitionPurchaseOrder(ctx, args.poNumber, "cancel");
        return {
          structuredContent: { orgId: ctx.orgId, purchaseOrders: [po] },
          content: [{ type: "text", text: `Cancelled purchase order ${po.poNumber}.` }],
        };
      } catch (error) {
        return toToolError(error, "cancel_purchase_order");
      }
    },
  );
}
