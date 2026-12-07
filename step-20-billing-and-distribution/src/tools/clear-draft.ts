import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { checkCompanyPlanAndUsage } from "../billing/guard.js";
import { checkWriteRateLimit, getUserState } from "../durable-objects/client.js";
import { auditToolCall } from "../security/audit.js";
import {
  confirmationInputFields,
  confirmationOutputSchema,
  requireDestructiveConfirmation,
} from "../security/confirmation.js";
import { checkToolScope } from "../security/scopes.js";
import { requireTenantContext } from "../tenant/context.js";
import { toolError, toToolError } from "./errors.js";

const clearDraftInputSchema = z.object({
  ...confirmationInputFields,
});

const clearDraftOutputSchema = z.union([
  z.object({
    orgId: z.string(),
    cleared: z.boolean(),
    message: z.string(),
  }),
  confirmationOutputSchema,
]);

/** Registers the `clear_draft` write tool. It only removes the draft, never a saved order. */
export function registerClearDraftTool(server: McpServer): void {
  server.registerTool(
    "clear_draft",
    {
      title: "Clear Draft Order",
      description:
        "Discard the signed-in user's current draft order from their Durable Object. This only removes unsaved draft state; orders already created in Neon are never changed. Ask the user before discarding work they may want to keep.",
      inputSchema: clearDraftInputSchema,
      outputSchema: clearDraftOutputSchema,
      annotations: {
        title: "Clear Draft Order",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ requestState, confirmationToken, confirmationPhrase }, extra) => {
      const ctx = requireTenantContext();
      try {
        const scopeError = checkToolScope(ctx, "mcp:write");
        if (scopeError) {
          auditToolCall({ ctx, tool: "clear_draft", outcome: "denied", reason: "missing_scope" });
          return toolError(scopeError);
        }

        const limited = await checkWriteRateLimit(ctx);
        if (limited) {
          auditToolCall({ ctx, tool: "clear_draft", outcome: "rate_limited" });
          return toolError(limited);
        }

        const planDenied = await checkCompanyPlanAndUsage(ctx, { tool: "clear_draft" });
        if (planDenied) {
          return planDenied;
        }

        const confirmation = await requireDestructiveConfirmation({
          server,
          extra,
          ctx,
          toolName: "clear_draft",
          args: {},
          expectedPhrase: "CLEAR",
          actionSummary: "This will permanently discard your unsaved draft order.",
          requestState,
          confirmationToken,
          confirmationPhrase,
        });
        if (!confirmation.confirmed) {
          auditToolCall({ ctx, tool: "clear_draft", outcome: confirmation.status });
          return confirmation.result;
        }

        const userState = getUserState(ctx);
        const existing = await userState.getDraft();
        await userState.clearDraft();

        const message =
          existing === null
            ? "There was no draft order to clear."
            : "Draft order cleared. No saved order was changed.";

        auditToolCall({ ctx, tool: "clear_draft", outcome: "allowed" });

        return {
          content: [{ type: "text", text: message }],
          structuredContent: {
            orgId: ctx.orgId,
            cleared: existing !== null,
            message,
          },
        };
      } catch (error) {
        auditToolCall({ ctx, tool: "clear_draft", outcome: "error" });
        return toToolError(error, "Unable to clear the draft right now. Retry clear_draft.");
      }
    },
  );
}
