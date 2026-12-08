import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { removeCompanyMember } from "../auth/organization.js";
import { checkCompanyPlanAndUsage } from "../billing/guard.js";
import { checkWriteRateLimit } from "../durable-objects/client.js";
import { auditToolCall } from "../security/audit.js";
import {
  confirmationInputFields,
  confirmationOutputSchema,
  requireDestructiveConfirmation,
} from "../security/confirmation.js";
import { checkToolScope } from "../security/scopes.js";
import { requireTenantContext } from "../tenant/context.js";
import { toolError, toToolError } from "./errors.js";

const removeMemberInputSchema = z.object({
  memberEmail: z
    .string()
    .trim()
    .email("memberEmail must be a valid email address.")
    .max(200)
    .optional()
    .describe("Email address (must contain '@') of the member to remove. Omit when removing by memberId."),
  memberId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .optional()
    .describe("User ID to remove (e.g. 'usr_former_staff'). Use memberId whenever a user ID (not an email) is given."),
  ...confirmationInputFields,
});

const removeMemberOutputSchema = z.union([
  z.object({
    orgId: z.string(),
    removedUserId: z.string(),
    removedEmail: z.string(),
    removedRole: z.enum(["admin", "member"]),
  }),
  confirmationOutputSchema,
]);

/** Registers the admin-only, destructive `remove_member` tool on a per-request `McpServer`. */
export function registerRemoveMemberTool(server: McpServer): void {
  server.registerTool(
    "remove_member",
    {
      title: "Remove Company Member",
      description:
        "Remove a member from the signed-in admin's active company and revoke their active tokens for that company so they lose access on the very next request. Admin-only: returns a 403 Forbidden error if called by a regular member.",
      inputSchema: removeMemberInputSchema,
      outputSchema: removeMemberOutputSchema,
      annotations: {
        title: "Remove Company Member",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ memberEmail, memberId, requestState, confirmationToken, confirmationPhrase }, extra) => {
      const ctx = requireTenantContext();
      try {
        const scopeError = checkToolScope(ctx, "mcp:admin");
        if (scopeError) {
          auditToolCall({ ctx, tool: "remove_member", outcome: "denied", reason: "missing_scope" });
          return toolError(scopeError);
        }

        const limited = await checkWriteRateLimit(ctx);
        if (limited) {
          auditToolCall({ ctx, tool: "remove_member", outcome: "rate_limited" });
          return toolError(limited);
        }

        if (ctx.role !== "admin") {
          auditToolCall({ ctx, tool: "remove_member", outcome: "denied", reason: "not_admin" });
          return toolError(
            "Forbidden (403): Only company admins can call remove_member. Your current role in this company is 'member'.",
          );
        }

        const planDenied = await checkCompanyPlanAndUsage(ctx, { tool: "remove_member" });
        if (planDenied) {
          return planDenied;
        }

        if (!memberEmail && !memberId) {
          return toolError("Provide memberEmail or memberId to identify who to remove.");
        }

        const targetLabel = memberEmail ?? memberId!;
        const confirmation = await requireDestructiveConfirmation({
          server,
          extra,
          ctx,
          toolName: "remove_member",
          args: { memberEmail: memberEmail ?? null, memberId: memberId ?? null },
          expectedPhrase: targetLabel,
          actionSummary: `This will permanently remove ${targetLabel} from company ${ctx.orgId} and revoke their active tokens.`,
          requestState,
          confirmationToken,
          confirmationPhrase,
        });
        if (!confirmation.confirmed) {
          auditToolCall({ ctx, tool: "remove_member", outcome: confirmation.status });
          return confirmation.result;
        }

        const origin = env.BETTER_AUTH_URL?.trim() || "https://learn-mcp-step-16.workers.dev";
        const removed = await removeCompanyMember({
          env,
          origin,
          ctx,
          memberEmail,
          memberUserId: memberId,
        });

        auditToolCall({ ctx, tool: "remove_member", outcome: "allowed" });

        return {
          content: [
            {
              type: "text",
              text: `Removed ${removed.removedEmail} (${removed.removedRole}) from company ${removed.orgId}. Their access tokens for this company are revoked and the next request will be denied.`,
            },
          ],
          structuredContent: {
            ...removed,
          },
        };
      } catch (error) {
        auditToolCall({ ctx, tool: "remove_member", outcome: "error" });
        const message = error instanceof Error ? error.message : "";
        if (
          message.includes("not found in this company") ||
          message.includes("last admin")
        ) {
          return toolError(message);
        }
        return toToolError(error, "Unable to remove member right now. Retry remove_member.");
      }
    },
  );
}
