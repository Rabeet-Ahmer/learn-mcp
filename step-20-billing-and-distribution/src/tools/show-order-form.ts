import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { requireVerifiedAuthContext } from "../auth/context.js";
import { auditToolCall } from "../security/audit.js";
import { guardToolAccess } from "../security/guard.js";
import { ORDER_FORM_URI } from "../widgets/resources.js";
import { toToolError } from "./errors.js";

const showOrderFormInputSchema = z.object({});

const showOrderFormOutputSchema = z.object({
  orgId: z.string(),
});

/**
 * Registers the read-only `show_order_form` tool.
 *
 * The form widget is attached to `create_order`, but that tool validates its
 * arguments first, so a blank form request fails before any UI is returned.
 * This separate no-argument tool lets the model open the empty form, and the
 * form's submit button then calls `create_order` with the collected values.
 */
export function registerShowOrderFormTool(server: McpServer): void {
  // `create_order` already registers ORDER_FORM_URI; registering it twice would
  // throw a duplicate-resource error and break every request.
  registerAppTool(
    server,
    "show_order_form",
    {
      title: "Show Order Form",
      description:
        "Open a blank interactive order-entry form widget without creating anything. Use this when the user asks to open, show, or pull up the order form so they can fill it in themselves. Do not use create_order for this, because create_order needs complete arguments and will be called by the form when the user submits it.",
      inputSchema: showOrderFormInputSchema,
      outputSchema: showOrderFormOutputSchema,
      annotations: {
        title: "Show Order Form",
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
      try {
        // Re-check membership on every call, even though this tool only opens UI.
        // The form's later create_order call re-checks the tenant before writing.
        const ctx = requireVerifiedAuthContext();
        const denied = await guardToolAccess(ctx, {
          tool: "show_order_form",
          scope: "mcp:read",
        });
        if (denied) {
          return denied;
        }
        auditToolCall({ ctx, tool: "show_order_form", outcome: "allowed" });
        return {
          content: [
            {
              type: "text",
              text: `Order form opened for company ${ctx.orgId}. Fill in the customer, date, status, and line items, then submit to create the order.`,
            },
          ],
          structuredContent: { orgId: ctx.orgId },
        };
      } catch (error) {
        return toToolError(error, "Unable to open the order form right now. Retry show_order_form.");
      }
    },
  );
}
