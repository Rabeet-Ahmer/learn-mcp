import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/client.js";
import { getAbstainThreshold, getEmbedder } from "../retrieval/runtime.js";
import {
  searchSupplierPassages,
  splitDocumentIntoPassages,
  upsertSupplierDocumentWithPassages,
} from "../retrieval/supplier-docs.js";
import { guardToolAccess } from "../security/guard.js";
import { requireTenantContext } from "../tenant/context.js";
import { toToolError, toolError } from "./errors.js";

export function registerSupplierRetrievalTools(server: McpServer): void {
  server.registerTool(
    "search_supplier_terms",
    {
      title: "Search Supplier Terms & Catalog",
      description:
        "Searches the signed-in company's supplier terms, return policies, and catalog specs by meaning using pgvector. Returns cited passages [sourcePath:lineStart-lineEnd] or abstains when no passage meets the threshold.",
      inputSchema: z.object({
        question: z.string().trim().min(3).max(400),
        docType: z.enum(["terms", "return_policy", "catalog_spec"]).optional(),
        limit: z.number().int().min(1).max(15).optional(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const ctx = requireTenantContext();
        const denied = await guardToolAccess(ctx, {
          tool: "search_supplier_terms",
          scope: "mcp:read",
        });
        if (denied) return denied;

        const [embedding] = await getEmbedder().embed([args.question]);
        const threshold = getAbstainThreshold();
        const result = await forTenant(ctx, (tx) =>
          searchSupplierPassages(tx, {
            orgId: ctx.orgId,
            question: args.question,
            embedding,
            threshold,
            limit: args.limit,
            docType: args.docType,
          }),
        );

        const text = result.abstained
          ? result.message
          : result.matches
              .map(
                (m) =>
                  `[${m.sourcePath}:${m.lineStart}-${m.lineEnd}] (${m.documentTitle}, score=${m.similarity.toFixed(2)}): ${m.content}`,
              )
              .join("\n\n");

        return {
          structuredContent: { ...result },
          content: [{ type: "text", text }],
        };
      } catch (error) {
        return toToolError(error, "search_supplier_terms");
      }
    },
  );

  server.registerTool(
    "add_supplier_document",
    {
      title: "Add Supplier Document",
      description:
        "Splits and embeds a supplier terms, return policy, or catalog spec document into pgvector for the signed-in company. Requires manager role.",
      inputSchema: z.object({
        supplierId: z.number().int().positive().nullable().optional(),
        title: z.string().trim().min(1).max(160),
        docType: z.enum(["terms", "return_policy", "catalog_spec"]),
        sourcePath: z.string().trim().min(1).max(200),
        content: z.string().trim().min(10).max(20000),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const ctx = requireTenantContext();
        const denied = await guardToolAccess(ctx, {
          tool: "add_supplier_document",
          scope: "mcp:admin",
          adminOnly: true,
        });
        if (denied) return denied;

        const passages = splitDocumentIntoPassages(args.content);
        if (passages.length === 0) {
          return toolError("Document produced no non-empty passages to index.");
        }

        const vectors = await getEmbedder().embed(passages.map((p) => p.content));
        const enriched = passages.map((p, idx) => ({
          ...p,
          embedding: vectors[idx],
        }));

        const saved = await forTenant(ctx, (tx) =>
          upsertSupplierDocumentWithPassages(tx, {
            orgId: ctx.orgId,
            supplierId: args.supplierId,
            title: args.title,
            docType: args.docType,
            sourcePath: args.sourcePath,
            passages: enriched,
          }),
        );

        return {
          structuredContent: { orgId: ctx.orgId, ...saved },
          content: [
            {
              type: "text",
              text: `Indexed "${args.title}" (${saved.passageCount} passages) for semantic search.`,
            },
          ],
        };
      } catch (error) {
        return toToolError(error, "add_supplier_document");
      }
    },
  );
}
