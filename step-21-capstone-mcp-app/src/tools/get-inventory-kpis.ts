import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getInventoryKpis } from "../db/inventory-queries.js";
import { getUserState } from "../durable-objects/client.js";
import { guardToolAccess } from "../security/guard.js";
import { requireTenantContext } from "../tenant/context.js";
import { KPI_DASHBOARD_URI, registerKpiDashboardResource } from "../widgets/resources.js";
import { toToolError } from "./errors.js";

const OutputSchema = z.object({
  orgId: z.string(),
  totalSkus: z.number().int().nonnegative(),
  lowStockCount: z.number().int().nonnegative(),
  outOfStockCount: z.number().int().nonnegative(),
  totalOnHandUnits: z.number().int().nonnegative(),
  totalInventoryValueCents: z.number().int().nonnegative(),
  openPoCount: z.number().int().nonnegative(),
  openPoValueCents: z.number().int().nonnegative(),
  draftItemCount: z.number().int().nonnegative(),
  byCategory: z.array(
    z.object({
      category: z.string(),
      skuCount: z.number().int(),
      totalUnits: z.number().int(),
      valueCents: z.number().int(),
      lowStockCount: z.number().int(),
    }),
  ),
});

export function registerGetInventoryKpisTool(server: McpServer): void {
  registerKpiDashboardResource(server);

  registerAppTool(
    server,
    "get_inventory_kpis",
    {
      title: "Get Inventory KPIs",
      description:
        "Returns headline inventory KPIs (total SKUs, low-stock & out-of-stock counts, total inventory value, open purchase orders, and category breakdown) and renders the Inventory KPI Dashboard widget.",
      inputSchema: z.object({}),
      outputSchema: OutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: { resourceUri: KPI_DASHBOARD_URI },
      },
    },
    async () => {
      try {
        const ctx = requireTenantContext();
        const denied = await guardToolAccess(ctx, {
          tool: "get_inventory_kpis",
          scope: "mcp:read",
        });
        if (denied) return denied;

        const [kpis, draft] = await Promise.all([
          getInventoryKpis(ctx),
          getUserState(ctx).getDraft().catch(() => null),
        ]);

        const draftItemCount = draft?.items.length ?? 0;
        return {
          structuredContent: {
            orgId: ctx.orgId,
            ...kpis,
            draftItemCount,
          },
          content: [
            {
              type: "text",
              text: `Inventory KPIs: ${kpis.totalSkus} SKUs, ${kpis.lowStockCount} low-stock (${kpis.outOfStockCount} out of stock), $${(kpis.totalInventoryValueCents / 100).toFixed(2)} total value, ${kpis.openPoCount} open PO(s), ${draftItemCount} item(s) in your PO draft.`,
            },
          ],
        };
      } catch (error) {
        return toToolError(error, "get_inventory_kpis");
      }
    },
  );
}
