import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getUserState } from "../durable-objects/client.js";
import { emitOrderEvents } from "../events/emitter.js";
import { createOrderForTenant, formatCreatedOrder } from "../orders/service.js";
import { auditToolCall } from "../security/audit.js";
import { guardToolAccess } from "../security/guard.js";
import { requireTenantContext } from "../tenant/context.js";
import { logTenantEvent } from "../tenant/logger.js";
import { toolError, toToolError } from "./errors.js";

const submitDraftInputSchema = z.object({});

const submittedLineItemSchema = z.object({
  lineNumber: z.number().int(),
  productId: z.string(),
  sku: z.string(),
  productName: z.string(),
  quantity: z.number().int(),
  unitPricePkr: z.string(),
  lineTotalPkr: z.string(),
});

const submitDraftOutputSchema = z.object({
  orgId: z.string(),
  orderId: z.string(),
  orderRef: z.string(),
  orderDate: z.string(),
  status: z.enum(["pending", "confirmed"]),
  customerId: z.string(),
  customerName: z.string(),
  orderTotalPkr: z.string(),
  items: z.array(submittedLineItemSchema),
  draftCleared: z.boolean(),
});

/**
 * Registers the `submit_draft` write tool.
 *
 * The draft is cleared only after Neon confirms the order, so a failed submit
 * leaves the user's work intact. A successful submit empties the draft, which
 * also means a retried submit cannot create the same order twice.
 */
export function registerSubmitDraftTool(server: McpServer): void {
  server.registerTool(
    "submit_draft",
    {
      title: "Submit Draft Order",
      description:
        "Validate the signed-in user's draft order and save it as a real order in Neon using the same logic as create_order. Requires a customer on the draft and at least one line item. On success the draft is cleared; on a validation or database error the draft is kept so the user can fix it. Use view_draft first when the user wants to review.",
      inputSchema: submitDraftInputSchema,
      outputSchema: submitDraftOutputSchema,
      annotations: {
        title: "Submit Draft Order",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async () => {
      const ctx = requireTenantContext();
      try {
        const denied = await guardToolAccess(ctx, {
          tool: "submit_draft",
          scope: "mcp:write",
        });
        if (denied) {
          return denied;
        }

        const userState = getUserState(ctx);
        const draft = await userState.getDraft();
        if (!draft || draft.items.length === 0) {
          return toolError(
            "No draft order is open. Use add_to_draft to add line items before submit_draft.",
          );
        }
        if (!draft.customerId && !draft.customerEmail) {
          return toolError(
            "The draft has no customer yet. Call add_to_draft with customerId or customerEmail, then submit_draft again.",
          );
        }

        const outcome = await createOrderForTenant(ctx, {
          customerId: draft.customerId ?? undefined,
          customerEmail: draft.customerEmail ?? undefined,
          orderRef: draft.orderRef ?? undefined,
          orderDate: draft.orderDate ?? undefined,
          status: draft.status,
          items: draft.items,
        });
        if (!outcome.ok) {
          return toolError(`${outcome.error} The draft was kept so you can correct it.`);
        }

        await emitOrderEvents(ctx, outcome.order);
        auditToolCall({ ctx, tool: "submit_draft", outcome: "allowed" });

        // The order is already saved. If clearing the draft fails, report success
        // with a warning instead of making the model retry and risk a duplicate.
        let draftCleared = true;
        try {
          await userState.clearDraft();
        } catch (error) {
          draftCleared = false;
          logTenantEvent("warn", "draft_clear_failed_after_submit", {
            requestId: ctx.requestId,
            orgId: ctx.orgId,
            userId: ctx.userId,
            tier: ctx.tier,
            orderId: outcome.order.orderId,
            error: error instanceof Error ? error.message : "unknown",
          });
        }

        const summary = [
          formatCreatedOrder(outcome.order),
          draftCleared
            ? "The draft was cleared."
            : "The order was saved, but the draft could not be cleared. Run clear_draft before building the next order.",
        ].join("\n");

        return {
          content: [{ type: "text", text: summary }],
          structuredContent: {
            ...outcome.order,
            draftCleared,
          },
        };
      } catch (error) {
        return toToolError(error, "Unable to submit the draft right now. Retry submit_draft.");
      }
    },
  );
}
