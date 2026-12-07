import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { requireTenantContext } from "../tenant/context.js";

const salesBriefArgsSchema = z.object({
  focus: z
    .enum(["overview", "top_products", "customers"])
    .optional()
    .describe("Optional focus area for the sales briefing (never accepts org_id or user_id)."),
});

/** Registers the tenant-scoped `company_sales_brief` MCP prompt on a per-request `McpServer`. */
export function registerSalesBriefPrompt(server: McpServer): void {
  server.registerPrompt(
    "company_sales_brief",
    {
      title: "Company Sales Brief",
      description:
        "Generate a sales briefing prompt strictly scoped to the signed-in user's active company and role.",
      argsSchema: salesBriefArgsSchema,
    },
    ({ focus }) => {
      const ctx = requireTenantContext();
      const focusArea = focus ?? "overview";

      const lines = [
        `Prepare a concise sales briefing for company "${ctx.orgId}" (caller role: ${ctx.role}, focus: ${focusArea}).`,
        "",
        "Steps:",
        "1. Call `get_company_settings` to check the company's currency, fiscal year start month, and sales threshold.",
        "2. Call `get_sales_summary` (grouped by month or product) and `list_orders` for recent orders within this company only.",
        "3. Highlight orders above the company's sales threshold and summarize revenue in the company's configured currency.",
      ];

      if (ctx.role === "admin") {
        lines.push(
          "4. As a company admin, you may also inspect team membership with `list_company_members` if ownership follow-up is needed.",
        );
      }

      return {
        _meta: { cacheScope: "private" },
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: lines.join("\n"),
            },
          },
        ],
      };
    },
  );
}
