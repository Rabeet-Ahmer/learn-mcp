export type SummaryDimension = "month" | "product" | "customer";

export interface SummaryFilterOptions {
  orgId: string;
  fromDate?: string;
  toDate?: string;
  includeCancelled?: boolean;
  limit: number;
}

export interface ParameterizedSql {
  sql: string;
  params: unknown[];
}

function buildOrderDateAndStatusFilters(
  options: Omit<SummaryFilterOptions, "limit">,
  orderAlias: string,
): { clauses: string[]; params: unknown[] } {
  const clauses: string[] = [`${orderAlias}.org_id = $1`];
  const params: unknown[] = [options.orgId];

  if (!options.includeCancelled) {
    clauses.push(`${orderAlias}.status <> 'cancelled'`);
  }
  if (options.fromDate) {
    params.push(options.fromDate);
    clauses.push(`${orderAlias}.order_date >= $${params.length}::date`);
  }
  if (options.toDate) {
    params.push(options.toDate);
    clauses.push(`${orderAlias}.order_date <= $${params.length}::date`);
  }

  return { clauses, params };
}

/**
 * Shared parameterized SQL builder for grouped sales summaries (`month`, `product`, `customer`),
 * reused by both `answer_business_question` and `get_sales_summary`.
 */
export function buildSalesSummaryQuery(
  dimension: SummaryDimension,
  options: SummaryFilterOptions,
): ParameterizedSql {
  const { clauses, params } = buildOrderDateAndStatusFilters(options, "o");
  params.push(options.limit);
  const limitParam = `$${params.length}`;

  switch (dimension) {
    case "month":
      return {
        sql: `SELECT
                to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
                COUNT(DISTINCT o.order_id)::int AS order_count,
                COALESCE(SUM(oi.quantity), 0)::int AS units_sold,
                COALESCE(SUM(oi.line_total), 0)::numeric(12, 2)::text AS revenue_pkr
              FROM public.orders AS o
              JOIN public.order_items AS oi
                ON oi.org_id = o.org_id AND oi.order_id = o.order_id
              WHERE ${clauses.join("\n                AND ")}
              GROUP BY date_trunc('month', o.order_date)
              ORDER BY date_trunc('month', o.order_date) DESC
              LIMIT ${limitParam}`,
        params,
      };
    case "product":
      return {
        sql: `SELECT
                p.sku,
                p.name AS product_name,
                c.name AS category_name,
                p.catalog_price::text AS catalog_price_pkr,
                COALESCE(SUM(oi.quantity), 0)::int AS units_sold,
                COALESCE(SUM(oi.line_total), 0)::numeric(12, 2)::text AS revenue_pkr
              FROM public.products AS p
              JOIN public.categories AS c
                ON c.org_id = p.org_id AND c.category_id = p.category_id
              JOIN public.order_items AS oi
                ON oi.org_id = p.org_id AND oi.product_id = p.product_id
              JOIN public.orders AS o
                ON o.org_id = oi.org_id AND o.order_id = oi.order_id
              WHERE p.org_id = $1
                AND ${clauses.slice(1).join("\n                AND ") || "TRUE"}
              GROUP BY p.org_id, p.product_id, p.sku, p.name, c.name, p.catalog_price
              ORDER BY SUM(oi.line_total) DESC, units_sold DESC, p.sku ASC
              LIMIT ${limitParam}`,
        params,
      };
    case "customer":
      return {
        sql: `SELECT
                c.customer_id,
                c.name AS customer_name,
                c.email,
                c.city,
                COUNT(DISTINCT o.order_id)::int AS order_count,
                COALESCE(SUM(oi.quantity), 0)::int AS units_sold,
                COALESCE(SUM(oi.line_total), 0)::numeric(12, 2)::text AS total_spend_pkr
              FROM public.customers AS c
              JOIN public.orders AS o
                ON o.org_id = c.org_id AND o.customer_id = c.customer_id
              JOIN public.order_items AS oi
                ON oi.org_id = o.org_id AND oi.order_id = o.order_id
              WHERE c.org_id = $1
                AND ${clauses.slice(1).join("\n                AND ") || "TRUE"}
              GROUP BY c.org_id, c.customer_id, c.name, c.email, c.city
              ORDER BY SUM(oi.line_total) DESC, order_count DESC, c.customer_id ASC
              LIMIT ${limitParam}`,
        params,
      };
  }
}

/**
 * Shared parameterized SQL builder for overall totals across matching orders,
 * used by `get_sales_summary` alongside the grouped breakdown.
 */
export function buildSalesTotalsQuery(
  options: Omit<SummaryFilterOptions, "limit">,
): ParameterizedSql {
  const { clauses, params } = buildOrderDateAndStatusFilters(options, "o");
  return {
    sql: `SELECT
            COUNT(DISTINCT o.order_id)::int AS order_count,
            COALESCE(SUM(oi.quantity), 0)::int AS units_sold,
            COALESCE(SUM(oi.line_total), 0)::numeric(12, 2)::text AS total_revenue_pkr
          FROM public.orders AS o
          JOIN public.order_items AS oi
            ON oi.org_id = o.org_id AND oi.order_id = o.order_id
          WHERE ${clauses.join("\n            AND ")}`,
    params,
  };
}
