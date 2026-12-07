import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { getUserState } from "../durable-objects/client.js";
import { auditToolCall } from "../security/audit.js";
import { guardToolAccess } from "../security/guard.js";
import { requireTenantContext } from "../tenant/context.js";
import { ORDER_FORM_URI } from "../widgets/resources.js";
import { toDraftState } from "./add-to-draft.js";
import { draftStateSchema, formatDraft } from "./draft-schemas.js";
import { toToolError } from "./errors.js";

const viewDraftInputSchema = z.object({});

/** Registers the read-only `view_draft` tool. Reading never consumes a rate-limit token. */
export function registerViewDraftTool(server: McpServer): void {
  registerAppTool(
    server,
    "view_draft",
    {
      title: "View Draft Order",
      description:
        "Show the signed-in user's current draft order in an interactive OrderForm widget (pre-filled with customer, date, status, and line items so it can be reviewed or submitted). The draft is stored in that user's Durable Object and expires after 24 hours untouched. This is read-only and never creates an order.",
      inputSchema: viewDraftInputSchema,
      outputSchema: draftStateSchema,
      annotations: {
        title: "View Draft Order",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: ORDER_FORM_URI,
        },
      },
    },
    async () => {
      const ctx = requireTenantContext();
      try {
        const denied = await guardToolAccess(ctx, {
          tool: "view_draft",
          scope: "mcp:read",
          rateLimit: "read",
        });
        if (denied) {
          return denied;
        }
        const draft = await getUserState(ctx).getDraft();
        const state = toDraftState(ctx.orgId, draft);
        auditToolCall({ ctx, tool: "view_draft", outcome: "allowed" });

        return {
          content: [
            {
              type: "text",
              text:
                draft === null
                  ? "No draft order is open for this user. Use add_to_draft to start one."
                  : formatDraft(draft),
            },
          ],
          structuredContent: state,
        };
      } catch (error) {
        return toToolError(error, "Unable to read the draft right now. Retry view_draft.");
      }
    },
  );
}
