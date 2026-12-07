import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { requireTenantContext } from "../tenant/context.js";
import { getUserState } from "../durable-objects/client.js";
import { auditToolCall } from "../security/audit.js";
import { guardToolAccess } from "../security/guard.js";
import { draftItemSchema, draftStateSchema, formatDraft, type DraftState } from "./draft-schemas.js";
import { toolError, toToolError } from "./errors.js";
import { isValidIsoCalendarDate } from "./validation.js";

const addToDraftInputSchema = z.object({
  customerId: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .optional()
    .describe("Customer ID to attach to the draft. Provide customerId or customerEmail when known."),
  customerEmail: z
    .string()
    .trim()
    .email("customerEmail must be a valid email address.")
    .max(200)
    .optional()
    .describe("Customer email to attach to the draft. Used when customerId is omitted."),
  orderRef: z
    .string()
    .trim()
    .regex(
      /^[A-Za-z0-9][A-Za-z0-9_-]{2,39}$/,
      "orderRef must be 3–40 characters (letters, digits, '-' or '_').",
    )
    .optional()
    .describe("Optional order reference; generated at submit time if omitted."),
  orderDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "orderDate must use YYYY-MM-DD format.")
    .optional()
    .describe("Order date (YYYY-MM-DD). Defaults to the submit date."),
  status: z
    .enum(["pending", "confirmed"])
    .optional()
    .describe("Order status for the draft ('pending' or 'confirmed'). Keeps the current value if omitted."),
  items: z
    .array(draftItemSchema)
    .min(1, "Add at least one line item.")
    .max(25, "Add at most 25 line items in one call.")
    .describe("Line items to merge into the draft. Re-adding a SKU adds to its existing quantity."),
});

export function toDraftState(
  orgId: string,
  draft: {
    customerId: string | null;
    customerEmail: string | null;
    orderRef: string | null;
    orderDate: string | null;
    status: "pending" | "confirmed";
    items: Array<{ sku: string; quantity: number }>;
    updatedAt: string;
    expiresAt: string;
  } | null,
): DraftState {
  return {
    orgId,
    hasDraft: draft !== null,
    customerId: draft?.customerId ?? null,
    customerEmail: draft?.customerEmail ?? null,
    orderRef: draft?.orderRef ?? null,
    orderDate: draft?.orderDate ?? null,
    status: draft?.status ?? "pending",
    items: draft?.items ?? [],
    totalQuantity: (draft?.items ?? []).reduce((sum, item) => sum + item.quantity, 0),
    updatedAt: draft?.updatedAt ?? null,
    expiresAt: draft?.expiresAt ?? null,
    cacheScope: "private",
  };
}

/** Registers the `add_to_draft` write tool. Draft state lives in the user's Durable Object. */
export function registerAddToDraftTool(server: McpServer): void {
  server.registerTool(
    "add_to_draft",
    {
      title: "Add to Draft Order",
      description:
        "Add or merge line items into the signed-in user's draft order, which is kept in their own Durable Object and survives between messages. Repeating a SKU adds to its quantity. Supply the customer, order date, reference, or status when you know them; omitted header fields keep their current values. This does not create an order in Neon. Review with view_draft and save with submit_draft.",
      inputSchema: addToDraftInputSchema,
      outputSchema: draftStateSchema,
      annotations: {
        title: "Add to Draft Order",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ customerId, customerEmail, orderRef, orderDate, status, items }) => {
      const ctx = requireTenantContext();
      try {
        const denied = await guardToolAccess(ctx, {
          tool: "add_to_draft",
          scope: "mcp:write",
        });
        if (denied) {
          return denied;
        }

        if (orderDate && !isValidIsoCalendarDate(orderDate)) {
          return toolError(
            `Invalid orderDate "${orderDate}". Provide a valid YYYY-MM-DD calendar date.`,
          );
        }

        const result = await getUserState(ctx).addToDraft({
          customerId,
          customerEmail,
          orderRef,
          orderDate,
          status,
          items,
        });
        if (!result.ok) {
          return toolError(result.error);
        }

        const state = toDraftState(ctx.orgId, result.draft);
        return {
          content: [{ type: "text", text: formatDraft(result.draft) }],
          structuredContent: state,
        };
      } catch (error) {
        return toToolError(error, "Unable to update the draft right now. Retry add_to_draft.");
      }
    },
  );
}
