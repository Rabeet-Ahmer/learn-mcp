import type { TenantContext } from "../tenant/context.js";
import { logTenantEvent } from "../tenant/logger.js";
import { redactSecrets } from "./secrets.js";

export type ToolAuditOutcome =
  | "allowed"
  | "denied"
  | "refused"
  | "input_required"
  | "rate_limited"
  | "error";

export interface AuditToolCallParams {
  ctx: Pick<TenantContext, "requestId" | "orgId" | "userId" | "tier" | "role" | "clientId">;
  tool: string;
  outcome: ToolAuditOutcome;
  reason?: string;
}

/**
 * Emits a structured audit log entry for every MCP tool call.
 * Records only identity metadata, tool name, timestamp, and outcome—never
 * secrets, tokens, or full personal/business data.
 */
export function auditToolCall(params: AuditToolCallParams): void {
  const level =
    params.outcome === "denied" || params.outcome === "rate_limited"
      ? "warn"
      : params.outcome === "error"
        ? "error"
        : "info";

  logTenantEvent(level, "mcp_tool_audit", {
    requestId: params.ctx.requestId,
    orgId: params.ctx.orgId,
    userId: params.ctx.userId,
    tier: params.ctx.tier,
    role: params.ctx.role,
    clientId: params.ctx.clientId || null,
    tool: params.tool,
    outcome: params.outcome,
    ...(params.reason ? { reason: redactSecrets(params.reason).slice(0, 200) } : {}),
  });
}
