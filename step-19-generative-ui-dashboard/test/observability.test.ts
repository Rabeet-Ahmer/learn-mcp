import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { classifyToolError } from "../src/observability/logger.js";
import { redactObservabilityText } from "../src/observability/redact.js";
import { getCurrentTraceContext, withSpan } from "../src/observability/tracing.js";

function parseJsonLogs(spy: ReturnType<typeof vi.spyOn>): Array<Record<string, unknown>> {
  const entries: Array<Record<string, unknown>> = [];
  for (const call of spy.mock.calls) {
    const first = call[0];
    if (typeof first !== "string" || !first.startsWith("{")) {
      continue;
    }
    try {
      entries.push(JSON.parse(first) as Record<string, unknown>);
    } catch {
      // Ignore non-JSON log lines
    }
  }
  return entries;
}

describe("Observability: structured logs, traces, and PII/secret redaction", () => {
  beforeAll(async () => {
    const migrations = (env as unknown as { TEST_MIGRATIONS?: D1Migration[] }).TEST_MIGRATIONS;
    if (migrations) {
      await applyD1Migrations(env.AUTH_DB, migrations);
    }
  });

  it("redacts secrets, connection strings, JWTs, and email addresses from observability text", () => {
    const raw =
      "User alice@stockroom.test failed with postgresql://user:pass@ep.neon.tech/neondb " +
      "and Bearer secret-token-123456789 and BETTER_AUTH_SECRET=supersecretvalue";
    const scrubbed = redactObservabilityText(raw);

    expect(scrubbed).not.toContain("alice@stockroom.test");
    expect(scrubbed).not.toContain("user:pass@ep.neon.tech");
    expect(scrubbed).not.toContain("secret-token-123456789");
    expect(scrubbed).not.toContain("supersecretvalue");
    expect(scrubbed).toContain("[REDACTED_EMAIL]");
    expect(scrubbed).toContain("postgresql://[REDACTED]");
    expect(scrubbed).toContain("Bearer [REDACTED]");
  });

  it("classifies recoverable tool errors into low-cardinality errorType values", () => {
    expect(classifyToolError("Rate limit exceeded: too many write calls")).toBe("RateLimited");
    expect(classifyToolError("Only a company admin can invite members.")).toBe("Forbidden");
    expect(classifyToolError("Order not found for this company.")).toBe("NotFound");
    expect(classifyToolError("Invalid fromDate value.")).toBe("ValidationError");
    expect(classifyToolError("Confirmation token expired.")).toBe("ConfirmationError");
    expect(classifyToolError("Something unexpected happened.")).toBe("ToolError");
    expect(classifyToolError("db fail", new TypeError("bad"))).toBe("TypeError");
  });

  it("propagates traceId and parentSpanId across nested spans and scrubs attributes", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await withSpan(
        {
          name: "mcp.tool.create_order",
          component: "mcp",
          requestId: "req_123",
          orgId: "org_alpha",
          userId: "usr_alice",
          tier: "shared",
          attributes: { customerEmail: "alice@stockroom.test" },
        },
        async () => {
          const parent = getCurrentTraceContext();
          expect(parent?.traceId).toBeTruthy();
          expect(parent?.spanId).toBeTruthy();

          await withSpan(
            {
              name: "db.neon.transaction",
              component: "db",
            },
            async () => {
              const child = getCurrentTraceContext();
              expect(child?.traceId).toBe(parent?.traceId);
              expect(child?.orgId).toBe("org_alpha");
              return "ok";
            },
          );

          await expect(
            withSpan(
              {
                name: "queue.events.send",
                component: "queue",
              },
              async () => {
                throw new RangeError("queue unavailable");
              },
            ),
          ).rejects.toThrow("queue unavailable");
        },
      );

      const okSpans = parseJsonLogs(logSpy).filter((e) => e.event === "trace_span");
      const errSpans = parseJsonLogs(errSpy).filter((e) => e.event === "trace_span");

      const dbSpan = okSpans.find((s) => s.span === "db.neon.transaction");
      const rootSpan = okSpans.find((s) => s.span === "mcp.tool.create_order");
      const queueSpan = errSpans.find((s) => s.span === "queue.events.send");

      expect(rootSpan).toBeTruthy();
      expect(dbSpan).toBeTruthy();
      expect(queueSpan).toBeTruthy();

      expect(dbSpan?.traceId).toBe(rootSpan?.traceId);
      expect(dbSpan?.parentSpanId).toBe(rootSpan?.spanId);
      expect(queueSpan?.traceId).toBe(rootSpan?.traceId);
      expect(queueSpan?.parentSpanId).toBe(rootSpan?.spanId);
      expect(queueSpan?.status).toBe("error");
      expect(queueSpan?.errorType).toBe("RangeError");
      expect(rootSpan?.customerEmail).toBe("[REDACTED_EMAIL]");
      expect(typeof rootSpan?.durationMs).toBe("number");
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  it("blocks unauthenticated /mcp requests while keeping 401 responses free of secrets", async () => {
    const res = await exports.default.fetch("http://localhost/mcp", {
      method: "POST",
      headers: {
        Host: "localhost",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      }),
    });
    expect(res.status).toBe(401);
    const body = await res.text();
    expect(body).not.toContain("BETTER_AUTH_SECRET");
    expect(body).not.toContain("postgresql://");
  });
});
