import type { DeliveredEventView, EventName } from "./types.js";

export interface EventReactionFlow {
  eventName: EventName;
  summary: string;
  recommendedAction: {
    tool: string;
    reason: string;
    exampleArguments: Record<string, unknown>;
    uiEffect: string;
  };
}

/**
 * Example flows showing how an MCP client/model can react to an incoming
 * business event by launching a durable MCP Task or rendering an MCP Apps widget.
 *
 * Kept out of the raw event payload (lesson 17.7) so untrusted data never
 * injects instructions; exposed via server instructions and `list_recent_events`.
 */
export function buildEventReactionFlow(event: DeliveredEventView): EventReactionFlow {
  if (event.name === "sales.threshold_reached") {
    const data = event.data as { month: string; thresholdPkr: string; monthlyTotalPkr: string };
    const year = Number(data.month.slice(0, 4)) || new Date().getUTCFullYear();
    return {
      eventName: "sales.threshold_reached",
      summary: `Monthly sales for ${data.month} reached ${data.monthlyTotalPkr} (threshold ${data.thresholdPkr}).`,
      recommendedAction: {
        tool: "generate_sales_report",
        reason:
          "Start a durable MCP Task (Workflow + TaskStatus widget) to compile the official sales report for management, or call get_sales_summary to display the SalesChart widget.",
        exampleArguments: { year },
        uiEffect: "Renders the TaskStatus widget (or SalesChart widget via get_sales_summary).",
      },
    };
  }

  const data = event.data as { orderId: string; orderRef: string; status: string };
  return {
    eventName: "order.created",
    summary: `Order ${data.orderRef} (${data.orderId}) was created with status ${data.status}.`,
    recommendedAction: {
      tool: "list_orders",
      reason: "Refresh the OrdersTable widget to inspect the newly created order in context.",
      exampleArguments: { limit: 10 },
      uiEffect: "Renders the OrdersTable widget.",
    },
  };
}
