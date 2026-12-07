import type { CallToolResult } from "@modelcontextprotocol/server";
import { checkReadRateLimit, checkWriteRateLimit } from "../durable-objects/client.js";
import type { TenantContext } from "../tenant/context.js";
import { toolError } from "../tools/errors.js";
import { auditToolCall } from "./audit.js";
import { checkToolScope, type McpScope } from "./scopes.js";

export interface GuardToolOptions {
  tool: string;
  scope: McpScope;
  adminOnly?: boolean;
  rateLimit?: "read" | "write" | "none";
}

/**
 * Enforces per-tool OAuth scope, optional admin role check, and per-user
 * Durable Object rate limiting, recording an audit entry on any denial.
 *
 * Returns `null` when the caller is authorized to proceed, or a recoverable
 * `CallToolResult` error when denied or rate-limited.
 */
export async function guardToolAccess(
  ctx: TenantContext,
  options: GuardToolOptions,
): Promise<CallToolResult | null> {
  const scopeError = checkToolScope(ctx, options.scope);
  if (scopeError) {
    auditToolCall({
      ctx,
      tool: options.tool,
      outcome: "denied",
      reason: `missing_scope:${options.scope}`,
    });
    return toolError(scopeError);
  }

  if (options.adminOnly && ctx.role !== "admin") {
    auditToolCall({
      ctx,
      tool: options.tool,
      outcome: "denied",
      reason: "admin_role_required",
    });
    return toolError(
      `Forbidden (403): Only company admins can call ${options.tool}. Your current role in this company is '${ctx.role}'.`,
    );
  }

  const limitKind =
    options.rateLimit ?? (options.scope === "mcp:read" ? "read" : "write");

  if (limitKind === "write") {
    const limited = await checkWriteRateLimit(ctx);
    if (limited) {
      auditToolCall({ ctx, tool: options.tool, outcome: "rate_limited", reason: "write_limit" });
      return toolError(limited);
    }
  } else if (limitKind === "read") {
    const limited = await checkReadRateLimit(ctx);
    if (limited) {
      auditToolCall({ ctx, tool: options.tool, outcome: "rate_limited", reason: "read_limit" });
      return toolError(limited);
    }
  }

  return null;
}
