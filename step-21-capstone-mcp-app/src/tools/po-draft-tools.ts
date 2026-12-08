import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createPurchaseOrder } from "../db/inventory-queries.js";
import { getUserState } from "../durable-objects/client.js";
import { confirmationInputFields, requireDestructiveConfirmation } from "../security/confirmation.js";
import { guardToolAccess } from "../security/guard.js";
import { requireTenantContext } from "../tenant/context.js";
import { PO_CARD_URI } from "../widgets/resources.js";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { toToolError, toolError } from "./errors.js";

const DraftSchema = z.object({
  supplierId: z.number().int().nullable(),
  notes: z.string().nullable(),
  items: z.array(z.object({ sku: z.string(), quantity: z.number().int() })),
  updatedAt: z.string(),
  expiresAt: z.string(),
});

export function registerPoDraftTools(server: McpServer): void {

  server.registerTool(
    "add_to_po_draft",
    {
      title: "Add to PO Draft",
      description:
        "Adds or merges SKU quantities into the caller's persistent per-user purchase-order draft in their Durable Object.",
      inputSchema: z.object({
        supplierId: z.number().int().positive().optional(),
        notes: z.string().trim().max(500).optional(),
        items: z
          .array(
            z.object({
              sku: z.string().trim().min(1).max(64),
              quantity: z.number().int().min(1).max(10000),
            }),
          )
          .min(1)
          .max(25),
      }),
      outputSchema: z.object({ orgId: z.string(), draft: DraftSchema }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const ctx = requireTenantContext();
        const denied = await guardToolAccess(ctx, {
          tool: "add_to_po_draft",
          scope: "mcp:write",
        });
        if (denied) return denied;

        const res = await getUserState(ctx).addToDraft(args);
        if (!res.ok) {
          return toolError(res.error);
        }
        return {
          structuredContent: { orgId: ctx.orgId, draft: res.draft },
          content: [
            {
              type: "text",
              text: `Updated PO draft (${res.draft.items.length} SKU(s), supplierId=${res.draft.supplierId ?? "unset"}).`,
            },
          ],
        };
      } catch (error) {
        return toToolError(error, "add_to_po_draft");
      }
    },
  );

  server.registerTool(
    "view_po_draft",
    {
      title: "View PO Draft",
      description: "Returns the caller's current purchase-order draft from their Durable Object.",
      inputSchema: z.object({}),
      outputSchema: z.object({ orgId: z.string(), draft: DraftSchema.nullable() }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const ctx = requireTenantContext();
        const denied = await guardToolAccess(ctx, {
          tool: "view_po_draft",
          scope: "mcp:read",
        });
        if (denied) return denied;

        const draft = await getUserState(ctx).getDraft();
        return {
          structuredContent: { orgId: ctx.orgId, draft },
          content: [
            {
              type: "text",
              text: draft
                ? `Active PO draft: supplierId=${draft.supplierId ?? "unset"}, ${draft.items.map((i) => `${i.sku}×${i.quantity}`).join(", ")}.`
                : "No active purchase-order draft.",
            },
          ],
        };
      } catch (error) {
        return toToolError(error, "view_po_draft");
      }
    },
  );

  server.registerTool(
    "clear_po_draft",
    {
      title: "Clear PO Draft",
      description: "Deletes the caller's current purchase-order draft.",
      inputSchema: z.object({}),
      outputSchema: z.object({ orgId: z.string(), cleared: z.boolean() }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const ctx = requireTenantContext();
        const denied = await guardToolAccess(ctx, {
          tool: "clear_po_draft",
          scope: "mcp:write",
        });
        if (denied) return denied;

        const cleared = await getUserState(ctx).clearDraft();
        return {
          structuredContent: { orgId: ctx.orgId, cleared },
          content: [{ type: "text", text: cleared ? "Cleared PO draft." : "No PO draft to clear." }],
        };
      } catch (error) {
        return toToolError(error, "clear_po_draft");
      }
    },
  );

  registerAppTool(
    server,
    "submit_po_draft",
    {
      title: "Submit PO Draft",
      description:
        "Submits the caller's active PO draft into Neon as a purchase order and clears the draft. Requires manager role and explicit confirmation.",
      inputSchema: z.object({
        supplierId: z.number().int().positive().optional(),
        notes: z.string().trim().max(500).optional(),
        ...confirmationInputFields,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: { resourceUri: PO_CARD_URI },
      },
    },
    async (args, extra) => {
      try {
        const ctx = requireTenantContext();
        const denied = await guardToolAccess(ctx, {
          tool: "submit_po_draft",
          scope: "mcp:write",
          adminOnly: true,
        });
        if (denied) return denied;

        const draft = await getUserState(ctx).getDraft();
        if (!draft || draft.items.length === 0) {
          return toolError("Your PO draft is empty. Add items with add_to_po_draft first.");
        }

        const supplierId = args.supplierId ?? draft.supplierId;
        if (!supplierId) {
          return toolError("A supplierId is required to submit the PO draft.");
        }

        const confirm = await requireDestructiveConfirmation({
          server,
          extra,
          ctx,
          toolName: "submit_po_draft",
          args: { supplierId, items: draft.items },
          expectedPhrase: `SUBMIT PO ${draft.items.length} ITEMS`,
          actionSummary: `Submit purchase order to supplier #${supplierId} with ${draft.items.length} SKU line(s).`,
          requestState: args.requestState,
          confirmationToken: args.confirmationToken,
          confirmationPhrase: args.confirmationPhrase,
        });
        if (!confirm.confirmed) {
          return confirm.result;
        }

        const po = await createPurchaseOrder(ctx, {
          supplierId,
          items: draft.items,
          notes: args.notes ?? draft.notes ?? undefined,
          status: "submitted",
        });
        await getUserState(ctx).clearDraft();

        return {
          structuredContent: { orgId: ctx.orgId, purchaseOrders: [po] },
          content: [
            {
              type: "text",
              text: `Submitted purchase order ${po.poNumber} to ${po.supplierName} ($${(po.totalCents / 100).toFixed(2)}).`,
            },
          ],
        };
      } catch (error) {
        return toToolError(error, "submit_po_draft");
      }
    },
  );
}
