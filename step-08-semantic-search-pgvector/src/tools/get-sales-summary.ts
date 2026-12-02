import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { requireVerifiedAuthContext } from "../auth/context.js";
import { forTenant } from "../db/client.js";
import { buildSalesSummaryQuery, buildSalesTotalsQuery } from "../db/sales-queries.js";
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
  rows: z.array(z.record(z.string(), z.unknown())),
});

interface TotalsRow {
  order_count: number;
  units_sold: number;
  total_revenue_pkr: string;
}

/** Registers the read-only `get_sales_summary` tool on a per-request `McpServer`. */
export function registerGetSalesSummaryTool(server: McpServer): void {
  server.registerTool(
    "get_sales_summary",
    {
      title: "Get Sales Summary",
      description:
        "Compute compact sales totals grouped by month, product, or customer for the signed-in user's company, with optional date range and cancelled-order filters. Use list_orders to inspect individual orders.",
      inputSchema: getSalesSummaryInputSchema,
      outputSchema: getSalesSummaryOutputSchema,
      annotations: {
        title: "Get Sales Summary",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ groupBy, fromDate, toDate, includeCancelled, limit }) => {
      try {
        if (fromDate && !isValidIsoCalendarDate(fromDate)) {
          return toolError(`Invalid fromDate "${fromDate}". Use a valid YYYY-MM-DD calendar date.`);
        }
        if (toDate && !isValidIsoCalendarDate(toDate)) {
          return toolError(`Invalid toDate "${toDate}". Use a valid YYYY-MM-DD calendar date.`);
        }
        if (fromDate && toDate && fromDate > toDate) {
          return toolError("fromDate must be on or before toDate.");
        }

        const ctx = requireVerifiedAuthContext();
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

        const summary =
          rows.length === 0
            ? `No matching sales rows found for company ${ctx.orgId}.`
            : [
                `Sales summary by ${groupBy} for company ${ctx.orgId} (${totals.orderCount} orders, ${totals.unitsSold} units, ${totals.totalRevenuePkr} PKR total):`,
                ...rows.map((row) =>
                  `- ${Object.entries(row)
                    .map(([k, v]) => `${k}=${String(v)}`)
                    .join(", ")}`,
                ),
              ].join("\n");

        return {
          content: [{ type: "text", text: summary }],
          structuredContent: {
            orgId: ctx.orgId,
            groupBy,
            includeCancelled,
            totals,
            rowCount: rows.length,
            rows,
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
