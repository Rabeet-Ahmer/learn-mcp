import type { CallToolResult } from "@modelcontextprotocol/server";
import { SalesDatabaseError } from "../db/client.js";
import { EmbeddingError } from "../retrieval/embeddings.js";
import { redactSecrets } from "../security/secrets.js";
import { TenantScopeError } from "../tenant/helpers.js";

/** Builds a recoverable MCP tool error result instead of throwing out of a handler. */
export function toolError(message: string): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: redactSecrets(message) }],
  };
}

/** Converts store/database exceptions into actionable tool errors for the model. */
export function toToolError(error: unknown, fallbackMessage: string): CallToolResult {
  if (
    error instanceof SalesDatabaseError ||
    error instanceof TenantScopeError ||
    error instanceof EmbeddingError
  ) {
    return toolError(error.message);
  }
  return toolError(fallbackMessage);
}
