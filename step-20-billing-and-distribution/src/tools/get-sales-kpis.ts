import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { forTenant } from "../db/client.js";
import { buildSalesTotalsQuery } from "../db/sales-queries.js";
import { getUserState } from "../durable-objects/client.js";
import { auditToolCall } from "../security/audit.js";
import { guardToolAccess } from "../security/guard.js";
import { getCompanySettings } from "../settings/store.js";
import { requireTenantContext } from "../tenant/context.js";
import { KPI_CARD_URI, registerKpiCardResource } from "../widgets/resources.js";
import { toolError, toToolError } from "./errors.js";
import { isValidIsoCalendarDate } from "./validation.js";

const getSalesKpisInputSchema = z.object({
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
});

const getSalesKpisOutputSchema = z.object({
  orgId: z.string(),
  currency: z.string(),
  periodLabel: z.string(),
  totals: z.object({
    orderCount: z.number().int(),
    unitsSold: z.number().int(),
    totalRevenuePkr: z.string(),
    averageOrderValuePkr: z.string(),
  }),
  target: z
    .object({
      salesThresholdPkr: z.number(),
      attainmentPercent: z.number(),
      met: z.boolean(),
    })
    .nullable(),
  draft: z.object({
    hasDraft: z.boolean(),
    itemCount: z.number().int(),
    totalUnits: z.number().int(),
    customerRef: z.string().nullable(),
    expiresAt: z.string().nullable(),
  }),
  recentActivity: z.object({
    latestOrderRef: z.string().nullable(),
    latestOrderDate: z.string().nullable(),
  }),
  cacheScope: z.literal("private"),
});

interface TotalsRow {
  order_count: number;
  units_sold: number;
  total_revenue_pkr: string;
}

interface LatestOrderRow {
  order_ref: string;
  order_date: string;
}

/**
 * Registers the read-only `get_sales_kpis` tool, backing the KPI Card widget.
 * Combines Neon sales totals, KV company target settings, and the caller's
 * Durable Object draft summary into one executive snapshot.
 */
export function registerGetSalesKpisTool(server: McpServer): void {
  registerKpiCardResource(server);
  registerAppTool(
    server,
    "get_sales_kpis",
    {
      title: "Get Sales KPIs",
      description:
        "Show an executive KPI Card widget with headline sales totals (revenue, orders, units sold, average order value), target attainment from company settings, and the signed-in user's active draft order summary. Prefer this tool when the user asks for a quick KPI snapshot, headline numbers, or how sales compare to their target without asking for a chart or full orders table.",
      inputSchema: getSalesKpisInputSchema,
      outputSchema: getSalesKpisOutputSchema,
      annotations: {
        title: "Get Sales KPIs",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: KPI_CARD_URI,
        },
      },
    },
    async ({ fromDate, toDate, includeCancelled }) => {
      const ctx = requireTenantContext();
      try {
        const denied = await guardToolAccess(ctx, {
          tool: "get_sales_kpis",
          scope: "mcp:read",
          rateLimit: "read",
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

        const totalsQuery = buildSalesTotalsQuery({
          orgId: ctx.orgId,
          fromDate,
          toDate,
          includeCancelled,
        });

        const [{ totalsRow, latestRow }, settings, draft] = await Promise.all([
          forTenant(ctx, async (tx) => {
            const totalsRows = await tx.query<TotalsRow>(totalsQuery.sql, totalsQuery.params);
            const latestRows = await tx.query<LatestOrderRow>(
              `SELECT order_ref, order_date::text AS order_date
               FROM public.orders
               WHERE org_id = $1
               ORDER BY order_date DESC, order_id DESC
               LIMIT 1`,
              [ctx.orgId],
            );
            return { totalsRow: totalsRows[0], latestRow: latestRows[0] ?? null };
          }),
          getCompanySettings(ctx),
          getUserState(ctx).getDraft().catch(() => null),
        ]);

        const orderCount = totalsRow?.order_count ?? 0;
        const unitsSold = totalsRow?.units_sold ?? 0;
        const totalRevenueNum = Number(totalsRow?.total_revenue_pkr ?? "0");
        const totalRevenuePkr = Number.isFinite(totalRevenueNum)
          ? totalRevenueNum.toFixed(2)
          : "0.00";
        const avgOrderNum = orderCount > 0 && Number.isFinite(totalRevenueNum)
          ? totalRevenueNum / orderCount
          : 0;
        const averageOrderValuePkr = avgOrderNum.toFixed(2);

        const thresholdNum = Number(settings.salesThreshold);
        const target =
          Number.isFinite(thresholdNum) && thresholdNum > 0
            ? {
                salesThresholdPkr: thresholdNum,
                attainmentPercent: Math.round((totalRevenueNum / thresholdNum) * 100),
                met: totalRevenueNum >= thresholdNum,
              }
            : null;

        const draftSummary = draft
          ? {
              hasDraft: true,
              itemCount: draft.items.length,
              totalUnits: draft.items.reduce((sum, item) => sum + item.quantity, 0),
              customerRef: draft.customerEmail ?? draft.customerId ?? null,
              expiresAt: draft.expiresAt,
            }
          : {
              hasDraft: false,
              itemCount: 0,
              totalUnits: 0,
              customerRef: null,
              expiresAt: null,
            };

        const periodLabel =
          fromDate && toDate
            ? `${fromDate} to ${toDate}`
            : fromDate
              ? `From ${fromDate}`
              : toDate
                ? `Through ${toDate}`
                : "All recorded orders";

        auditToolCall({ ctx, tool: "get_sales_kpis", outcome: "allowed" });

        const textLines = [
          `Sales KPIs for company ${ctx.orgId} (${periodLabel}):`,
          `- Revenue: ${totalRevenuePkr} ${settings.currency}`,
          `- Orders: ${orderCount} (${unitsSold} units sold, avg ${averageOrderValuePkr} ${settings.currency}/order)`,
          target
            ? `- Target: ${target.attainmentPercent}% of ${target.salesThresholdPkr.toFixed(2)} ${settings.currency} (${target.met ? "met" : "in progress"})`
            : "- Target: not set",
          draftSummary.hasDraft
            ? `- Active draft: ${draftSummary.itemCount} line(s), ${draftSummary.totalUnits} unit(s)`
            : "- Active draft: none",
        ];

        return {
          content: [{ type: "text", text: textLines.join("\n") }],
          structuredContent: {
            orgId: ctx.orgId,
            currency: settings.currency,
            periodLabel,
            totals: {
              orderCount,
              unitsSold,
              totalRevenuePkr,
              averageOrderValuePkr,
            },
            target,
            draft: draftSummary,
            recentActivity: {
              latestOrderRef: latestRow?.order_ref ?? null,
              latestOrderDate: latestRow?.order_date ?? null,
            },
            cacheScope: "private" as const,
          },
        };
      } catch (error) {
        return toToolError(error, "Unable to load sales KPIs right now. Retry get_sales_kpis.");
      }
    },
  );
}
