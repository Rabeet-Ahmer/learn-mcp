**Live MCP URL:** https://learn-mcp-step-20.rabeetdev.workers.dev/mcp

# Step 20: Billing and Distribution — Notes

## What I Built

- **Plans & Forced-RLS Billing Schema (`db/migrations/0012_billing_and_plans.sql` & `migrations/0004_billing_index.sql`):** I renamed the Worker to `learn-mcp-step-20` (with `order-imports-step-20` and `events-step-20` queues) and added three plans—`free` (`$0/month`, `100` monthly units, `50` max bulk import rows), `pro` (`$29/month`, `5,000` units, `250` rows), and `team` (`$99/month`, `25,000` units, `500` rows)—backed by tenant-scoped `company_subscriptions`, `stripe_checkout_sessions`, and `stripe_webhook_events` tables under forced RLS, plus a D1 billing index mapping `session_id` and `stripe_customer_id` to the authoritative server-recorded `org_id`.
- **Stripe Checkout & Hardened Webhook (`src/billing/`):** I added admin-only `upgrade_plan` to create a test-mode Stripe Checkout session, record `session_id -> org_id` on the server, and return `input_required` with URL-mode elicitation (or a plain link fallback). `POST /webhooks/stripe` verifies `Stripe-Signature` (HMAC-SHA256 + timestamp tolerance), deduplicates by `event.id`, ignores out-of-order events (`event.created < lastEventCreatedAt`), and resolves `org_id` exclusively from server-recorded session/customer rows (never Stripe metadata).
- **Per-Company Metering & Cost Confirmation:** I used Durable Object `org:<orgId>` (`getCompanyUsageState`) to atomically serialize `consumeMonthlyUnits` and `getMonthlyUsage`, enforced `checkCompanyPlanAndUsage` via `guardToolAccess` on every tool call, added form-mode elicitation with sealed `requestState` for costly actions (e.g., year-long reports using `25` units in `generate_sales_report`), added `get_my_plan` + `PlanUsage` widget (`ui://stockroom/plan-usage.html` opening Checkout via `app.openLink`), and updated Queues (`src/queues/imports.ts`) and Workflows (`src/reports/tenant.ts`) to re-check billing entitlement at run time.
- **Directory Distribution (`DISTRIBUTION.md`):** I completed the Claude Connectors and ChatGPT Plugin directory checklists, `/privacy` policy, `/terms` page, reviewer test account plan, and screenshot requirements.

## What I Learned

In this step, I learned how to integrate Stripe billing into a multi-tenant MCP server safely: resolving `org_id` strictly from server-recorded `session_id` / `stripe_customer_id` rows rather than trusting Stripe metadata, verifying webhook signatures and ignoring out-of-order events, and metering monthly usage atomically in a company-wide Durable Object (`org:<orgId>`). I also learned why costly operations should confirm with the user via sealed `requestState` before consuming quota, why widgets should open Stripe Checkout externally via `app.openLink`, and why background Queues and Workflows must re-check billing entitlement at run time.

## How to Confirm Billing, Webhooks, and Tenant Isolation

1. **Neon Branch (`step-20`), Stripe Test Mode, & Cloudflare Resources:** Neon branch `step-20` (created from `step-19`) has `0012_billing_and_plans.sql` applied (12 migrations total), D1 `AUTH_DB` has migrations `0001`–`0004` applied, and Stripe test mode is configured with `Stockroom Pro` (`$29/month`), `Stockroom Team` (`$99/month`), and the `/webhooks/stripe` endpoint.
2. **Quota & Cost Protection:** Every tool checks `checkCompanyPlanAndUsage` before executing, costly actions (such as year-long reports) require confirmation, and canceled subscriptions stop queued imports or pending Workflows at run time.
3. **Directory Endpoints:** `GET /privacy`, `GET /terms`, and `GET /.well-known/oauth-protected-resource/mcp` are live alongside `POST /mcp` and `POST /webhooks/stripe`.

## Verification Results

- `npx tsc --noEmit`: passed (0 errors).
- `npx vitest run --config vitest.node.config.ts`: 2 test files passed, 6 tests passed (`test/widgets.test.ts` + `test/billing-unit.test.ts`). (`test/billing.test.ts` via Miniflare/`workerd.exe` requires Microsoft Visual C++ Redistributable `vcruntime140.dll` on Windows.)
- Live edge smoke tests against `https://learn-mcp-step-20.rabeetdev.workers.dev`:
  - `GET /privacy`, `GET /terms`, and `GET /.well-known/oauth-protected-resource/mcp`: all returned `200`.
  - `POST /webhooks/stripe` (unsigned and invalid signed probe): both returned `400` before touching any company.
  - `POST /mcp` (unauthenticated): returned `401`.

## Testing in Claude and ChatGPT

Connect `https://learn-mcp-step-20.rabeetdev.workers.dev/mcp` in **Claude** (`claude.ai` / Claude Desktop) and **ChatGPT** (Developer Mode / ChatGPT Plugins).

Use these natural prompts in each client:

1. **Check current plan & usage:**
   > What plan is our company on right now, and how much of our monthly usage quota have we used?

   Expect the `PlanUsage` widget (`get_my_plan`) showing the current plan (`free`, `pro`, or `team`), monthly unit usage, and an external upgrade link (`app.openLink`).
2. **Confirm a costly report:**
   > Generate a full-year sales report for 2026.

   Expect a confirmation prompt noting the unit cost (`25` units) before running the report.
3. **Upgrade plan in Stripe test mode (`admin`):**
   > Upgrade our company to the Stockroom Pro plan.

   Expect a URL-mode elicitation (or checkout link fallback) opening Stripe Checkout; complete payment with test card `4242 4242 4242 4242`, then ask for your current plan again to confirm it upgraded to `pro`.
