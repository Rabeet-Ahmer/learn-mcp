import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { requireVerifiedAuthContext } from "../auth/context.js";
import { forTenant } from "../db/client.js";
import {
  extractProductCode,
  findProductBySku,
  searchProductsByMeaning,
  type ProductSearchRow,
} from "../retrieval/policy.js";
import { getAbstainThreshold, getEmbedder } from "../retrieval/runtime.js";
import { auditToolCall } from "../security/audit.js";
import { guardToolAccess } from "../security/guard.js";
import { toToolError } from "./errors.js";

const findProductsInputSchema = z.object({
  query: z
    .string()
    .trim()
    .min(2, "Query must be at least 2 characters.")
    .max(200, "Query must be 200 characters or fewer.")
    .describe(
      "What the user is looking for, in their own words ('something for keeping vaccines cold') or an exact product code/SKU ('COLD-VAC-25').",
    ),
  limit: z
    .number()
    .int()
    .min(1, "Limit must be at least 1.")
    .max(10, "Limit must be 10 or fewer.")
    .default(3)
    .describe("Maximum number of products to return (1–10, default 3)."),
});

const productMatchSchema = z.object({
  productId: z.string(),
  sku: z.string(),
  name: z.string(),
  categoryName: z.string(),
  description: z.string(),
  similarity: z.number(),
  match: z.enum(["sku", "meaning"]).describe("Whether an exact SKU match or search by meaning found it."),
});

const findProductsOutputSchema = z.object({
  orgId: z.string(),
  query: z.string(),
  threshold: z.number(),
  abstained: z.boolean(),
  message: z.string(),
  matches: z.array(productMatchSchema),
  cacheScope: z.literal("private"),
});

function mergeMatches(
  exact: ProductSearchRow | null,
  semantic: readonly ProductSearchRow[],
  limit: number,
): Array<ProductSearchRow & { match: "sku" | "meaning" }> {
  const merged: Array<ProductSearchRow & { match: "sku" | "meaning" }> = [];
  const seen = new Set<string>();
  if (exact) {
    merged.push({ ...exact, match: "sku" });
    seen.add(exact.productId);
  }
  for (const row of semantic) {
    if (merged.length >= limit) break;
    if (seen.has(row.productId)) continue;
    merged.push({ ...row, match: "meaning" });
    seen.add(row.productId);
  }
  return merged;
}

/** Registers the read-only, tenant-scoped `find_products` tool. */
export function registerFindProductsTool(server: McpServer): void {
  server.registerTool(
    "find_products",
    {
      title: "Find Products",
      description:
        "Find products in the signed-in company's catalog by meaning from their descriptions, or by an exact SKU/product code. Returns up to the requested number of products with SKU, name, category, description and similarity. If nothing is close enough, returns abstained: true. Never returns another company's products.",
      inputSchema: findProductsInputSchema,
      outputSchema: findProductsOutputSchema,
      annotations: {
        title: "Find Products",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ query, limit }) => {
      const ctx = requireVerifiedAuthContext();
      try {
        const denied = await guardToolAccess(ctx, {
          tool: "find_products",
          scope: "mcp:read",
        });
        if (denied) {
          return denied;
        }
        const embedder = getEmbedder();
        auditToolCall({ ctx, tool: "find_products", outcome: "allowed" });
        const [queryEmbedding] = await embedder.embed([query]);
        const threshold = getAbstainThreshold();

        const result = await forTenant(ctx, async (tx) => {
          const productCode = extractProductCode(query);
          const exact = productCode
            ? await findProductBySku({ tx, orgId: ctx.orgId, sku: productCode })
            : null;
          const semantic = await searchProductsByMeaning({
            tx,
            orgId: ctx.orgId,
            question: query,
            questionEmbedding: queryEmbedding ?? [],
            limit,
            threshold,
          });
          return {
            exact,
            semantic,
            matches: mergeMatches(exact, semantic.matches, limit),
          };
        });

        const abstained = result.matches.length === 0;
        const message = abstained
          ? "No product matched this query in the company's catalog. Tell the user no matching product was found instead of guessing."
          : "Use the returned products and cite the SKU and name. An exact SKU match is listed before results found by meaning.";

        const summary = abstained
          ? `No product in company ${ctx.orgId} matched "${query}" (threshold ${threshold}). Tell the user nothing matched in this company's catalog.`
          : [
              `Found ${result.matches.length} product(s) in company ${ctx.orgId} for "${query}":`,
              ...result.matches.map(
                (match) =>
                  `- ${match.sku} — ${match.name} (${match.categoryName}, ${match.match}, similarity ${match.similarity.toFixed(3)}): ${match.description}`,
              ),
            ].join("\n");

        return {
          content: [{ type: "text", text: summary }],
          structuredContent: {
            orgId: ctx.orgId,
            query,
            threshold,
            abstained,
            message,
            matches: result.matches,
            cacheScope: "private" as const,
          },
        };
      } catch (error) {
        return toToolError(error, "Unable to search products right now. Retry find_products.");
      }
    },
  );
}
