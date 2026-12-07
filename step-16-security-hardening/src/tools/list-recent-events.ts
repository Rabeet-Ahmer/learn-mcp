import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getCompanyEventState } from "../durable-objects/client.js";
import { buildEventReactionFlow } from "../events/flows.js";
import { requireTenantContext } from "../tenant/context.js";
import { auditToolCall } from "../security/audit.js";
import { checkToolScope } from "../security/scopes.js";
import { UNTRUSTED_DATA_NOTICE, wrapUntrustedData } from "../security/untrusted.js";
import { toolError, toToolError } from "./errors.js";

const listRecentEventsInputSchema = z.object({
  eventName: z
    .enum(["order.created", "sales.threshold_reached"])
    .optional()
    .describe("Optional filter for a specific event type."),
  limit: z
    .number()
    .int("limit must be an integer.")
    .min(1, "limit must be at least 1.")
    .max(50, "limit must be 50 or fewer.")
    .default(10)
    .describe("Maximum number of recent events to return (1–50, default 10)."),
});

const listRecentEventsOutputSchema = z.object({
  orgId: z.string(),
  count: z.number().int(),
  events: z.array(
    z.object({
      seq: z.number().int(),
      eventId: z.string(),
      name: z.enum(["order.created", "sales.threshold_reached"]),
      timestamp: z.string(),
      orgId: z.string(),
      data: z.record(z.string(), z.unknown()),
      deliveredAt: z.string(),
      subscriptionId: z.string().nullable(),
      recommendedFlow: z.object({
        eventName: z.enum(["order.created", "sales.threshold_reached"]),
        summary: z.string(),
        recommendedAction: z.object({
          tool: z.string(),
          reason: z.string(),
          exampleArguments: z.record(z.string(), z.unknown()),
          uiEffect: z.string(),
        }),
      }),
    }),
  ),
});

/**
 * Registers the `list_recent_events` fallback tool for clients that do not yet
 * support the `io.modelcontextprotocol/events` extension.
 */
export function registerListRecentEventsTool(server: McpServer): void {
  server.registerTool(
    "list_recent_events",
    {
      title: "List Recent Events",
      description:
        "Fallback tool for clients that do not yet support the MCP Events extension (`io.modelcontextprotocol/events`). Returns recent business events (`order.created`, `sales.threshold_reached`) for the signed-in company only, along with a recommended next action (such as starting `generate_sales_report` or showing `list_orders` / `get_sales_summary` widgets).",
      inputSchema: listRecentEventsInputSchema,
      outputSchema: listRecentEventsOutputSchema,
      annotations: {
        title: "List Recent Events",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ eventName, limit }) => {
      const ctx = requireTenantContext();
      try {
        const scopeError = checkToolScope(ctx, "mcp:read");
        if (scopeError) {
          auditToolCall({ ctx, tool: "list_recent_events", outcome: "denied", reason: "missing_scope" });
          return toolError(scopeError);
        }

        const companyState = getCompanyEventState(ctx);
        const events = await companyState.listRecentEvents(limit, eventName);

        const enriched = events.map((evt) => ({
          ...evt,
          data: evt.data as unknown as Record<string, unknown>,
          recommendedFlow: buildEventReactionFlow(evt),
        }));

        const summary =
          enriched.length === 0
            ? `No recent events recorded for company ${ctx.orgId} yet. Create an order with create_order to trigger order.created.`
            : `${UNTRUSTED_DATA_NOTICE}\nFound ${enriched.length} recent event(s) for company ${ctx.orgId}: ${enriched
                .map((e) => `${e.name} (${wrapUntrustedData("eventId", e.eventId, 80)})`)
                .join(", ")}.`;

        auditToolCall({ ctx, tool: "list_recent_events", outcome: "allowed" });

        return {
          content: [{ type: "text", text: summary }],
          structuredContent: {
            orgId: ctx.orgId,
            count: enriched.length,
            events: enriched,
          },
        };
      } catch (error) {
        auditToolCall({ ctx, tool: "list_recent_events", outcome: "error" });
        return toToolError(
          error,
          "Unable to list recent events right now. Retry list_recent_events.",
        );
      }
    },
  );
}
