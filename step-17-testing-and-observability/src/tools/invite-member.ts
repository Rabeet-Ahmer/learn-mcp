import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { inviteCompanyMember } from "../auth/organization.js";
import { auditToolCall } from "../security/audit.js";
import { guardToolAccess } from "../security/guard.js";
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
      const ctx = requireTenantContext();
      try {
        const denied = await guardToolAccess(ctx, {
          tool: "invite_member",
          scope: "mcp:admin",
          adminOnly: true,
        });
        if (denied) {
          return denied;
        }

        const origin = env.BETTER_AUTH_URL?.trim() || "https://learn-mcp-step-16.workers.dev";
        const invitation = await inviteCompanyMember({
          env,
          origin,
          ctx,
          email,
          role,
        });

        auditToolCall({ ctx, tool: "invite_member", outcome: "allowed" });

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
        auditToolCall({ ctx, tool: "invite_member", outcome: "error" });
        const message = error instanceof Error ? error.message : "";
        if (message.includes("already a member")) {
          return toolError(message);
        }
        return toToolError(error, "Unable to invite member right now. Retry invite_member.");
      }
    },
  );
}
