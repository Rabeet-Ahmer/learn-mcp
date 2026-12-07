import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { requireVerifiedAuthContext } from "../auth/context.js";
import { forTenant } from "../db/client.js";
import { buildSalesSummaryQuery, buildSalesTotalsQuery } from "../db/sales-queries.js";
import { registerSalesChartResource, SALES_CHART_URI } from "../widgets/resources.js";
import { auditToolCall } from "../security/audit.js";
import { guardToolAccess } from "../security/guard.js";
import { toolError, toToolError } from "./errors.js";
import { isValidIsoCalendarDate } from "./validation.js";

const getSalesSummaryInputSchema = z.object({
  groupBy: z
    .enum(["month", "product", "customer"])
    .describe("Aggregate sales totals by 'month', 'product', or 'customer'."),
  fromDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "fromDate must use YYYY-MM-DD format.")
    .optional()
    .describe("Optional inclusive start order_date (YYYY-MM-DD)."),
  toDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "toDate must use YYYY-MM-DD format.")
    .optional()
    .describe("Optional inclusive end order_date (YYYY-MM-DD)."),
  includeCancelled: z
    .boolean()
    .default(false)
    .describe("Whether to include cancelled orders in totals (default false)."),
  limit: z
    .number()
    .int()
    .min(1, "Limit must be at least 1.")
    .max(25, "Limit must be 25 or fewer.")
    .default(12)
    .describe("Maximum number of summary groups to return (1–25, default 12)."),
});

const getSalesSummaryOutputSchema = z.object({
  orgId: z.string(),
  groupBy: z.enum(["month", "product", "customer"]),
  includeCancelled: z.boolean(),
  totals: z.object({
    orderCount: z.number().int(),
    unitsSold: z.number().int(),
    totalRevenuePkr: z.string(),
  }),
  rowCount: z.number().int(),
  rows: z
    .array(z.record(z.string(), z.unknown()))
    .describe(
      "Grouped rows. Every row carries `label` (ready to display) and `revenuePkr` (revenue as a string), plus the raw SQL columns for the chosen groupBy.",
    ),
});

interface TotalsRow {
  order_count: number;
  units_sold: number;
  total_revenue_pkr: string;
}

type SummaryRow = Record<string, unknown>;

/**
 * Turns a raw SQL group row into a stable label the chart can render without
 * knowing column aliases. The UI contract is `label` + `revenuePkr`; the raw
 * columns stay on the row for the text summary and other clients.
 */
function labelForRow(groupBy: "month" | "product" | "customer", row: SummaryRow): string {
  if (groupBy === "month") {
    return String(row.month ?? "Unknown month");
  }
  if (groupBy === "product") {
    const name = String(row.product_name ?? "");
    const sku = String(row.sku ?? "");
    return name ? `${name}${sku ? ` (${sku})` : ""}` : sku || "Unknown product";
  }
  const name = String(row.customer_name ?? "");
  const city = String(row.city ?? "");
  return name ? `${name}${city ? `, ${city}` : ""}` : "Unknown customer";
}

function revenueForRow(groupBy: "month" | "product" | "customer", row: SummaryRow): string {
  const raw = groupBy === "customer" ? row.total_spend_pkr : row.revenue_pkr;
  return raw == null ? "0.00" : String(raw);
}

/** Registers the read-only `get_sales_summary` tool on a per-request `McpServer`. */
export function registerGetSalesSummaryTool(server: McpServer): void {
  registerSalesChartResource(server);
  registerAppTool(
    server,
    "get_sales_summary",
    {
      title: "Get Sales Summary",
      description:
        "Break down, chart, or summarize sales and total revenue grouped by month, product, or customer in an interactive SalesChart widget. Prefer this tool whenever the user asks to chart or break down revenue by month, product, or customer. Includes overall totals, up to 25 groups, an optional date range, and an option to include cancelled orders.",
      inputSchema: getSalesSummaryInputSchema,
      outputSchema: getSalesSummaryOutputSchema,
      annotations: {
        title: "Get Sales Summary",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: SALES_CHART_URI,
        },
      },
    },
    async ({ groupBy, fromDate, toDate, includeCancelled, limit }) => {
      const ctx = requireVerifiedAuthContext();
      try {
        const denied = await guardToolAccess(ctx, {
          tool: "get_sales_summary",
          scope: "mcp:read",
        });
        if (denied) {
          return denied;
        }
        if (fromDate && !isValidIsoCalendarDate(fromDate)) {
          return toolError(`Invalid fromDate "${fromDate}". Use a valid YYYY-MM-DD calendar date.`);
        }
        if (toDate && !isValidIsoCalendarDate(toDate)) {
          return toolError(`Invalid toDate "${toDate}". Use a valid YYYY-MM-DD calendar date.`);
        }
        if (fromDate && toDate && fromDate > toDate) {
          return toolError("fromDate must be on or before toDate.");
        }

        const summaryQuery = buildSalesSummaryQuery(groupBy, {
          orgId: ctx.orgId,
          fromDate,
          toDate,
          includeCancelled,
          limit,
        });
        const totalsQuery = buildSalesTotalsQuery({
          orgId: ctx.orgId,
          fromDate,
          toDate,
          includeCancelled,
        });

        const { rows, totalsRow } = await forTenant(ctx, async (tx) => {
          const grouped = await tx.query<Record<string, unknown>>(
            summaryQuery.sql,
            summaryQuery.params,
          );
          const totalsRows = await tx.query<TotalsRow>(totalsQuery.sql, totalsQuery.params);
          return { rows: grouped, totalsRow: totalsRows[0] };
        });

        const totals = {
          orderCount: totalsRow?.order_count ?? 0,
          unitsSold: totalsRow?.units_sold ?? 0,
          totalRevenuePkr: totalsRow?.total_revenue_pkr ?? "0.00",
        };
        auditToolCall({ ctx, tool: "get_sales_summary", outcome: "allowed" });

        const normalizedRows = rows.map((row) => ({
          ...row,
          label: labelForRow(groupBy, row),
          revenuePkr: revenueForRow(groupBy, row),
        }));

        const summary =
          rows.length === 0
            ? `No matching sales rows found for company ${ctx.orgId}.`
            : [
                `Sales summary by ${groupBy} for company ${ctx.orgId} (${totals.orderCount} orders, ${totals.unitsSold} units, ${totals.totalRevenuePkr} PKR total):`,
                ...normalizedRows.map(
                  (row) => `- ${row.label}: ${row.revenuePkr} PKR`,
                ),
              ].join("\n");

        return {
          content: [{ type: "text", text: summary }],
          structuredContent: {
            orgId: ctx.orgId,
            groupBy,
            includeCancelled,
            totals,
            rowCount: normalizedRows.length,
            rows: normalizedRows,
          },
        };
      } catch (error) {
        return toToolError(
          error,
          "Unable to compute the sales summary right now. Retry get_sales_summary.",
        );
      }
    },
  );
}
