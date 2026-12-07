import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { inviteCompanyMember } from "../auth/organization.js";
import { checkWriteRateLimit } from "../durable-objects/client.js";
import { requireTenantContext } from "../tenant/context.js";
import { toolError, toToolError } from "./errors.js";

const inviteMemberInputSchema = z.object({
  email: z
    .string()
    .trim()
    .email("email must be a valid email address.")
    .max(200)
    .describe("Email address of the colleague to invite into the caller's company."),
  role: z
    .enum(["member", "admin"])
    .default("member")
    .describe("Role assigned when the invitation is accepted ('member' or 'admin', default 'member')."),
});

const inviteMemberOutputSchema = z.object({
  invitationId: z.string(),
  orgId: z.string(),
  email: z.string(),
  role: z.enum(["admin", "member"]),
  status: z.string(),
  expiresAt: z.string(),
});

/** Registers the admin-only `invite_member` tool on a per-request `McpServer`. */
export function registerInviteMemberTool(server: McpServer): void {
  server.registerTool(
    "invite_member",
    {
      title: "Invite Company Member",
      description:
        "Create a company invitation for a colleague's email address in the signed-in admin's active company using Better Auth's organization plugin. Admin-only: returns a 403 Forbidden error if called by a regular member.",
      inputSchema: inviteMemberInputSchema,
      outputSchema: inviteMemberOutputSchema,
      annotations: {
        title: "Invite Company Member",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ email, role }) => {
      try {
        const ctx = requireTenantContext();

        const limited = await checkWriteRateLimit(ctx);
        if (limited) {
          return toolError(limited);
        }

        if (ctx.role !== "admin") {
          return toolError(
            "Forbidden (403): Only company admins can call invite_member. Your current role in this company is 'member'.",
          );
        }

        const origin = env.BETTER_AUTH_URL?.trim() || "https://learn-mcp-step-07.workers.dev";
        const invitation = await inviteCompanyMember({
          env,
          origin,
          ctx,
          email,
          role,
        });

        return {
          content: [
            {
              type: "text",
              text: `Created ${invitation.status} invitation ${invitation.invitationId} for ${invitation.email} (role=${invitation.role}) in company ${invitation.orgId}. Expires ${invitation.expiresAt}.`,
            },
          ],
          structuredContent: {
            ...invitation,
          },
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        if (message.includes("already a member")) {
          return toolError(message);
        }
        return toToolError(error, "Unable to invite member right now. Retry invite_member.");
      }
    },
  );
}
