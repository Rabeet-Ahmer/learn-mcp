import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { checkWriteRateLimit, getUserState } from "../durable-objects/client.js";
import { requireTenantContext } from "../tenant/context.js";
import { toolError, toToolError } from "./errors.js";

const clearDraftInputSchema = z.object({});

const clearDraftOutputSchema = z.object({
  orgId: z.string(),
  cleared: z.boolean(),
  message: z.string(),
});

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
    async () => {
      try {
        const ctx = requireTenantContext();

        const limited = await checkWriteRateLimit(ctx);
        if (limited) {
          return toolError(limited);
        }

        const userState = getUserState(ctx);
        const existing = await userState.getDraft();
        await userState.clearDraft();

        const message =
          existing === null
            ? "There was no draft order to clear."
            : "Draft order cleared. No saved order was changed.";

        return {
          content: [{ type: "text", text: message }],
          structuredContent: {
            orgId: ctx.orgId,
            cleared: existing !== null,
            message,
          },
        };
      } catch (error) {
        return toToolError(error, "Unable to clear the draft right now. Retry clear_draft.");
      }
    },
  );
}
