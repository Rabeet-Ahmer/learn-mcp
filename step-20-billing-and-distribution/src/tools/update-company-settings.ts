import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { updateCompanySettings } from "../settings/store.js";
import { auditToolCall } from "../security/audit.js";
import { guardToolAccess } from "../security/guard.js";
import { requireTenantContext } from "../tenant/context.js";
import { toolError, toToolError } from "./errors.js";

const updateCompanySettingsInputSchema = z.object({
  currency: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{3}$/, "currency must be a 3-letter ISO currency code such as PKR, USD, or GBP.")
    .optional()
    .describe("3-letter ISO currency code (e.g. 'PKR', 'USD', 'GBP')."),
  fiscalYearStart: z
    .number()
    .int("fiscalYearStart must be an integer month between 1 and 12.")
    .min(1, "fiscalYearStart must be between 1 (January) and 12 (December).")
    .max(12, "fiscalYearStart must be between 1 (January) and 12 (December).")
    .optional()
    .describe("Fiscal year starting month (1–12, e.g. 7 for July)."),
  salesThreshold: z
    .number()
    .min(0, "salesThreshold cannot be negative.")
    .max(1_000_000_000, "salesThreshold exceeds maximum allowed value.")
    .optional()
    .describe("Numeric high-value order / sales alert threshold in the company's currency (pass as a JSON number, e.g. 500000)."),
});

const updateCompanySettingsOutputSchema = z.object({
  orgId: z.string(),
  currency: z.string(),
  fiscalYearStart: z.number().int(),
  salesThreshold: z.string(),
  updatedAt: z.string().nullable(),
  updatedBy: z.string().nullable(),
  source: z.enum(["kv_cache", "neon", "default"]),
  cacheScope: z.literal("private"),
});

/** Registers the admin-only `update_company_settings` tool on a per-request `McpServer`. */
export function registerUpdateCompanySettingsTool(server: McpServer): void {
  server.registerTool(
    "update_company_settings",
    {
      title: "Update Company Settings",
      description:
        "Update the signed-in user's active company settings (currency, fiscalYearStart, salesThreshold) in Neon and clear the Workers KV settings cache. Admin-only: returns a 403 Forbidden error if called by a regular member.",
      inputSchema: updateCompanySettingsInputSchema,
      outputSchema: updateCompanySettingsOutputSchema,
      annotations: {
        title: "Update Company Settings",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ currency, fiscalYearStart, salesThreshold }) => {
      const ctx = requireTenantContext();
      try {
        const denied = await guardToolAccess(ctx, {
          tool: "update_company_settings",
          scope: "mcp:admin",
          adminOnly: true,
        });
        if (denied) {
          return denied;
        }

        if (
          currency === undefined &&
          fiscalYearStart === undefined &&
          salesThreshold === undefined
        ) {
          return toolError(
            "Provide at least one setting to update: currency, fiscalYearStart, or salesThreshold.",
          );
        }

        const updated = await updateCompanySettings(ctx, {
          currency,
          fiscalYearStart,
          salesThreshold,
        });

        const summary = [
          `Updated settings for company ${updated.orgId} (KV cache cleared):`,
          `- Currency: ${updated.currency}`,
          `- Fiscal year start month: ${updated.fiscalYearStart}`,
          `- Sales threshold: ${updated.salesThreshold} ${updated.currency}`,
        ].join("\n");

        auditToolCall({ ctx, tool: "update_company_settings", outcome: "allowed" });

        return {
          content: [{ type: "text", text: summary }],
          structuredContent: {
            ...updated,
          },
        };
      } catch (error) {
        return toToolError(
          error,
          "Unable to update company settings right now. Retry update_company_settings.",
        );
      }
    },
  );
}
