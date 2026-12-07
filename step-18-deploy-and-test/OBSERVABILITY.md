# Observability Guide (`learn-mcp-step-17`)

Where to look and what to filter when Stockroom's MCP server behaves unexpectedly in production or staging.

## 1. Configuration (`wrangler.jsonc`)

Workers Logs and Workers Traces are enabled at 100% sampling (`head_sampling_rate: 1`) with `redact_query_string: true` so OAuth codes and query parameters are never persisted in request URL logs:

- **Logs:** `observability.logs.enabled = true`, `invocation_logs = true`, `persist = true`
- **Traces:** `observability.traces.enabled = true`, `persist = true`

## 2. Structured Log Events

Every log line is emitted as single-line JSON and scrubbed by `redactObservabilityText` (`src/observability/redact.ts`) to strip PostgreSQL connection strings, `Bearer` tokens, JWTs, secret key-value pairs, and email addresses.

### Tool calls (`event: "mcp_tool_call"`)

Emitted automatically for every registered MCP tool via `instrumentMcpServer` (`src/observability/instrument.ts`):

| Field | Purpose |
| --- | --- |
| `tool` | Registered MCP tool name (e.g. `list_orders`, `create_order`) |
| `orgId` | Verified company (`organization.id`) from token + D1 check |
| `userId` | Verified user ID (`sub`) |
| `requestId` | Per-request UUID correlating auth, tool, and downstream logs |
| `traceId` / `spanId` | Trace correlation IDs linking the tool call to child spans |
| `tier` / `role` | `shared` or `enterprise`; `admin` or `member` |
| `durationMs` | Total tool execution duration in milliseconds |
| `result` | `"ok"`, `"error"`, or `"input_required"` |
| `errorType` | `null` on success, or low-cardinality class (`RateLimited`, `Forbidden`, `NotFound`, `ValidationError`, `ConfirmationError`, `SalesDatabaseError`, `ToolError`) |

### Trace spans (`event: "trace_span"`)

Emitted by `withSpan` (`src/observability/tracing.ts`) with `traceId`, `spanId`, `parentSpanId`, `component`, `durationMs`, `status`, and `errorType`:

| Component | Span Names | Source |
| --- | --- | --- |
| `mcp` | `mcp.tool.<tool_name>` | `src/observability/instrument.ts` |
| `db` | `db.neon.transaction` | `src/db/client.ts` (`forTenant`) |
| `queue` | `queue.order_imports.send_batch`, `queue.order_imports.consume`, `queue.events.send`, `queue.events.consume` | `src/tools/bulk-import-orders.ts`, `src/queues/imports.ts`, `src/events/emitter.ts`, `src/queues/events.ts` |
| `workflow` | `workflow.sales_report.start`, `workflow.sales_report.get_status`, `workflow.sales_report.send_approval`, `workflow.sales_report.send_confirmation`, `workflow.sales_report.terminate` | `src/workflows/client.ts` |

### Auth, security, and tenancy events

- `mcp_request_authorized` / `mcp_token_rejected` / `mcp_auth_denied` (`src/index.ts`)
- `mcp_tool_audit` (`src/security/audit.ts`) — security-relevant outcomes (`allowed`, `denied`, `refused`, `input_required`, `rate_limited`, `error`)

## 3. Where to Look When Something Breaks

1. **A user says "a tool failed" or returned an error:**
   - Open **Cloudflare Dashboard → Workers & Pages → `learn-mcp-step-17` → Logs**.
   - Filter by `event = "mcp_tool_call"` and `result = "error"` (or `orgId = "<company-id>"`).
   - Grab the `requestId` and `traceId`, then remove the `result` filter and filter by `traceId = "<id>"` to see the exact `db.neon.transaction`, `queue.*`, or `workflow.*` span that failed.
2. **A tool is slow or timing out:**
   - Open **Traces** in the Cloudflare Dashboard for `learn-mcp-step-17` and sort by duration.
   - Check whether the time is spent in `db.neon.transaction` (Neon/Hyperdrive), `queue.*`, `workflow.*`, or Workers AI embeddings.
3. **A bulk import or sales report stalled:**
   - Filter Workers Logs by `component = "queue"` or `component = "workflow"` and the `orgId` or `importId` / `reportId`.
   - Check Cloudflare **Queues** metrics for `order-imports-step-17-dlq` and `events-step-17-dlq` dead-letter queue depth.
4. **CPU time, error rate, or request spikes:**
   - Open **Metrics & Analytics** for `learn-mcp-step-17` to inspect request volume, 4xx/5xx rates, p99 CPU time, and Durable Object / Queue / Workflow invocations.
5. **Local debugging:**
   - Run `npm run dev` and inspect live JSON logs in the terminal, or call `/mcp` through the **MCP Inspector** (`npx @modelcontextprotocol/inspector`).
