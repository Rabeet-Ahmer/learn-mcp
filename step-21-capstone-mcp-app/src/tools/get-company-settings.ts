import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { guardToolAccess } from "../security/guard.js";
import { getCompanySettings } from "../settings/store.js";
import { requireTenantContext } from "../tenant/context.js";
import { toToolError } from "./errors.js";

const OutputSchema = z.object({
  orgId: z.string(),
  currency: z.string(),
  defaultLowStockThreshold: z.number().int(),
  requireManagerApprovalCents: z.number().int(),
  updatedAt: z.string().nullable(),
  source: z.enum(["neon", "default"]),
});

export function registerGetCompanySettingsTool(server: McpServer): void {
  server.registerTool(
    "get_company_settings",
    {
      title: "Get Company Settings",
      description:
        "Returns the signed-in company's inventory defaults: currency, default low-stock threshold, and manager PO approval threshold in cents.",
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
        const denied = await guardToolAccess(ctx, {
          tool: "get_company_settings",
          scope: "mcp:read",
        });
        if (denied) return denied;

        const settings = await getCompanySettings(ctx);
        return {
          structuredContent: { ...settings },
          content: [
            {
              type: "text",
              text: `Company settings (${settings.source}): currency=${settings.currency}, low-stock threshold=${settings.defaultLowStockThreshold}, manager approval >= $${(settings.requireManagerApprovalCents / 100).toFixed(2)}.`,
            },
          ],
        };
      } catch (error) {
        return toToolError(error, "get_company_settings");
      }
    },
  );
}
