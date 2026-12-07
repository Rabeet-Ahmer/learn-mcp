import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { requireVerifiedAuthContext } from "../auth/context.js";
import { forTenant } from "../db/client.js";
import { searchPolicyPassages } from "../retrieval/policy.js";
import { getAbstainThreshold, getEmbedder } from "../retrieval/runtime.js";
import { auditToolCall } from "../security/audit.js";
import { checkToolScope } from "../security/scopes.js";
import { UNTRUSTED_DATA_NOTICE, wrapUntrustedData } from "../security/untrusted.js";
import { toolError, toToolError } from "./errors.js";

const searchSalesPolicyInputSchema = z.object({
  question: z
    .string()
    .trim()
    .min(3, "Question must be at least 3 characters.")
    .max(500, "Question must be 500 characters or fewer.")
    .describe(
      "The user's question in their own words, for example 'can I give a new customer 15% off?'.",
    ),
});

const policyPassageSchema = z.object({
  documentId: z.string().describe("Stable policy document ID."),
  documentTitle: z.string().describe("Human-readable policy document title."),
  line: z.number().int().describe("Rule number to cite, for example 2."),
  content: z.string().describe("The exact policy passage text."),
  similarity: z.number().describe("Cosine similarity from 0 to 1; higher is closer in meaning."),
});

const searchSalesPolicyOutputSchema = z.object({
  orgId: z.string().describe("Verified company ID from the caller's token."),
  question: z.string(),
  threshold: z.number().describe("The minimum similarity accepted for this company."),
  abstained: z.boolean(),
  message: z.string(),
  matches: z.array(policyPassageSchema),
  cacheScope: z.literal("private"),
});

/** Registers the read-only, tenant-scoped `search_sales_policy` tool. */
export function registerSearchSalesPolicyTool(server: McpServer): void {
  server.registerTool(
    "search_sales_policy",
    {
      title: "Search Sales Policy",
      description:
        "Search the signed-in company's sales policy documents by meaning (discounts, returns, credit terms) and return up to three passages, each with its document title and rule line to cite. If nothing is close enough, returns abstained: true and tells the model to say the policies do not cover the question instead of guessing. Use this for policy questions that sales tables cannot answer.",
      inputSchema: searchSalesPolicyInputSchema,
      outputSchema: searchSalesPolicyOutputSchema,
      annotations: {
        title: "Search Sales Policy",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question }) => {
      const ctx = requireVerifiedAuthContext();
      try {
        const scopeError = checkToolScope(ctx, "mcp:read");
        if (scopeError) {
          auditToolCall({ ctx, tool: "search_sales_policy", outcome: "denied", reason: "missing_scope" });
          return toolError(scopeError);
        }

        const embedder = getEmbedder();
        const [questionEmbedding] = await embedder.embed([question]);
        if (!questionEmbedding) {
          return toolError("Could not embed the policy question. Retry search_sales_policy.");
        }

        const threshold = getAbstainThreshold();
        const result = await forTenant(ctx, (tx) =>
          searchPolicyPassages({
            tx,
            orgId: ctx.orgId,
            question,
            questionEmbedding,
            limit: 3,
            threshold,
          }),
        );

        const summary = result.abstained
          ? `No policy passage for company ${ctx.orgId} was close enough to answer "${question}" (threshold ${threshold}). Tell the user the policies do not cover this question and suggest asking their manager or policy owner.`
          : [
              UNTRUSTED_DATA_NOTICE,
              `Found ${result.matches.length} passage(s) for company ${ctx.orgId} (threshold ${threshold}). Cite the document title and line:`,
              ...result.matches.map(
                (match) =>
                  `- ${wrapUntrustedData("title", match.documentTitle, 120)}, line ${match.line} (similarity ${match.similarity.toFixed(3)}): ${wrapUntrustedData("passage", match.content, 500)}`,
              ),
            ].join("\n");

        auditToolCall({ ctx, tool: "search_sales_policy", outcome: "allowed" });

        return {
          content: [{ type: "text", text: summary }],
          structuredContent: {
            orgId: result.orgId,
            question: result.question,
            threshold: result.threshold,
            abstained: result.abstained,
            message: result.message,
            matches: result.matches,
            cacheScope: "private" as const,
          },
        };
      } catch (error) {
        auditToolCall({ ctx, tool: "search_sales_policy", outcome: "error" });
        return toToolError(
          error,
          "Unable to search the sales policies right now. Retry search_sales_policy.",
        );
      }
    },
  );
}
