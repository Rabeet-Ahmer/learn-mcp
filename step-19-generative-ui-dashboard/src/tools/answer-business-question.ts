import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { requireVerifiedAuthContext } from "../auth/context.js";
import { forTenant } from "../db/client.js";
import { buildSalesSummaryQuery, type SummaryDimension } from "../db/sales-queries.js";
import { auditToolCall } from "../security/audit.js";
import { guardToolAccess } from "../security/guard.js";
import { toToolError } from "./errors.js";

export const BUSINESS_QUESTIONS = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "order_status_breakdown",
  "average_order_value",
  "repeat_customers",
  "recent_orders",
  "price_variance_history",
] as const;

export type BusinessQuestion = (typeof BUSINESS_QUESTIONS)[number];

const answerBusinessQuestionInputSchema = z.object({
  question: z
    .enum(BUSINESS_QUESTIONS)
    .describe(
      "Which pre-approved business question to run against the normalized 3NF sales tables (scoped to the caller's company).",
    ),
  limit: z
    .number()
    .int()
    .min(1, "Limit must be at least 1.")
    .max(50, "Limit must be 50 or fewer.")
    .default(10)
    .describe("Maximum number of rows to return for ranked/list questions (1–50, default 10)."),
});

const answerBusinessQuestionOutputSchema = z.object({
  orgId: z.string(),
  question: z.enum(BUSINESS_QUESTIONS),
  description: z.string(),
  rowCount: z.number().int(),
  rows: z.array(z.record(z.string(), z.unknown())),
});

interface QuestionSpec {
  description: string;
  summaryDimension?: SummaryDimension;
  usesLimit?: boolean;
  sql?: string;
}

const QUESTION_SPECS: Record<BusinessQuestion, QuestionSpec> = {
  monthly_revenue: {
    description: "Monthly non-cancelled revenue and order counts from the 3NF tables.",
    summaryDimension: "month",
  },
  top_products: {
    description: "Top products ranked by non-cancelled revenue and units sold.",
    summaryDimension: "product",
  },
  best_customers: {
    description: "Top customers ranked by total non-cancelled spend.",
    summaryDimension: "customer",
  },
  revenue_by_category: {
    description: "Non-cancelled revenue and units sold grouped by product category.",
    usesLimit: true,
    sql: `SELECT
            cat.name AS category_name,
            COUNT(DISTINCT o.order_id)::int AS order_count,
            COALESCE(SUM(oi.quantity), 0)::int AS units_sold,
            COALESCE(SUM(oi.line_total), 0)::numeric(12, 2)::text AS revenue_pkr
          FROM public.categories AS cat
          JOIN public.products AS p
            ON p.org_id = cat.org_id AND p.category_id = cat.category_id
          JOIN public.order_items AS oi
            ON oi.org_id = p.org_id AND oi.product_id = p.product_id
          JOIN public.orders AS o
            ON o.org_id = oi.org_id AND o.order_id = oi.order_id
          WHERE cat.org_id = $1
            AND o.status <> 'cancelled'
          GROUP BY cat.org_id, cat.category_id, cat.name
          ORDER BY SUM(oi.line_total) DESC
          LIMIT $2`,
  },
  revenue_by_city: {
    description: "Non-cancelled revenue and customer count grouped by authoritative customer city.",
    usesLimit: true,
    sql: `SELECT
            c.city,
            COUNT(DISTINCT c.customer_id)::int AS customer_count,
            COUNT(DISTINCT o.order_id)::int AS order_count,
            COALESCE(SUM(oi.line_total), 0)::numeric(12, 2)::text AS revenue_pkr
          FROM public.customers AS c
          JOIN public.orders AS o
            ON o.org_id = c.org_id AND o.customer_id = c.customer_id
          JOIN public.order_items AS oi
            ON oi.org_id = o.org_id AND oi.order_id = o.order_id
          WHERE c.org_id = $1
            AND o.status <> 'cancelled'
          GROUP BY c.city
          ORDER BY SUM(oi.line_total) DESC, c.city ASC
          LIMIT $2`,
  },
  order_status_breakdown: {
    description: "Order count and total value grouped by order status (including cancelled orders).",
    usesLimit: false,
    sql: `SELECT
            o.status,
            COUNT(DISTINCT o.order_id)::int AS order_count,
            COALESCE(SUM(oi.line_total), 0)::numeric(12, 2)::text AS total_value_pkr
          FROM public.orders AS o
          JOIN public.order_items AS oi
            ON oi.org_id = o.org_id AND oi.order_id = o.order_id
          WHERE o.org_id = $1
          GROUP BY o.status
          ORDER BY order_count DESC, o.status ASC`,
  },
  average_order_value: {
    description: "Summary metrics (order count, total revenue, average/min/max order value) for non-cancelled orders.",
    usesLimit: false,
    sql: `WITH order_totals AS (
            SELECT
              o.order_id,
              SUM(oi.line_total) AS order_total
            FROM public.orders AS o
            JOIN public.order_items AS oi
              ON oi.org_id = o.org_id AND oi.order_id = o.order_id
            WHERE o.org_id = $1
              AND o.status <> 'cancelled'
            GROUP BY o.order_id
          )
          SELECT
            COUNT(*)::int AS order_count,
            COALESCE(SUM(order_total), 0)::numeric(12, 2)::text AS total_revenue_pkr,
            COALESCE(AVG(order_total), 0)::numeric(12, 2)::text AS avg_order_value_pkr,
            COALESCE(MIN(order_total), 0)::numeric(12, 2)::text AS min_order_value_pkr,
            COALESCE(MAX(order_total), 0)::numeric(12, 2)::text AS max_order_value_pkr
          FROM order_totals`,
  },
  repeat_customers: {
    description: "Customers with 2 or more non-cancelled orders and their lifetime spend.",
    usesLimit: true,
    sql: `SELECT
            c.name AS customer_name,
            c.city,
            COUNT(DISTINCT o.order_id)::int AS order_count,
            MIN(o.order_date)::text AS first_order_date,
            MAX(o.order_date)::text AS latest_order_date,
            COALESCE(SUM(oi.line_total), 0)::numeric(12, 2)::text AS total_spend_pkr
          FROM public.customers AS c
          JOIN public.orders AS o
            ON o.org_id = c.org_id AND o.customer_id = c.customer_id
          JOIN public.order_items AS oi
            ON oi.org_id = o.org_id AND oi.order_id = o.order_id
          WHERE c.org_id = $1
            AND o.status <> 'cancelled'
          GROUP BY c.org_id, c.customer_id, c.name, c.city
          HAVING COUNT(DISTINCT o.order_id) >= 2
          ORDER BY order_count DESC, SUM(oi.line_total) DESC
          LIMIT $2`,
  },
  recent_orders: {
    description: "Most recent orders with customer name, city, status, line count, and order total.",
    usesLimit: true,
    sql: `SELECT
            o.order_ref,
            o.order_date::text AS order_date,
            o.status,
            c.name AS customer_name,
            c.city AS customer_city,
            COUNT(oi.line_number)::int AS line_count,
            COALESCE(SUM(oi.line_total), 0)::numeric(12, 2)::text AS order_total_pkr
          FROM public.orders AS o
          JOIN public.customers AS c
            ON c.org_id = o.org_id AND c.customer_id = o.customer_id
          JOIN public.order_items AS oi
            ON oi.org_id = o.org_id AND oi.order_id = o.order_id
          WHERE o.org_id = $1
          GROUP BY o.org_id, o.order_id, o.order_ref, o.order_date, o.status, c.name, c.city
          ORDER BY o.order_date DESC, o.order_ref DESC
          LIMIT $2`,
  },
  price_variance_history: {
    description: "Order lines where historical unit_price at sale time differs from current product catalog_price.",
    usesLimit: true,
    sql: `SELECT
            o.order_ref,
            o.order_date::text AS order_date,
            p.sku,
            p.name AS product_name,
            oi.quantity,
            oi.unit_price::text AS historical_unit_price_pkr,
            p.catalog_price::text AS current_catalog_price_pkr,
            (p.catalog_price - oi.unit_price)::numeric(12, 2)::text AS unit_price_diff_pkr
          FROM public.order_items AS oi
          JOIN public.orders AS o
            ON o.org_id = oi.org_id AND o.order_id = oi.order_id
          JOIN public.products AS p
            ON p.org_id = oi.org_id AND p.product_id = oi.product_id
          WHERE oi.org_id = $1
            AND oi.unit_price <> p.catalog_price
          ORDER BY o.order_date DESC, o.order_ref DESC
          LIMIT $2`,
  },
};

/** Registers the read-only `answer_business_question` tool on a per-request `McpServer` instance. */
export function registerAnswerBusinessQuestionTool(server: McpServer): void {
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer Business Question",
      description:
        "Use this tool for structured SQL business questions (for example when the user explicitly asks a business question like 'answer the business question', or asks for revenue by category or city, order status breakdown, average order value, repeat customers, or historical vs catalog price changes). For interactive charts or breaking down total revenue by month, product, or customer, prefer get_sales_summary; for paginated order browsing use list_orders. Strictly scoped to the signed-in user's company under row-level security.",
      inputSchema: answerBusinessQuestionInputSchema,
      outputSchema: answerBusinessQuestionOutputSchema,
      annotations: {
        title: "Answer Business Question",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question, limit }) => {
      const ctx = requireVerifiedAuthContext();
      try {
        const denied = await guardToolAccess(ctx, {
          tool: "answer_business_question",
          scope: "mcp:read",
        });
        if (denied) {
          return denied;
        }
        const spec = QUESTION_SPECS[question];

        const queryDef = spec.summaryDimension
          ? buildSalesSummaryQuery(spec.summaryDimension, {
              orgId: ctx.orgId,
              limit,
              includeCancelled: false,
            })
          : {
              sql: spec.sql!,
              params: spec.usesLimit ? [ctx.orgId, limit] : [ctx.orgId],
            };

        const rows = await forTenant(ctx, (tx) =>
          tx.query<Record<string, unknown>>(queryDef.sql, queryDef.params),
        );

        const summary =
          rows.length === 0
            ? `${spec.description}\n\nNo sales rows found for company "${ctx.orgId}". Run \`npm run db:seed -- ${ctx.orgId}\` if you want to load the Stockroom sample dataset into this company.`
            : `${spec.description}\n\nReturned ${rows.length} row(s) for company ${ctx.orgId}:\n${rows
                .map((row) =>
                  `- ${Object.entries(row)
                    .map(([k, v]) => `${k}=${String(v)}`)
                    .join(", ")}`,
                )
                .join("\n")}`;

        auditToolCall({ ctx, tool: "answer_business_question", outcome: "allowed" });

        return {
          content: [{ type: "text", text: summary }],
          structuredContent: {
            orgId: ctx.orgId,
            question,
            description: spec.description,
            rowCount: rows.length,
            rows,
          },
        };
      } catch (error) {
        return toToolError(
          error,
          "Unable to answer that business question right now. Retry answer_business_question.",
        );
      }
    },
  );
}
