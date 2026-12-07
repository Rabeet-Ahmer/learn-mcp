import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getCompanySettings } from "../settings/store.js";
import { auditToolCall } from "../security/audit.js";
import { guardToolAccess } from "../security/guard.js";
import { requireTenantContext } from "../tenant/context.js";
import { toToolError } from "./errors.js";

const getCompanySettingsInputSchema = z.object({});

const getCompanySettingsOutputSchema = z.object({
  orgId: z.string(),
  currency: z.string(),
  fiscalYearStart: z.number().int(),
  salesThreshold: z.string(),
  updatedAt: z.string().nullable(),
  updatedBy: z.string().nullable(),
  source: z.enum(["kv_cache", "neon", "default"]),
  cacheScope: z.literal("private"),
});

/** Registers the read-only `get_company_settings` tool on a per-request `McpServer`. */
export function registerGetCompanySettingsTool(server: McpServer): void {
  server.registerTool(
    "get_company_settings",
    {
      title: "Get Company Settings",
      description:
        "Read the signed-in user's active company settings (currency, fiscal year start month, and sales threshold). Reads from Workers KV under a company-scoped private key and falls back to Neon under row-level security. Use update_company_settings (admin only) to change values.",
      inputSchema: getCompanySettingsInputSchema,
      outputSchema: getCompanySettingsOutputSchema,
      annotations: {
        title: "Get Company Settings",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const ctx = requireTenantContext();
      try {
        const denied = await guardToolAccess(ctx, {
          tool: "get_company_settings",
          scope: "mcp:read",
        });
        if (denied) {
          return denied;
        }
        const settings = await getCompanySettings(ctx);
        auditToolCall({ ctx, tool: "get_company_settings", outcome: "allowed" });

        const summary = [
          `Company settings for ${settings.orgId} (source=${settings.source}, cacheScope=${settings.cacheScope}):`,
          `- Currency: ${settings.currency}`,
          `- Fiscal year start month: ${settings.fiscalYearStart}`,
          `- Sales threshold: ${settings.salesThreshold} ${settings.currency}`,
        ].join("\n");

        return {
          content: [{ type: "text", text: summary }],
          structuredContent: {
            ...settings,
          },
        };
      } catch (error) {
        return toToolError(error, "Unable to read company settings right now. Retry get_company_settings.");
      }
    },
  );
}
