import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { listCompanyMembers, requireVerifiedAuthContext } from "../auth/context.js";
import { auditToolCall } from "../security/audit.js";
import { guardToolAccess } from "../security/guard.js";
import { toolError, toToolError } from "./errors.js";

const listCompanyMembersInputSchema = z.object({});

const companyMemberSchema = z.object({
  userId: z.string().describe("User ID of the company member."),
  name: z.string().describe("Display name of the company member."),
  email: z.string().describe("Email address of the company member."),
  role: z.enum(["admin", "member"]).describe("Current role inside the company."),
  joinedAt: z.string().describe("Timestamp when the user joined the company."),
});

const listCompanyMembersOutputSchema = z.object({
  orgId: z.string().describe("Verified company (organization) ID from the caller's token."),
  count: z.number().int().describe("Number of members in the company."),
  members: z.array(companyMemberSchema).describe("Members belonging to the caller's company."),
});

/** Registers the admin-only `list_company_members` tool on a per-request `McpServer` instance. */
export function registerListCompanyMembersTool(server: McpServer): void {
  server.registerTool(
    "list_company_members",
    {
      title: "List Company Members",
      description:
        "List all users and their roles in the signed-in user's active company. Admin-only: returns a 403 Forbidden error if called by a regular member.",
      inputSchema: listCompanyMembersInputSchema,
      outputSchema: listCompanyMembersOutputSchema,
      annotations: {
        title: "List Company Members",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const ctx = requireVerifiedAuthContext();
      try {
        const denied = await guardToolAccess(ctx, {
          tool: "list_company_members",
          scope: "mcp:admin",
          adminOnly: true,
          rateLimit: "read",
        });
        if (denied) {
          return denied;
        }
        const { orgId } = ctx;

        const members = await listCompanyMembers(env.AUTH_DB, orgId);
        auditToolCall({ ctx, tool: "list_company_members", outcome: "allowed" });
        const summary =
          members.length === 0
            ? "No members found in this company."
            : `Found ${members.length} member(s) in company ${orgId}:\n${members
                .map((m) => `- ${m.name} <${m.email}> (${m.role})`)
                .join("\n")}`;

        return {
          content: [{ type: "text", text: summary }],
          structuredContent: {
            orgId,
            count: members.length,
            members,
          },
        };
      } catch (error) {
        return toToolError(error, "Unable to list company members right now. Retry list_company_members.");
      }
    },
  );
}
