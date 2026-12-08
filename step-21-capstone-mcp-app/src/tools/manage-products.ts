import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { archiveProduct, upsertProduct } from "../db/inventory-queries.js";
import { confirmationInputFields, requireDestructiveConfirmation } from "../security/confirmation.js";
import { guardToolAccess } from "../security/guard.js";
import { requireTenantContext } from "../tenant/context.js";
import { toToolError } from "./errors.js";

export function registerManageProductsTools(server: McpServer): void {
  server.registerTool(
    "upsert_product",
    {
      title: "Create or Update Product",
      description:
        "Creates or updates a product SKU in the signed-in company's catalog. Requires manager role.",
      inputSchema: z.object({
        sku: z.string().trim().min(1).max(64),
        name: z.string().trim().min(1).max(160),
        category: z.string().trim().min(1).max(80),
        unitCostCents: z.number().int().min(0).max(100000000),
        reorderPoint: z.number().int().min(0).max(100000),
        reorderQuantity: z.number().int().min(1).max(100000),
        preferredSupplierId: z.number().int().positive().nullable().optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const ctx = requireTenantContext();
        const denied = await guardToolAccess(ctx, {
          tool: "upsert_product",
          scope: "mcp:write",
          adminOnly: true,
        });
        if (denied) return denied;

        const product = await upsertProduct(ctx, args);
        return {
          structuredContent: { orgId: ctx.orgId, product },
          content: [
            {
              type: "text",
              text: `Saved SKU ${product.sku} (${product.name}, $${(product.unitCostCents / 100).toFixed(2)}).`,
            },
          ],
        };
      } catch (error) {
        return toToolError(error, "upsert_product");
      }
    },
  );

  server.registerTool(
    "archive_product",
    {
      title: "Archive Product",
      description:
        "Archives a product SKU from active inventory. Destructive action requiring manager role and explicit confirmation.",
      inputSchema: z.object({
        sku: z.string().trim().min(1).max(64),
        ...confirmationInputFields,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args, extra) => {
      try {
        const ctx = requireTenantContext();
        const denied = await guardToolAccess(ctx, {
          tool: "archive_product",
          scope: "mcp:write",
          adminOnly: true,
        });
        if (denied) return denied;

        const confirm = await requireDestructiveConfirmation({
          server,
          extra,
          ctx,
          toolName: "archive_product",
          args: { sku: args.sku },
          expectedPhrase: `ARCHIVE ${args.sku}`,
          actionSummary: `Archive product SKU ${args.sku} from active inventory.`,
          requestState: args.requestState,
          confirmationToken: args.confirmationToken,
          confirmationPhrase: args.confirmationPhrase,
        });
        if (!confirm.confirmed) return confirm.result;

        const res = await archiveProduct(ctx, args.sku);
        return {
          structuredContent: { orgId: ctx.orgId, ...res },
          content: [{ type: "text", text: `Archived SKU ${res.sku}.` }],
        };
      } catch (error) {
        return toToolError(error, "archive_product");
      }
    },
  );
}
