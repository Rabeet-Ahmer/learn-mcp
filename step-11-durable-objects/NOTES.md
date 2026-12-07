**Live MCP URL:** https://learn-mcp-step-11.rabeetdev.workers.dev/mcp

# Step 11: Per-User State with Durable Objects — Notes

## What I Built

- **`UserState` Durable Object (`src/durable-objects/user-state.ts`):** I built a SQLite-backed Durable Object with `draft` and `write_rate_limit` tables (bound as `USER_STATE` in `wrangler.jsonc` with a `v1` `new_sqlite_classes` migration and exported from `src/index.ts`). It stores draft headers and items as JSON, merges repeated SKUs (case-insensitive) into one line, enforces caps of 25 distinct SKUs and 10,000 units per line, and stamps `updated_at` on every touch.
- **Tenant-Scoped Naming (`src/durable-objects/client.ts`):** I routed every user to `env.USER_STATE.getByName(tenantObjectName(ctx))`, producing `org:<orgId>:user:<userId>` solely from the verified `TenantContext` (no tool accepts a company or user ID), so the same user ID in two companies never shares an object.
- **Draft Tools & Shared Order Service (`src/orders/service.ts`):** I added `add_to_draft`, `view_draft` (read-only, never consumes quota), `clear_draft` (destructive, draft only), and `submit_draft`, and extracted `createOrderForTenant()` so `create_order` and `submit_draft` insert orders identically inside `forTenant(ctx, ...)` with the same customer/SKU lookups and catalog prices.
- **Atomic Rate Limiting, Alarm Cleanup, & Submit Semantics:** I implemented `consumeWriteToken()` inside single-threaded SQLite storage so every write tool enforces 20 calls per user per minute (the 21st returns a recoverable message with the reset time, before any validation or DB work). Every touch sets a 24-hour alarm (`storage.setAlarm(now + 24h)`) that deletes expired drafts or reschedules if triggered early, and `submit_draft` clears the draft only after Neon confirms the order (returning `draftCleared: false` rather than inviting a duplicate retry if clearing fails).

## What I Learned

In this step, I learned how Durable Objects differ from the deprecated `McpAgent` session pattern: instead of tying state to a connection, naming a Durable Object from the verified company and user lets draft state follow the person across messages and reconnects while `/mcp` stays stateless. I also learned why single-threaded SQLite storage inside a Durable Object makes rate-limit counters exact without race conditions, how alarms survive object eviction to clean up stale drafts automatically, and how to keep Neon under forced RLS as the source of truth for business records while Durable Objects hold only short-lived per-user state.

## How to Confirm Durable Objects, Rate Limits, and Tenant Isolation

1. **Worker & Bindings:** Deployed as `learn-mcp-step-11` with `BETTER_AUTH_SECRET` set per Worker and Hyperdrive query caching disabled, connecting as `stockroom_connector`. *(Note: Due to Cloudflare's 10-config Hyperdrive free-tier limit, `wrangler.jsonc` was updated to share the active `step-13` Hyperdrive configs so the live Worker stays operational; `compatibility_date` stays at `2026-11-30` because the installed Workerd/Miniflare build rejects later dates.)*
2. **Inspecting the Object in Cloudflare:** In the Cloudflare dashboard under **Workers & Pages** -> `learn-mcp-step-11` -> **Settings** -> **Durable Objects**, the `USER_STATE` binding maps to `UserState`, and account-level **Durable Objects** lists active instances as `org:<orgId>:user:<userId>`.
3. **Isolation & Logging:** Draft responses carry `cacheScope: "private"` so no shared cache can serve one user's draft to another, `submit_draft` logs `draft_clear_failed_after_submit` with IDs only (never draft text), and `test/user-state.test.ts` proves the same `userId` in two companies reaches separate storage.

## Verification Results

- `npm run typecheck` (`wrangler types && tsc`): passed (0 errors).
- `npm run test:unit`: 5 test files passed, 39/39 tests passed (`test/server.test.ts` 22, `test/user-state.test.ts` 7, `tests/tenancy/isolation.test.ts` 5, `tests/tenancy/helpers.test.ts` 4, `test/widgets.test.ts` 1).
- `npm run db:migrate:all`: `shared` and `enterprise` databases both up to date.
- `npm run test:rls`: passed on both databases across all 13 business tables, catching all 3 planted bugs.
- `npm run eval:retrieval` (`--test` mode, deterministic embeddings, threshold `0.4`, top 3): policy `10/10`, abstentions `2/2`, products `7/8`, product codes `3/3` (PASS).
- Live deploy (`https://learn-mcp-step-11.rabeetdev.workers.dev/mcp`): `GET /mcp` without a token returns `401` with `WWW-Authenticate` and protected-resource metadata returns `200`.

## Testing in Claude and ChatGPT

Connect `https://learn-mcp-step-11.rabeetdev.workers.dev/mcp` as a custom MCP connector in **Claude** (`claude.ai` / Claude Desktop) and **ChatGPT** (Developer Mode / ChatGPT Plugins) using a company where you are an `admin`, with a seeded customer and product SKUs.

Use these natural prompts in each client:

1. **Start a draft order:**
   > Start a new draft order for customer `<email or ID>`.

   Expect a draft order to open for that customer without writing to Neon yet.
2. **Add and merge items across messages:**
   > Add 2 units of GRN-001 to my draft order.
   > Now add 3 more of GRN-001 and 1 of our next cold-chain SKU.

   Expect the repeated SKU (`GRN-001`) to merge into a single line with quantity `5`.
3. **Review across messages or reconnect:**
   > Can you show me what's currently in my draft order?

   Expect the customer, line items, total quantity, and 24-hour expiry time—surviving across messages or a reconnect without consuming write quota.
4. **Submit the draft:**
   > Everything looks good—go ahead and submit my draft order.

   Expect the order to be saved in Neon with an order ID and total, and the draft cleared (asking to see the draft again should report no open draft).
5. **Trigger the per-minute write limit:**
   > Make 21 quick updates to my draft order in a row as fast as you can.

   Expect the 21st write call to return a recoverable rate-limit message with a retry time while read requests still work; after waiting for the reset, writes succeed again.
