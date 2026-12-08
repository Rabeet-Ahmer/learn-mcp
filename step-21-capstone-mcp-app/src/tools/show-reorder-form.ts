import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { listStock, listSuppliers } from "../db/inventory-queries.js";
import { getUserState } from "../durable-objects/client.js";
import { guardToolAccess } from "../security/guard.js";
import { requireTenantContext } from "../tenant/context.js";
import { registerReorderFormResource, REORDER_FORM_URI } from "../widgets/resources.js";
import { toToolError } from "./errors.js";

const OutputSchema = z.object({
  orgId: z.string(),
  suppliers: z.array(
    z.object({
      id: z.number().int(),
      name: z.string(),
      leadTimeDays: z.number().int(),
    }),
  ),
  products: z.array(
    z.object({
      sku: z.string(),
      name: z.string(),
      onHand: z.number().int(),
      reorderPoint: z.number().int(),
      reorderQuantity: z.number().int(),
      unitCostCents: z.number().int(),
      preferredSupplierId: z.number().int().nullable(),
    }),
  ),
  draft: z
    .object({
      supplierId: z.number().int().nullable(),
      notes: z.string().nullable(),
      items: z.array(z.object({ sku: z.string(), quantity: z.number().int() })),
    })
    .nullable(),
});

export function registerShowReorderFormTool(server: McpServer): void {
  registerReorderFormResource(server);

  registerAppTool(
    server,
    "show_reorder_form",
    {
      title: "Show Reorder Form",
      description:
        "Opens the interactive Reorder & Purchase Order Form widget pre-populated with the company's suppliers, SKUs, and the caller's active PO draft.",
      inputSchema: z.object({}),
      outputSchema: OutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: { resourceUri: REORDER_FORM_URI },
      },
    },
    async () => {
      try {
        const ctx = requireTenantContext();
        const denied = await guardToolAccess(ctx, {
          tool: "show_reorder_form",
          scope: "mcp:read",
        });
        if (denied) return denied;

        const [suppliers, stock, draft] = await Promise.all([
          listSuppliers(ctx),
          listStock(ctx, { limit: 100 }),
          getUserState(ctx).getDraft().catch(() => null),
        ]);

        return {
          structuredContent: {
            orgId: ctx.orgId,
            suppliers: suppliers.map((s) => ({
              id: s.id,
              name: s.name,
              leadTimeDays: s.leadTimeDays,
            })),
            products: stock.items.map((p) => ({
              sku: p.sku,
              name: p.name,
              onHand: p.onHand,
              reorderPoint: p.reorderPoint,
              reorderQuantity: p.reorderQuantity,
              unitCostCents: p.unitCostCents,
              preferredSupplierId: p.preferredSupplierId,
            })),
            draft: draft
              ? { supplierId: draft.supplierId, notes: draft.notes, items: draft.items }
              : null,
          },
          content: [
            {
              type: "text",
              text: `Opened Reorder Form with ${suppliers.length} supplier(s) and ${stock.items.length} SKU(s).`,
            },
          ],
        };
      } catch (error) {
        return toToolError(error, "show_reorder_form");
      }
    },
  );
}
