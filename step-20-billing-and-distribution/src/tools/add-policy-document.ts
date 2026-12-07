import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { requireVerifiedAuthContext } from "../auth/context.js";
import { forTenant } from "../db/client.js";
import { checkCompanyPlanAndUsage } from "../billing/guard.js";
import { checkWriteRateLimit } from "../durable-objects/client.js";
import { splitPolicyIntoPassages, upsertPolicyDocument } from "../retrieval/policy.js";
import { getEmbedder } from "../retrieval/runtime.js";
import { auditToolCall } from "../security/audit.js";
import {
  confirmationInputFields,
  confirmationOutputSchema,
  requireDestructiveConfirmation,
} from "../security/confirmation.js";
import { checkToolScope } from "../security/scopes.js";
import { toolError, toToolError } from "./errors.js";

const MAX_DOCUMENT_CHARS = 20_000;
const MAX_PASSAGES = 200;

const addPolicyDocumentInputSchema = z.object({
  title: z
    .string()
    .trim()
    .min(3, "Title must be at least 3 characters.")
    .max(120, "Title must be 120 characters or fewer.")
    .describe("Policy document title, for example 'Discount and Pricing Policy'. Reusing a title replaces that document."),
  text: z
    .string()
    .trim()
    .min(10, "Document text must be at least 10 characters.")
    // Allow a little over the limit so the handler can return a helpful,
    // actionable error instead of a generic schema failure.
    .max(MAX_DOCUMENT_CHARS + 5_000, `Document text must be ${MAX_DOCUMENT_CHARS.toLocaleString()} characters or fewer.`)
    .describe(
      "The full policy text. Write one numbered rule per line (1., 2., ...) so each rule becomes a citable passage.",
    ),
  ...confirmationInputFields,
});

const addPolicyDocumentOutputSchema = z.union([
  z.object({
    orgId: z.string(),
    documentId: z.string(),
    title: z.string(),
    passageCount: z.number().int(),
    message: z.string(),
    cacheScope: z.literal("private"),
  }),
  confirmationOutputSchema,
]);

/** Registers the admin-only `add_policy_document` tool. */
export function registerAddPolicyDocumentTool(server: McpServer): void {
  server.registerTool(
    "add_policy_document",
    {
      title: "Add Policy Document",
      description:
        "Store or replace a sales policy document for the signed-in company. Splits the text into one passage per numbered rule, embeds every passage with the company's embedding model, and replaces the previous version of that document in one transaction. Admin-only: returns a 403 Forbidden error for regular members, and a clear error when the document is too large or has no rules.",
      inputSchema: addPolicyDocumentInputSchema,
      outputSchema: addPolicyDocumentOutputSchema,
      annotations: {
        title: "Add Policy Document",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ title, text, requestState, confirmationToken, confirmationPhrase }, extra) => {
      const ctx = requireVerifiedAuthContext();
      try {
        const scopeError = checkToolScope(ctx, "mcp:admin");
        if (scopeError) {
          auditToolCall({ ctx, tool: "add_policy_document", outcome: "denied", reason: "missing_scope" });
          return toolError(scopeError);
        }

        const limited = await checkWriteRateLimit(ctx);
        if (limited) {
          auditToolCall({ ctx, tool: "add_policy_document", outcome: "rate_limited" });
          return toolError(limited);
        }

        if (ctx.role !== "admin") {
          auditToolCall({ ctx, tool: "add_policy_document", outcome: "denied", reason: "not_admin" });
          return toolError(
            "Forbidden (403): Only company admins can call add_policy_document. Your current role in this company is 'member'.",
          );
        }

        const planDenied = await checkCompanyPlanAndUsage(ctx, { tool: "add_policy_document" });
        if (planDenied) {
          return planDenied;
        }

        if (text.length > MAX_DOCUMENT_CHARS) {
          return toolError(
            `Policy document is too large (${text.length.toLocaleString()} characters). Keep it at or below ${MAX_DOCUMENT_CHARS.toLocaleString()} characters, or split it into separate documents.`,
          );
        }

        const passages = splitPolicyIntoPassages(text);
        if (passages.length === 0) {
          return toolError(
            "Policy document produced no passages. Add at least one rule, ideally as a numbered line such as '1. ...'.",
          );
        }
        if (passages.length > MAX_PASSAGES) {
          return toolError(
            `Policy document has ${passages.length} passages; the maximum is ${MAX_PASSAGES}. Split it into smaller documents.`,
          );
        }

        const confirmation = await requireDestructiveConfirmation({
          server,
          extra,
          ctx,
          toolName: "add_policy_document",
          args: { title, text },
          expectedPhrase: title,
          actionSummary: `This will store policy document "${title}" (${passages.length} passages) and replace any previous version with that title.`,
          requestState,
          confirmationToken,
          confirmationPhrase,
        });
        if (!confirmation.confirmed) {
          auditToolCall({ ctx, tool: "add_policy_document", outcome: confirmation.status });
          return confirmation.result;
        }

        const embedder = getEmbedder();
        const embeddings = await embedder.embed(passages.map((passage) => passage.content));

        const stored = await forTenant(ctx, (tx) =>
          upsertPolicyDocument({
            tx,
            orgId: ctx.orgId,
            title,
            source: "add_policy_document",
            passages,
            embeddings,
          }),
        );

        auditToolCall({ ctx, tool: "add_policy_document", outcome: "allowed" });

        return {
          content: [
            {
              type: "text",
              text: `Stored "${title}" for company ${ctx.orgId} as ${stored.passageCount} citable passage(s) under document ID ${stored.documentId}. The previous version of this document, if any, was replaced.`,
            },
          ],
          structuredContent: {
            orgId: ctx.orgId,
            documentId: stored.documentId,
            title,
            passageCount: stored.passageCount,
            message:
              "Document stored and ready for search_sales_policy. Cite its title and rule line in answers.",
            cacheScope: "private" as const,
          },
        };
      } catch (error) {
        auditToolCall({ ctx, tool: "add_policy_document", outcome: "error" });
        return toToolError(
          error,
          "Unable to store the policy document right now. Retry add_policy_document.",
        );
      }
    },
  );
}
