import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { requireVerifiedAuthContext } from "../auth/context.js";
import { forTenant } from "../db/client.js";
import { auditToolCall } from "../security/audit.js";
import { guardToolAccess } from "../security/guard.js";
import { toToolError } from "./errors.js";

export const DESIGN_COMPARISONS = [
  "customer_cities",
  "revenue_by_city",
  "product_prices",
  "multi_product_rows",
] as const;

export type DesignComparison = (typeof DESIGN_COMPARISONS)[number];

const compareDesignsInputSchema = z.object({
  comparison: z
    .enum(DESIGN_COMPARISONS)
    .default("customer_cities")
    .describe(
      "Which anomaly comparison to run between `staging.flat_sales` and the normalized 3NF `public` tables.",
    ),
});

const compareDesignsOutputSchema = z.object({
  orgId: z.string(),
  comparison: z.enum(DESIGN_COMPARISONS),
  explanation: z.string(),
  flatDesignRows: z.array(z.record(z.string(), z.unknown())),
  normalizedDesignRows: z.array(z.record(z.string(), z.unknown())),
  anomaliesDetected: z.array(z.string()),
});

interface ComparisonSpec {
  explanation: string;
  flatSql: string;
  normalizedSql: string;
  summarizeAnomalies: (
    flatRows: Array<Record<string, unknown>>,
    normalizedRows: Array<Record<string, unknown>>,
  ) => string[];
}

const COMPARISON_SPECS: Record<DesignComparison, ComparisonSpec> = {
  customer_cities: {
    explanation:
      "Compares customer city values in `staging.flat_sales` (where customer facts repeat on every order row) against `public.customers` (where each customer has one authoritative row).",
    flatSql: `SELECT
                customer_email,
                customer_name,
                ARRAY_AGG(DISTINCT customer_city ORDER BY customer_city) AS cities_seen_in_flat_table,
                COUNT(DISTINCT customer_city)::int AS distinct_city_count,
                COUNT(*)::int AS flat_row_count
              FROM staging.flat_sales
              WHERE org_id = $1
              GROUP BY customer_email, customer_name
              ORDER BY distinct_city_count DESC, customer_name ASC`,
    normalizedSql: `SELECT
                      email AS customer_email,
                      name AS customer_name,
                      city AS authoritative_city
                    FROM public.customers
                    WHERE org_id = $1
                    ORDER BY name ASC`,
    summarizeAnomalies: (flatRows) => {
      const anomalies: string[] = [];
      for (const row of flatRows) {
        const count = Number(row.distinct_city_count ?? 0);
        if (count > 1) {
          anomalies.push(
            `Update anomaly: "${String(row.customer_name)}" (${String(row.customer_email)}) has ${count} conflicting cities in staging.flat_sales: ${JSON.stringify(row.cities_seen_in_flat_table)}.`,
          );
        }
      }
      if (anomalies.length === 0) {
        anomalies.push("No multi-city conflicts found for this company.");
      }
      return anomalies;
    },
  },
  revenue_by_city: {
    explanation:
      "Compares non-cancelled revenue grouped by city between `staging.flat_sales` and the normalized 3NF tables.",
    flatSql: `SELECT
                customer_city AS city,
                COUNT(DISTINCT customer_email)::int AS customer_count,
                COUNT(DISTINCT order_ref)::int AS order_count,
                COALESCE(SUM(line_total), 0)::numeric(12, 2)::text AS revenue_pkr
              FROM staging.flat_sales
              WHERE org_id = $1
                AND order_status <> 'cancelled'
              GROUP BY customer_city
              ORDER BY SUM(line_total) DESC, customer_city ASC`,
    normalizedSql: `SELECT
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
                    ORDER BY SUM(oi.line_total) DESC, c.city ASC`,
    summarizeAnomalies: (flatRows, normRows) => {
      const anomalies: string[] = [];
      const flatMap = new Map(flatRows.map((r) => [String(r.city), String(r.revenue_pkr)]));
      const normMap = new Map(normRows.map((r) => [String(r.city), String(r.revenue_pkr)]));
      const cities = new Set([...flatMap.keys(), ...normMap.keys()]);
      for (const city of cities) {
        const flatRev = flatMap.get(city) ?? "0.00";
        const normRev = normMap.get(city) ?? "0.00";
        if (flatRev !== normRev) {
          anomalies.push(
            `City "${city}" revenue diverges: flat table reports ${flatRev} PKR vs normalized 3NF ${normRev} PKR because older rows kept stale city values.`,
          );
        }
      }
      if (anomalies.length === 0) {
        anomalies.push("City revenue totals match between flat and normalized designs for this company.");
      }
      return anomalies;
    },
  },
  product_prices: {
    explanation:
      "Compares raw unit_price text values per product in `staging.flat_sales` against `public.products.catalog_price` and `public.order_items.unit_price`.",
    flatSql: `SELECT
                product_sku,
                product_name,
                ARRAY_AGG(DISTINCT unit_price ORDER BY unit_price) AS prices_seen_in_flat_table,
                COUNT(*)::int AS flat_row_count
              FROM staging.flat_sales
              WHERE org_id = $1
              GROUP BY product_sku, product_name
              ORDER BY product_sku ASC`,
    normalizedSql: `SELECT
                      p.sku AS product_sku,
                      p.name AS product_name,
                      p.catalog_price::text AS catalog_price_pkr,
                      ARRAY_AGG(DISTINCT oi.unit_price::text ORDER BY oi.unit_price::text) AS historical_sale_prices_pkr
                    FROM public.products AS p
                    LEFT JOIN public.order_items AS oi
                      ON oi.org_id = p.org_id AND oi.product_id = p.product_id
                    WHERE p.org_id = $1
                    GROUP BY p.org_id, p.product_id, p.sku, p.name, p.catalog_price
                    ORDER BY p.sku ASC`,
    summarizeAnomalies: (flatRows) => {
      const anomalies: string[] = [];
      for (const row of flatRows) {
        const sku = String(row.product_sku ?? "");
        const prices = Array.isArray(row.prices_seen_in_flat_table)
          ? row.prices_seen_in_flat_table.map(String)
          : [];
        if (sku.includes(",")) {
          anomalies.push(
            `1NF violation: flat row packs multiple SKUs ("${sku}") and prices (${JSON.stringify(prices)}) into single cells, preventing accurate per-product SQL grouping.`,
          );
        } else if (prices.length > 1) {
          anomalies.push(
            `Mixed prices for SKU "${sku}" in staging.flat_sales (${prices.join(", ")}) without separating current catalog price from historical invoice unit_price.`,
          );
        }
      }
      if (anomalies.length === 0) {
        anomalies.push("No product price anomalies found for this company.");
      }
      return anomalies;
    },
  },
  multi_product_rows: {
    explanation:
      "Finds `staging.flat_sales` rows that violate 1NF by packing comma-separated products into one cell, compared to atomic rows in `public.order_items`.",
    flatSql: `SELECT
                row_id,
                order_ref,
                product_sku,
                product_name,
                quantity,
                unit_price,
                line_total::text AS line_total_pkr
              FROM staging.flat_sales
              WHERE org_id = $1
                AND (product_sku LIKE '%,%' OR product_name LIKE '%,%' OR quantity LIKE '%,%')
              ORDER BY order_ref ASC`,
    normalizedSql: `SELECT
                      o.order_ref,
                      oi.line_number,
                      p.sku AS product_sku,
                      p.name AS product_name,
                      oi.quantity,
                      oi.unit_price::text AS unit_price_pkr,
                      oi.line_total::text AS line_total_pkr
                    FROM public.order_items AS oi
                    JOIN public.orders AS o
                      ON o.org_id = oi.org_id AND o.order_id = oi.order_id
                    JOIN public.products AS p
                      ON p.org_id = oi.org_id AND p.product_id = oi.product_id
                    WHERE oi.org_id = $1
                      AND o.order_ref IN (
                        SELECT order_ref FROM staging.flat_sales
                        WHERE org_id = $1
                          AND (product_sku LIKE '%,%' OR product_name LIKE '%,%' OR quantity LIKE '%,%')
                      )
                    ORDER BY o.order_ref ASC, oi.line_number ASC`,
    summarizeAnomalies: (flatRows, normRows) => {
      if (flatRows.length === 0) {
        return ["No comma-separated multi-product cells found for this company."];
      }
      return [
        `1NF violation: ${flatRows.length} flat spreadsheet row(s) pack multiple products into comma-separated cells, which expanded into ${normRows.length} atomic order_items rows in 3NF.`,
      ];
    },
  },
};

/** Registers the read-only `compare_designs` tool on a per-request `McpServer` instance. */
export function registerCompareDesignsTool(server: McpServer): void {
  server.registerTool(
    "compare_designs",
    {
      title: "Compare Flat vs 3NF Designs",
      description:
        "Use this tool when the user asks why the old flat spreadsheet caused errors (such as a customer having two different cities), or wants to compare `staging.flat_sales` against the normalized 3NF `public` tables. Runs both queries inside a tenant-scoped RLS transaction and reports differences and anomalies.",
      inputSchema: compareDesignsInputSchema,
      outputSchema: compareDesignsOutputSchema,
      annotations: {
        title: "Compare Flat vs 3NF Designs",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ comparison }) => {
      const ctx = requireVerifiedAuthContext();
      try {
        const denied = await guardToolAccess(ctx, {
          tool: "compare_designs",
          scope: "mcp:read",
        });
        if (denied) {
          return denied;
        }
        const spec = COMPARISON_SPECS[comparison];
        auditToolCall({ ctx, tool: "compare_designs", outcome: "allowed" });

        const { flatDesignRows, normalizedDesignRows } = await forTenant(ctx, async (tx) => {
          const flat = await tx.query<Record<string, unknown>>(spec.flatSql, [ctx.orgId]);
          const normalized = await tx.query<Record<string, unknown>>(spec.normalizedSql, [
            ctx.orgId,
          ]);
          return { flatDesignRows: flat, normalizedDesignRows: normalized };
        });

        const anomaliesDetected = spec.summarizeAnomalies(flatDesignRows, normalizedDesignRows);
        const text = [
          spec.explanation,
          "",
          `Anomalies detected (${anomaliesDetected.length}):`,
          ...anomaliesDetected.map((item) => `- ${item}`),
          "",
          `Flat design rows (${flatDesignRows.length}):`,
          ...flatDesignRows.map((row) => `- ${JSON.stringify(row)}`),
          "",
          `Normalized 3NF rows (${normalizedDesignRows.length}):`,
          ...normalizedDesignRows.map((row) => `- ${JSON.stringify(row)}`),
        ].join("\n");

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            orgId: ctx.orgId,
            comparison,
            explanation: spec.explanation,
            flatDesignRows,
            normalizedDesignRows,
            anomaliesDetected,
          },
        };
      } catch (error) {
        return toToolError(
          error,
          "Unable to compare flat and normalized designs right now. Retry compare_designs.",
        );
      }
    },
  );
}
