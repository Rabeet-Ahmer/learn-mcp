import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { listUserCompanies, requireTenantContext } from "../tenant/context.js";
import { auditToolCall } from "../security/audit.js";
import { guardToolAccess } from "../security/guard.js";
import { toToolError } from "./errors.js";

const listMyCompaniesInputSchema = z.object({});

const companyMembershipSchema = z.object({
  orgId: z.string(),
  name: z.string(),
  slug: z.string(),
  role: z.enum(["admin", "member"]),
  tier: z.enum(["shared", "enterprise"]),
  isActiveTokenCompany: z.boolean(),
});

const listMyCompaniesOutputSchema = z.object({
  activeOrgId: z.string(),
  count: z.number().int(),
  cacheScope: z.literal("private"),
  switchInstruction: z.string(),
  companies: z.array(companyMembershipSchema),
});

const RECONNECT_INSTRUCTION =
  "OAuth tokens speak for one company for their entire lifetime. To work in another company, disconnect and reconnect this MCP server in Claude or ChatGPT and select that company during sign-in.";

/** Registers the read-only `list_my_companies` tool on a per-request `McpServer`. */
export function registerListMyCompaniesTool(server: McpServer): void {
  server.registerTool(
    "list_my_companies",
    {
      title: "List My Companies",
      description:
        "List every Stockroom company the signed-in user belongs to, showing which company is bound to the current access token. Does NOT switch companies—an access token speaks for one company for its entire lifetime, so reconnect the MCP server to switch.",
      inputSchema: listMyCompaniesInputSchema,
      outputSchema: listMyCompaniesOutputSchema,
      annotations: {
        title: "List My Companies",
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
          tool: "list_my_companies",
          scope: "mcp:read",
        });
        if (denied) {
          return denied;
        }
        const companies = await listUserCompanies(env.AUTH_DB, ctx.userId, ctx.orgId);
        auditToolCall({ ctx, tool: "list_my_companies", outcome: "allowed" });

        const summary = [
          `You belong to ${companies.length} company workspace(s). Active token company: ${ctx.orgId}.`,
          ...companies.map(
            (c) =>
              `- ${c.name} (${c.orgId}, role=${c.role}, tier=${c.tier})${c.isActiveTokenCompany ? " [ACTIVE]" : ""}`,
          ),
          "",
          RECONNECT_INSTRUCTION,
        ].join("\n");

        return {
          content: [{ type: "text", text: summary }],
          structuredContent: {
            activeOrgId: ctx.orgId,
            count: companies.length,
            cacheScope: "private" as const,
            switchInstruction: RECONNECT_INSTRUCTION,
            companies,
          },
        };
      } catch (error) {
        return toToolError(error, "Unable to list your companies right now. Retry list_my_companies.");
      }
    },
  );
}
