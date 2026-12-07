**Live MCP URL:** https://learn-mcp-step-14.rabeetdev.workers.dev/mcp

# Step 14: Long-Running Work with Tasks — Notes

## What I Built

- **MCP Tasks Extension (`src/tasks/extension.ts`):** I implemented `io.modelcontextprotocol/tasks`, registering `tasks/get`, `tasks/cancel`, `tasks/update`, `tasks/list`, and `tasks/result` with explicit Zod parameter schemas so they work on both `2026-07-28` and `2025-11-25` clients.
- **`generate_sales_report` Task Tool & `TaskStatus` Widget:** I added `generate_sales_report` (`src/tools/generate-sales-report.ts`) backed by `GenerateSalesReportWorkflow` and linked it to `TaskStatus` (`widgets/task-status/main.tsx`, `ui://stockroom/task-status.html`) so long-running report generation returns a `taskId` (`rpt_...`) immediately while progress renders in chat.
- **Multi-Year Confirmation & Cancellation (`db/migrations/0011_sales_report_tasks.sql`):** I extended `sales_reports` with `'input_required'`, `from_date`, `to_date`, `span_days`, `estimated_orders`, `input_requests`, and cancellation metadata. Reports spanning more than one year (`> 366` days) pause in `input_required` with an elicitation form showing day span and estimated order count, wait via `step.waitForEvent("wait-for-large-range-confirmation")`, and re-check the starter's D1 membership when confirmation arrives (cancelling with a clear reason if removed). `tasks/cancel` terminates the Workflow instance cleanly.
- **Step 13 Fallback & Client Compatibility:** I kept `start_sales_report`, `get_report_status`, and `approve_report` registered so clients without Tasks support still have the full report workflow.

## What I Learned

In this step, I learned how the MCP Tasks extension (`io.modelcontextprotocol/tasks`) layers standard async task lifecycle methods (`tasks/get`, `tasks/update`, `tasks/cancel`, `tasks/result`) onto a durable Cloudflare Workflow. I also learned how a running task can pause in `input_required` to ask the user for confirmation on expensive multi-year queries and resume via `tasks/update`, why re-checking D1 membership after a human pause is critical, and how keeping Step 13's tools ensures graceful fallback while client support for Tasks rolls out.

## How to Confirm Tasks, Client Support, and Tenant Isolation

1. **Deployment & Neon Setup:** Deployed `learn-mcp-step-14` (`https://learn-mcp-step-14.rabeetdev.workers.dev`) with `BETTER_AUTH_SECRET`, queues `order-imports-step-14` / `order-imports-step-14-dlq`, and dedicated `shared` and `enterprise` Hyperdrive configs (`caching-disabled`) pointing at Neon branch `step-13` with additive migration `0011_sales_report_tasks.sql` (reused to stay within Neon's 10-branch limit).
2. **Client Support Status:** Per the MCP Extensions client support matrix, `io.modelcontextprotocol/tasks` reached GA on November 24, 2026 for Claude Pro, Max, and Ultra plans (rolling out to Team and Enterprise), while ChatGPT and other clients vary—falling back to `start_sales_report`, `get_report_status`, and `approve_report` where needed.
3. **Tenant Isolation:** `tasks/get`, `tasks/cancel`, and `tasks/update` all scope lookups by the caller's verified company; calling any of them with another company's `taskId` returns `"Task ... was not found for your company."`

## Verification Results

- `npx tsc --noEmit`: passed (0 errors).
- `npm run db:migrate:all`: applied `0011_sales_report_tasks.sql` on both `shared` (`neondb`) and `enterprise` (`stockroom_enterprise`) databases (11 migrations recorded).
- `npm run test:rls`: passed on both databases across all 15 business tables + all 3 planted-bug checks.
- `npm run eval:retrieval -- --test`: policy `10/10`, abstentions `2/2`, products `7/8` at threshold `0.4` (PASS).
- `npm run deploy`: live `learn-mcp-step-14` deployed at `https://learn-mcp-step-14.rabeetdev.workers.dev`.
- **Local Vitest environment note:** `test/server.test.ts` and `test/widgets.test.ts` were added for `server/discover`, task lifecycle, cross-tenant refusal, `tasks/cancel`, and `input_required` authority checks, but `workerd.exe` exited locally with `-1073741515` (`STATUS_DLL_NOT_FOUND`, missing VC++ runtime DLL on this machine); run `npm run test:unit` in CI or a machine with the VC++ Redistributable installed.

## Testing in Claude and ChatGPT

Connect `https://learn-mcp-step-14.rabeetdev.workers.dev/mcp` in **Claude** (`claude.ai` / Claude Desktop), **ChatGPT**, or **MCP Inspector**.

Use these natural prompts in each client:

1. **Standard 1-year report task:**
   > Generate a sales report for 2026 and show me its progress as it runs.

   Expect an immediate task handle (`resultType: "task"`) and the `TaskStatus` widget auto-refreshing until `completed` with the summary, monthly breakdown, and top products/customers.
2. **Multi-year report confirmation (`input_required`):**
   > Can you build a sales report covering January 1, 2025 through June 30, 2026?

   Expect the task to pause in `input_required` showing the day span and estimated order count, then resume (`working`) and complete once you confirm.
3. **Cancel a running task:**
   > Start a new sales report for 2026, then cancel it before it finishes.

   Expect the task status to become `cancelled` and `npx wrangler workflows instances describe generate-sales-report <taskId>` to show the Workflow terminated.
4. **Cross-tenant task isolation:**
   > (Signed in to Company B) Check the status or cancel a report task ID from Company A.

   Expect `"Task ... was not found for your company."`
5. **Fallback in clients without Tasks:**
   > (In a client without Tasks support) Start a 2026 sales report, check its status, and approve it.

   Expect the Step 13 report flow (`start_sales_report` -> `get_report_status` -> `approve_report`) to work end to end.
