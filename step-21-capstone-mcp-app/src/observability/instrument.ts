import type { McpServer } from "@modelcontextprotocol/server";
import { requireTenantContext, type TenantContext } from "../tenant/context.js";
import { classifyToolError, logToolCall, type ToolCallOutcome } from "./logger.js";
import { withSpan } from "./tracing.js";

function extractToolText(result: unknown): string {
  if (!result || typeof result !== "object") {
    return "";
  }
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) {
    return "";
  }
  const first = content[0];
  if (first && typeof first === "object" && "text" in first && typeof first.text === "string") {
    return first.text;
  }
  return "";
}

function inspectToolOutcome(result: unknown): { outcome: ToolCallOutcome; errorType: string | null } {
  if (!result || typeof result !== "object") {
    return { outcome: "ok", errorType: null };
  }
  const record = result as {
    isError?: boolean;
    structuredContent?: { status?: unknown };
  };
  if (record.isError) {
    return {
      outcome: "error",
      errorType: classifyToolError(extractToolText(result)),
    };
  }
  if (record.structuredContent?.status === "input_required") {
    return { outcome: "input_required", errorType: null };
  }
  return { outcome: "ok", errorType: null };
}

/**
 * Wraps `server.registerTool` once on each per-request `McpServer` so every
 * tool (including `registerAppTool` widgets) is automatically timed, traced in
 * a `mcp.tool.<name>` span, and logged as structured JSON without secrets or PII.
 */
export function instrumentMcpServer(server: McpServer): McpServer {
  const originalRegisterTool = server.registerTool.bind(server);

  server.registerTool = ((
    name: string,
    config: unknown,
    cb: (...args: unknown[]) => Promise<unknown> | unknown,
  ) => {
    const wrappedCb = async (...args: unknown[]) => {
      let ctx: TenantContext | undefined;
      try {
        ctx = requireTenantContext();
      } catch {
        ctx = undefined;
      }
      const startedAt = Date.now();
      let outcome: ToolCallOutcome = "ok";
      let errorType: string | null = null;

      try {
        const result = await withSpan(
          {
            name: `mcp.tool.${name}`,
            component: "mcp",
            requestId: ctx?.requestId,
            orgId: ctx?.orgId,
            userId: ctx?.userId,
            tier: ctx?.tier,
            attributes: { tool: name },
          },
          async () => await cb(...args),
        );
        const inspected = inspectToolOutcome(result);
        outcome = inspected.outcome;
        errorType = inspected.errorType;
        return result;
      } catch (error) {
        outcome = "error";
        errorType = classifyToolError(
          error instanceof Error ? error.message : "unknown",
          error,
        );
        throw error;
      } finally {
        logToolCall({
          tool: name,
          ctx,
          durationMs: Date.now() - startedAt,
          result: outcome,
          errorType,
        });
      }
    };

    return (originalRegisterTool as (...params: unknown[]) => unknown)(name, config, wrappedCb);
  }) as typeof server.registerTool;

  return server;
}
