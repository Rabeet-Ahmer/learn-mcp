import { AsyncLocalStorage } from "node:async_hooks";
import type { IsolationTier } from "../tenant/helpers.js";
import { redactObservabilityText } from "./redact.js";

export type SpanComponent = "mcp" | "db" | "queue" | "workflow" | "durable_object" | "ai";

export interface TraceContext {
  traceId: string;
  spanId: string;
  requestId: string;
  orgId?: string;
  userId?: string;
  tier?: IsolationTier;
}

export interface SpanOptions {
  name: string;
  component: SpanComponent;
  requestId?: string;
  orgId?: string;
  userId?: string;
  tier?: IsolationTier;
  attributes?: Record<string, string | number | boolean | null | undefined>;
}

const traceStorage = new AsyncLocalStorage<TraceContext>();

export function getCurrentTraceContext(): TraceContext | undefined {
  return traceStorage.getStore();
}

export function runWithTraceContext<T>(ctx: TraceContext, fn: () => T): T {
  return traceStorage.run(ctx, fn);
}

function generateHexId(bytes: number): string {
  const buf = crypto.getRandomValues(new Uint8Array(bytes));
  return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
}

function sanitizeAttributes(
  attrs: Record<string, string | number | boolean | null | undefined> | undefined,
): Record<string, string | number | boolean | null> {
  if (!attrs) {
    return {};
  }
  const clean: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined) {
      continue;
    }
    clean[key] = typeof value === "string" ? redactObservabilityText(value).slice(0, 200) : value;
  }
  return clean;
}

/**
 * Executes an async operation inside a structured trace span, propagating
 * `traceId` and `parentSpanId` via AsyncLocalStorage and emitting a structured
 * JSON `trace_span` log line that Cloudflare Workers Logs indexes alongside
 * Workers Traces.
 */
export async function withSpan<T>(options: SpanOptions, fn: () => Promise<T>): Promise<T> {
  const parent = traceStorage.getStore();
  const traceId = parent?.traceId ?? generateHexId(16);
  const spanId = generateHexId(8);
  const parentSpanId = parent?.spanId ?? null;
  const requestId = options.requestId ?? parent?.requestId ?? crypto.randomUUID();
  const orgId = options.orgId ?? parent?.orgId;
  const userId = options.userId ?? parent?.userId;
  const tier = options.tier ?? parent?.tier;

  const startedAt = Date.now();
  let status: "ok" | "error" = "ok";
  let errorType: string | null = null;

  const childContext: TraceContext = {
    traceId,
    spanId,
    requestId,
    orgId,
    userId,
    tier,
  };

  try {
    return await traceStorage.run(childContext, fn);
  } catch (error) {
    status = "error";
    errorType = error instanceof Error ? error.name || "Error" : "UnknownError";
    throw error;
  } finally {
    const durationMs = Math.max(0, Date.now() - startedAt);
    const entry = redactObservabilityText(
      JSON.stringify({
        ts: new Date().toISOString(),
        level: status === "error" ? "error" : "info",
        event: "trace_span",
        traceId,
        spanId,
        parentSpanId,
        span: options.name,
        component: options.component,
        requestId,
        orgId: orgId ?? null,
        userId: userId ?? null,
        tier: tier ?? null,
        durationMs,
        status,
        errorType,
        ...sanitizeAttributes(options.attributes),
      }),
    );

    if (status === "error") {
      console.error(entry);
    } else {
      console.log(entry);
    }
  }
}
