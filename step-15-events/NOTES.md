**Live MCP URL:** https://learn-mcp-step-15.rabeetdev.workers.dev/mcp

**Project Defence:** [Video recording](https://drive.google.com/file/d/1A9OVwPmfNPHRlGNN28wFm5PC3lb0gFGI/view?usp=sharing)

# Step 15: Events — Notes

## What I Built

- **Dedicated Events Queue (`EVENTS_QUEUE` / `events-step-15`):** I renamed the Worker to `learn-mcp-step-15`, added `order-imports-step-15` / `order-imports-step-15-dlq` plus `events-step-15` / `events-step-15-dlq`, and routed `events-step-15` batches in `src/index.ts`.
- **Non-PII Domain Events (`src/events/types.ts`) & Async Emission (`src/events/emitter.ts`):** I defined `order.created` (`orderId`, `orderRef`, `orderDate`, `status`, `orderTotalPkr`, `customerName`, `itemCount`—no email or personal contact data) and `sales.threshold_reached` (`month`, `monthlyTotalPkr`, `thresholdPkr`, `currency`, `triggeringOrderId`, `triggeringOrderRef`), and wired async emission into `create_order` and `submit_draft` so slow webhook or client delivery never blocks order creation.
- **Durable Object Event State & Deduplication (`UserState` & `org:<orgId>:events`):** I extended `UserState` with SQLite tables for per-user `event_subscriptions`, monthly `threshold_state` (preventing duplicate threshold alerts unless an admin raises the threshold), and `delivered_events` (`ON CONFLICT (event_id) DO NOTHING`), plus `company_subscribers` on the company-scoped event DO.
- **Events Queue Consumer (`src/queues/events.ts`) & `io.modelcontextprotocol/events` (`src/events/extension.ts`):** I implemented `handleEventsQueue` / `processDomainEventMessage` to validate the `TenantEnvelope`, confirm `event.orgId === envelope.orgId`, re-check live D1 `member` status for both the actor and every subscriber, deduplicate by `eventId`, and sign `webhook` POSTs with HMAC-SHA256 (`X-MCP-Event-Signature`). I also registered `events/list`, `events/subscribe`, `events/unsubscribe`, `events/poll`, the OAuth-protected SSE push endpoint `GET /mcp/events/stream`, and the `list_recent_events` fallback tool (`src/tools/list-recent-events.ts`) linking events to `generate_sales_report`, `get_sales_summary`, and `list_orders`.

## What I Learned

In this step, I learned how to emit domain events asynchronously over Cloudflare Queues so slow external webhooks never delay order creation, while keeping event payloads free of PII. I also learned how Durable Objects handle per-user subscription state, monthly threshold deduplication, and idempotent `eventId` delivery, why the consumer must re-verify live D1 membership for both the actor and every subscriber before delivering an event, and how `list_recent_events` provides a clean fallback while clients roll out native `io.modelcontextprotocol/events` support.

## How to Confirm Events, Client Support, and Tenant Isolation

1. **Deployment & Neon Setup:** Deployed `learn-mcp-step-15` (`https://learn-mcp-step-15.rabeetdev.workers.dev`) with `BETTER_AUTH_SECRET`, queues `order-imports-step-15` / `order-imports-step-15-dlq` and `events-step-15` / `events-step-15-dlq`, reusing the `step-13` Neon branch (due to Neon's 10-branch free-tier limit) with no new schema migrations.
2. **Client Support Status:** Per the MCP Extensions client support matrix (November 2026), Claude (`claude.ai` / Claude Desktop) does not yet support `io.modelcontextprotocol/events` and ChatGPT supports webhooks only; `list_recent_events` works as a fallback in both clients, and MCP Inspector supports `events/subscribe` and `events/poll`.
3. **Tenant Isolation & Security:** `test/events.test.ts` covers non-PII event schemas, `eventId` deduplication, cursor polling, monthly threshold tracking, cross-company isolation, removed-member exclusion, webhook HMAC-SHA256 signing, and OAuth protection on `/mcp/events/stream`.

## Verification Results

- `npm run typecheck` (`build:widgets && build:skills && wrangler types && tsc`): passed (exit code `0`).
- `npm run eval:retrieval -- --test`: passed.
- `npm run test:unit` (with VC++ runtime on `PATH`): 61/63 passed; `test/events.test.ts` passed `6/6` (the 2 failures in `test/server.test.ts` are pre-existing from `step-14-tasks`).
- Live deploy (`https://learn-mcp-step-15.rabeetdev.workers.dev`): `GET /.well-known/oauth-protected-resource/mcp` returned `200`, and unauthenticated `POST /mcp` returned `401`.

## Testing in Claude and ChatGPT

Connect `https://learn-mcp-step-15.rabeetdev.workers.dev/mcp` in **Claude** (`claude.ai` / Claude Desktop), **ChatGPT**, or **MCP Inspector**.

Use these natural prompts in each client:

1. **Trigger an `order.created` event:**
   > Place a new order for a customer using one of our SKUs, then check our recent events.

   Expect `order.created` to appear in `list_recent_events` (or `events/poll` in Inspector after subscribing) with `eventId`, `orderId`, `orderRef`, `orderTotalPkr`, `customerName`, and the recommended `list_orders` flow—with no email or PII.
2. **Trigger `sales.threshold_reached`:**
   > Lower our company's sales threshold to 1,000, place another order that pushes this month's sales over it, and check our recent events.

   Expect `sales.threshold_reached` to fire once for that month and threshold, recommending `generate_sales_report` (`TaskStatus`) or `get_sales_summary` (`SalesChart`).
3. **Cross-tenant event isolation:**
   > (Signed in as a user in Company B) Check our recent events or poll for events.

   Expect zero events from Company A to appear.
