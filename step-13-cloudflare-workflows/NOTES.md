**Live MCP URL:** https://learn-mcp-step-13.rabeetdev.workers.dev/mcp

# Step 13: Durable Jobs with Cloudflare Workflows — Notes

## What I Built

- **`GenerateSalesReportWorkflow` (`SALES_REPORT_WORKFLOW` / `generate-sales-report`):** I added the Workflow class in the same Worker (`learn-mcp-step-13`) and exported it from `src/index.ts`, using the report ID (`rpt_` + 12 hex chars) as the Workflow instance ID so status and approval tools look it up directly.
- **Report Schema & Tools (`db/migrations/0010_sales_reports.sql`, `src/server.ts`):** I added `sales_reports` and `sales_report_events` with forced RLS across both `shared` (`neondb`) and `enterprise` (`stockroom_enterprise`) databases, plus `start_sales_report` (counts toward the Step 11 write rate limit), `get_report_status` (`cacheScope: "private"`), and admin-only `approve_report`.
- **Durable Paging, Pause & Approval Flow:** The Workflow runs idempotent steps: `load-tenant`, `read-orders-page-N` (keyset paging by `order_id` up to `MAX_REPORT_PAGES = 500`, aggregating integer paisa per page in Postgres to stay well under the 1 MiB step-result limit and avoid floating-point drift), `combine-and-save-report`, `pause-before-approval` (`step.sleep` for 2 seconds), `wait-for-approval` (`step.waitForEvent("sales-report-approval")` with a 7-day timeout that refuses on expiry), and `publish-report` (re-checking both the approver's admin role and the starter's membership in D1 right before publishing).
- **Timestamp Serialization Fix (`src/reports/store.ts`):** After the first live approval (`rpt_6b048afe6c37`) exposed `approvedAt: expected string, received Date`, I cast `approved_at::text` in `REPORT_COLUMNS` and normalized every timestamp in `mapReportRow` with a regression test so `pg` `Date` objects never reach output schemas.

## What I Learned

In this step, I learned how Cloudflare Workflows make multi-step jobs durable across retries, sleeps, and multi-day human approvals without holding Worker CPU or losing progress. I also learned why each step must be safe to retry (`ON CONFLICT DO NOTHING`, monotonic `GREATEST` progress, and `COALESCE(published_at, now())`), why aggregating pages in Postgres with integer currency units avoids both step-size limits and rounding drift, and why re-checking both the starter and approver in D1 right before publishing enforces authority at run time.

## How to Confirm Workflows, Retries, and Tenant Isolation

1. **Neon Branch (`step-13`), Hyperdrive, & Queues:** Deployed on Neon branch `step-13` (created from `step-12`) with dedicated `shared` and `enterprise` Hyperdrive configs (`caching-disabled`) and step-specific queues (`order-imports-step-13` and `order-imports-step-13-dlq`, since Step 12 owns `order-imports`).
2. **Inspecting Workflows & Retries:** In the Cloudflare dashboard under **Workers & Pages -> Workflows -> `generate-sales-report`**, or via `npx wrangler workflows instances describe generate-sales-report <reportId>`, each step's status, result, and attempt count (`retries: { limit: 5, delay: "10 seconds", backoff: "exponential" }`) are visible. Instances in `waiting_for_approval` hold no CPU and do not consume concurrency slots.
3. **Tenant Isolation:** `start_sales_report` passes a verified Step 7 `TenantEnvelope` (`orgId`, `userId`, `requestId`) into the Workflow, every query runs through `forTenant` + explicit `org_id` filters, and `get_report_status` / `approve_report` scope lookups to the caller's company so guessed IDs return "not found for your company."

## Verification Results

- `npx tsc --noEmit`: passed (0 errors).
- `npm run test:unit`: 6 test files passed, 51/51 tests passed (`vitest.config.ts` sets `remoteBindings: false` so tests run locally).
- `npm run db:migrate:all`: applied `0010_sales_reports.sql` on both `shared` and `enterprise` databases (Neon branch `step-13`).
- `npm run test:rls`: passed on both databases across all 15 business tables (including `sales_reports` and `sales_report_events`), catching all 3 planted bugs.
- `npm run eval:retrieval`: policy `10/10`, abstentions `2/2`, products `7/8` (PASS at threshold `0.4`).
- `npx wrangler deploy --dry-run` & live deploy (`learn-mcp-step-13` at `https://learn-mcp-step-13.rabeetdev.workers.dev`): `GET /mcp` without a token returns `401` with `WWW-Authenticate` protected-resource metadata; live approval serialization fix verified on `rpt_6b048afe6c37`.

## Testing in Claude and ChatGPT

Connect `https://learn-mcp-step-13.rabeetdev.workers.dev/mcp` as a custom MCP connector in **Claude** (`claude.ai` / Claude Desktop) and **ChatGPT** (Developer Mode / ChatGPT Plugins), signed in to the company that owns the sales data.

Use these natural prompts in each client:

1. **Start and track a report:**
   > Can you kick off our 2026 annual sales report and check on its progress every few seconds until it's ready for approval?

   Expect the report to progress through paging and combining until it reaches `waiting_for_approval`.
2. **Review summary before approving:**
   > Show me the summary, top products, and top customers for that report while it's waiting for approval.

   Expect the aggregated totals, monthly breakdown, and top products/customers for your company only.
3. **Approve as admin:**
   > Looks good—go ahead and approve that sales report so it gets published.

   Expect an `admin` approval to move the Workflow to `completed` (`published`), with the published report returned.
4. **Member approval refusal:**
   > (Signed in as a `member`, not `admin`) Please approve our pending sales report.

   Expect a clear permission-denied refusal because only an `admin` can approve.
5. **Authority loss before publish:**
   > Demote the approver to `member` (or remove the starter) while a report is waiting, then trigger publish.

   Expect the Workflow to end cleanly as `refused` with a stored `refusal_reason` and no published report (also covered deterministically by `evaluatePublishAuthority` in `test/server.test.ts`).
