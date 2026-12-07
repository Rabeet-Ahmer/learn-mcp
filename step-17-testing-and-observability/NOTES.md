**Live MCP URL:** https://learn-mcp-step-17.rabeetdev.workers.dev/mcp

# Step 17: Testing, Evals and Observability — Notes

## What I Built

- **Workers Logs, OpenTelemetry Tracing, & Redaction (`wrangler.jsonc`, `src/observability/`, `OBSERVABILITY.md`):** I renamed the Worker to `learn-mcp-step-17` (`compatibility_date: 2026-12-05`) with dedicated `order-imports-step-17` and `events-step-17` queues, enabled Cloudflare Workers Logs and Traces (`head_sampling_rate: 1`, `redact_query_string: true`, `invocation_logs: true`, `persist: true`), and built `instrument.ts`, `logger.ts`, `tracing.ts`, and `redact.ts` so every tool call emits a structured `mcp_tool_call` JSON log (`tool`, `userId`, `orgId`, `requestId`, `durationMs`, `result`, `errorType`) and `withSpan` traces Neon transactions (`db.neon.transaction`), Queues (`queue.order_imports.*`, `queue.events.*`), and Workflows (`workflow.sales_report.*`) without secrets or PII. Documented log fields, spans, and troubleshooting in `OBSERVABILITY.md`.
- **Expanded Test Suite (`test/` & `tests/tenancy/`):** I added `test/observability.test.ts`, `test/mcp-integration.test.ts`, and `test/evals.test.ts` alongside the existing unit, security, events, Durable Object, widget, and cross-tenant isolation tests.
- **Automated Evals & Manual Pass (`evals/prompts.json`, `scripts/run-evals.ts`, `evals/manual-pass.md`):** I created 30 realistic `sales_manager` and `sales_staff` prompts in `evals/prompts.json`, built `npm run evals` (`scripts/run-evals.ts`, supporting Cloudflare Workers AI, Ollama, OpenAI-compatible endpoints, and Anthropic's MCP connector), and set up `evals/manual-pass.md`.
- **CI Workflow (`.github/workflows/ci.yml`):** I added a GitHub Actions workflow running `npm run typecheck`, `npm test` (including cross-tenant isolation), and `npm run evals -- --validate` on every push and pull request.

## What I Learned

In this step, I learned how structured JSON logging and OpenTelemetry spans (`withSpan`) make debugging across MCP tool calls, Neon transactions, Queues, and Workflows straightforward without exposing secrets or PII. I also learned how automated evals catch subtle tool-selection and argument-extraction issues—like overlapping descriptions between `get_sales_summary` and `answer_business_question`, or `memberEmail` vs. `memberId` confusion in `remove_member`—so sharpening tool descriptions directly improves model accuracy.

## How to Confirm Observability, Evals, and CI

1. **Cloudflare Logs & Traces:** In the Cloudflare dashboard under **Workers & Pages -> `learn-mcp-step-17` -> Logs / Traces**, every MCP call records `mcp_tool_call` fields (`tool`, `userId`, `orgId`, `requestId`, `durationMs`, `result`) and child spans for Neon, Queues, and Workflows, following the guide in `OBSERVABILITY.md`.
2. **Automated Evals (`npm run evals`):** Running `npm run evals` against the live `/mcp` endpoint with Cloudflare Workers AI (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`) scored **26/30 (86.7%)** in Round 1 (30/30 tool selection, 4 argument mismatches) and **25/30 (83.3%)** in Round 2 with `Actual args` logging. After sharpening `get_sales_summary`, `answer_business_question`, and `remove_member` descriptions, aligning `evals/prompts.json`, and normalizing stringified JSON numbers/arrays in `scripts/run-evals.ts`, Round 3 hit Workers AI's 10,000 daily free neuron limit (`HTTP 429`) and is ready to re-run once quota resets (or via `OLLAMA_MODEL` / `EVAL_API_URL` / `ANTHROPIC_API_KEY`).
3. **CI Pipeline:** `.github/workflows/ci.yml` runs `npm run typecheck`, `npm test`, and `npm run evals -- --validate` on `ubuntu-latest` for every push and PR.

## Verification Results

- `npx tsc`, `npm run eval:retrieval -- --test`, and `npm run evals -- --validate`: all passed locally. (`vitest run` requires the Visual C++ Redistributable on Windows to boot `workerd.exe`, and runs in GitHub Actions `ubuntu-latest` CI.)
- Live deploy (`https://learn-mcp-step-17.rabeetdev.workers.dev`): `GET /.well-known/oauth-protected-resource/mcp` returned `200`, and unauthenticated `POST /mcp` returned `401`.
- Live PKCE OAuth verification: `tools/list` returned 29 tools, and live `tools/call` executions (`get_company_settings`, `list_orders`, `get_sales_summary`, `show_order_form`) all returned HTTP `200` with `isError=false`.

## Testing in Claude and ChatGPT

Connect `https://learn-mcp-step-17.rabeetdev.workers.dev/mcp` in **Claude** (`claude.ai` / Claude Desktop) and **ChatGPT** (Developer Mode / ChatGPT Plugins) and run the manual pass in `evals/manual-pass.md`.

Use these natural prompts to check tool selection and trace generation:

1. **Company settings & orders:**
   > What are our current company settings, and can you show me our recent orders?

   Expect `get_company_settings` and `list_orders` to run cleanly and emit `mcp_tool_call` logs and `db.neon.transaction` spans.
2. **Sales summary vs. policy Q&A:**
   > Give me a sales summary for this quarter, and also tell me the maximum discount for a new customer.

   Expect `get_sales_summary` for the numerical breakdown and `answer_business_question` / `search_sales_policy` for the policy rule—without confusing the two.
3. **Pull up a blank order form:**
   > Open a blank order form so I can enter a new order.

   Expect `show_order_form` to render the `OrderForm` widget cleanly.
