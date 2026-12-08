import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { guardToolAccess } from "../security/guard.js";
import { updateCompanySettings } from "../settings/store.js";
import { requireTenantContext } from "../tenant/context.js";
import { toToolError } from "./errors.js";

const InputSchema = z.object({
  currency: z
    .string()
    .regex(/^[A-Za-z]{3}$/)
    .optional()
    .describe("3-letter ISO currency code (e.g. USD, EUR, PKR)"),
  defaultLowStockThreshold: z
    .number()
    .int()
    .min(0)
    .max(100000)
    .optional()
    .describe("Default low-stock threshold when creating new SKUs"),
  requireManagerApprovalCents: z
    .number()
    .int()
    .min(0)
    .max(100000000)
    .optional()
    .describe("Purchase order total in cents above which manager approval is required"),
});

const OutputSchema = z.object({
  orgId: z.string(),
  currency: z.string(),
  defaultLowStockThreshold: z.number().int(),
  requireManagerApprovalCents: z.number().int(),
  updatedAt: z.string().nullable(),
  source: z.enum(["neon", "default"]),
});

export function registerUpdateCompanySettingsTool(server: McpServer): void {
  server.registerTool(
    "update_company_settings",
    {
      title: "Update Company Settings",
      description:
        "Updates the signed-in company's inventory defaults (currency, default low-stock threshold, manager PO approval threshold). Requires manager (admin) role.",
      inputSchema: InputSchema,
      outputSchema: OutputSchema,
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
          tool: "update_company_settings",
          scope: "mcp:admin",
          adminOnly: true,
        });
        if (denied) return denied;

        const updated = await updateCompanySettings(ctx, args);
        return {
          structuredContent: { ...updated },
          content: [
            {
              type: "text",
              text: `Updated company settings: currency=${updated.currency}, low-stock threshold=${updated.defaultLowStockThreshold}, manager approval >= $${(updated.requireManagerApprovalCents / 100).toFixed(2)}.`,
            },
          ],
        };
      } catch (error) {
        return toToolError(error, "update_company_settings");
      }
    },
  );
}
