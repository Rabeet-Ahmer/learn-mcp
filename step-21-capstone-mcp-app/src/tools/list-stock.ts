import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { listStock } from "../db/inventory-queries.js";
import { guardToolAccess } from "../security/guard.js";
import { requireTenantContext } from "../tenant/context.js";
import { registerStockTableResource, STOCK_TABLE_URI } from "../widgets/resources.js";
import { toToolError } from "./errors.js";

const InputSchema = z.object({
  category: z.string().trim().max(80).optional().describe("Optional category filter"),
  lowStockOnly: z
    .boolean()
    .optional()
    .describe("When true, returns only SKUs where on_hand <= reorder_point"),
  search: z.string().trim().max(80).optional().describe("Search by SKU, name, or category"),
  limit: z.number().int().min(1).max(200).optional(),
  offset: z.number().int().min(0).optional(),
});

const OutputSchema = z.object({
  orgId: z.string(),
  total: z.number().int().nonnegative(),
  lowStockOnly: z.boolean(),
  items: z.array(
    z.object({
      id: z.number().int(),
      sku: z.string(),
      name: z.string(),
      category: z.string(),
      unitCostCents: z.number().int(),
      reorderPoint: z.number().int(),
      reorderQuantity: z.number().int(),
      onHand: z.number().int(),
      isLowStock: z.boolean(),
      preferredSupplierId: z.number().int().nullable(),
      preferredSupplierName: z.string().nullable(),
      archived: z.boolean(),
    }),
  ),
});

export function registerListStockTool(server: McpServer): void {
  registerStockTableResource(server);

  registerAppTool(
    server,
    "list_stock",
    {
      title: "List Stock Levels",
      description:
        "Lists the signed-in company's product inventory, on-hand quantities, reorder points, unit costs, and preferred suppliers. Renders the interactive Stock Table widget.",
      inputSchema: InputSchema,
      outputSchema: OutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: { resourceUri: STOCK_TABLE_URI },
      },
    },
    async (args) => {
      try {
        const ctx = requireTenantContext();
        const denied = await guardToolAccess(ctx, { tool: "list_stock", scope: "mcp:read" });
        if (denied) return denied;

        const res = await listStock(ctx, args);
        const lowCount = res.items.filter((i) => i.isLowStock).length;
        return {
          structuredContent: {
            orgId: ctx.orgId,
            total: res.total,
            lowStockOnly: Boolean(args.lowStockOnly),
            items: res.items,
          },
          content: [
            {
              type: "text",
              text: `Showing ${res.items.length} of ${res.total} SKU(s) (${lowCount} low-stock).`,
            },
          ],
        };
      } catch (error) {
        return toToolError(error, "list_stock");
      }
    },
  );
}
