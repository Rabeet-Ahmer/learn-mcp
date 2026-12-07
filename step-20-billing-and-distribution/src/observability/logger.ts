import type { TenantContext } from "../tenant/context.js";
import { redactObservabilityText } from "./redact.js";
import { getCurrentTraceContext } from "./tracing.js";

export type ToolCallOutcome = "ok" | "error" | "input_required";

export interface ToolCallLogParams {
  tool: string;
  ctx?: Pick<TenantContext, "requestId" | "orgId" | "userId" | "tier" | "role">;
  durationMs: number;
  result: ToolCallOutcome;
  errorType: string | null;
}

/**
 * Classifies a recoverable tool error message into a low-cardinality `errorType`
 * for Workers Logs filtering and metrics without leaking row values or PII.
 */
export function classifyToolError(message: string, thrown?: unknown): string {
  if (thrown instanceof Error && thrown.name) {
    return thrown.name;
  }
  const lower = message.toLowerCase();
  if (lower.includes("rate limit") || lower.includes("too many write")) {
    return "RateLimited";
  }
  if (
    lower.includes("admin") ||
    lower.includes("forbidden") ||
    lower.includes("permission") ||
    lower.includes("scope")
  ) {
    return "Forbidden";
  }
  if (lower.includes("not found") || lower.includes("no active draft")) {
    return "NotFound";
  }
  if (lower.includes("invalid") || lower.includes("must be") || lower.includes("required")) {
    return "ValidationError";
  }
  if (lower.includes("confirm") || lower.includes("expired") || lower.includes("signature")) {
    return "ConfirmationError";
  }
  return "ToolError";
}

/**
 * Emits a structured JSON log line for every MCP tool call.
 * Includes only `tool`, `userId`, `orgId`, `requestId`, `durationMs`, `result`,
 * and `errorType` (plus trace correlation IDs)—never secrets or personal data.
 */
export function logToolCall(params: ToolCallLogParams): void {
  const trace = getCurrentTraceContext();
  const payload = redactObservabilityText(
    JSON.stringify({
      ts: new Date().toISOString(),
      level: params.result === "error" ? "warn" : "info",
      event: "mcp_tool_call",
      tool: params.tool,
      userId: params.ctx?.userId ?? trace?.userId ?? null,
      orgId: params.ctx?.orgId ?? trace?.orgId ?? null,
      requestId: params.ctx?.requestId ?? trace?.requestId ?? null,
      tier: params.ctx?.tier ?? trace?.tier ?? null,
      role: params.ctx?.role ?? null,
      traceId: trace?.traceId ?? null,
      spanId: trace?.spanId ?? null,
      durationMs: Math.max(0, Math.round(params.durationMs)),
      result: params.result,
      errorType: params.errorType,
    }),
  );

  if (params.result === "error") {
    console.warn(payload);
  } else {
    console.log(payload);
  }
}
