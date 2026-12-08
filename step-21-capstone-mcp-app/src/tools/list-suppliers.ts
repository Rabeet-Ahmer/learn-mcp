import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { listSuppliers } from "../db/inventory-queries.js";
import { guardToolAccess } from "../security/guard.js";
import { requireTenantContext } from "../tenant/context.js";
import { toToolError } from "./errors.js";

const OutputSchema = z.object({
  orgId: z.string(),
  suppliers: z.array(
    z.object({
      id: z.number().int(),
      name: z.string(),
      contactEmail: z.string(),
      leadTimeDays: z.number().int(),
      paymentTerms: z.string(),
      notes: z.string(),
    }),
  ),
});

export function registerListSuppliersTool(server: McpServer): void {
  server.registerTool(
    "list_suppliers",
    {
      title: "List Suppliers",
      description: "Lists all suppliers, lead times, and payment terms for the signed-in company.",
      inputSchema: z.object({}),
      outputSchema: OutputSchema,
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
        const denied = await guardToolAccess(ctx, { tool: "list_suppliers", scope: "mcp:read" });
        if (denied) return denied;

        const suppliers = await listSuppliers(ctx);
        return {
          structuredContent: { orgId: ctx.orgId, suppliers },
          content: [
            {
              type: "text",
              text:
                suppliers.length === 0
                  ? "No suppliers found for this company."
                  : suppliers
                      .map((s) => `#${s.id} ${s.name} (${s.leadTimeDays}d lead, ${s.paymentTerms})`)
                      .join("\n"),
            },
          ],
        };
      } catch (error) {
        return toToolError(error, "list_suppliers");
      }
    },
  );
}
