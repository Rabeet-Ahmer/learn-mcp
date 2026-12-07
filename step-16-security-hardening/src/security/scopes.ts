import type { TenantContext } from "../tenant/context.js";

/** Least-privilege OAuth scopes enforced per MCP tool. */
export type McpScope = "mcp:read" | "mcp:write" | "mcp:admin";

export const ALL_MCP_SCOPES: readonly McpScope[] = [
  "mcp:read",
  "mcp:write",
  "mcp:admin",
];

/**
 * Checks whether the caller's verified token grants the required scope.
 * `mcp:admin` implies `mcp:write` and `mcp:read`; `mcp:write` implies `mcp:read`.
 *
 * Returns `null` if authorized, or a clear `Forbidden (403)` message if denied.
 */
export function checkToolScope(
  ctx: Pick<TenantContext, "scopes">,
  required: McpScope,
): string | null {
  const granted = new Set(ctx.scopes);
  const hasScope =
    required === "mcp:admin"
      ? granted.has("mcp:admin")
      : required === "mcp:write"
        ? granted.has("mcp:write") || granted.has("mcp:admin")
        : granted.has("mcp:read") || granted.has("mcp:write") || granted.has("mcp:admin");

  if (!hasScope) {
    return `Forbidden (403): Access token lacks required scope '${required}'. Re-authenticate with '${required}' to call this tool.`;
  }
  return null;
}
