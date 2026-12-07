**Live MCP URL:** `https://learn-mcp-step-06.rabeetdev.workers.dev/mcp`

# Step 06: Production Data Tools on Neon: Hyperdrive, Writes and Row-Level Security — Notes

> **Hyperdrive Sharing Note:** Because Cloudflare's free tier allows at most 10 Hyperdrive configs per account, this step's original Hyperdrive config was later removed and `wrangler.jsonc` was updated to share the active `step-13` `HYPERDRIVE` config (with caching disabled) so the live Worker stays operational.

---

## 1. Environment, Neon Branching, and Role Separation

- **Production Neon branch (`step-06`):** Branched from `step-05` (`br-crimson-queen-bin8p46i` -> `br-withered-bonus-biipwo3x`, direct host `ep-muddy-star-biv9b20f.c-5.ap-southeast-1.aws.neon.tech`).
- **Development Neon branch (`step-06-dev`):** Branched from `step-06` (`br-aged-mouse-biuaxxj9`, direct host `ep-blue-moon-biy8ghy4.c-5.ap-southeast-1.aws.neon.tech`). Local `wrangler dev` and `npm run test:rls` target `step-06-dev` via `.dev.vars`.
- **Two database roles:**
  - `neondb_owner` (owner role): runs schema migrations (`npm run db:migrate`), sets up the connector role (`npm run db:setup-role`), and seeds demo companies (`npm run db:seed`). Never bound to the deployed Worker.
  - `stockroom_connector` (runtime role): `LOGIN`, `NOSUPERUSER`, `NOCREATEDB`, `NOCREATEROLE`, `NOBYPASSRLS`, `NOREPLICATION`. Has `USAGE` on `public` and `staging`, `SELECT/INSERT/UPDATE/DELETE` on `public.{customers,categories,products,orders,order_items}`, `SELECT` on `staging.{flat_sales,sales_1nf,orders_2nf,order_lines_2nf}`, and no access to `public.schema_migrations` or DDL.

---

## 2. Why Hyperdrive Pooling Matters & Why Query Caching Is Off

- **What pooling changes:** A Cloudflare Worker starts fresh per request and cannot safely hold long-lived TCP sockets across requests. Opening a direct TLS + Postgres handshake to Neon on every tool call adds latency and risks exhausting Neon connection slots under concurrent traffic. Hyperdrive (`learn-mcp-step-06-db`, ID `9af55e986e1d4592b29caec536cf5f13`) maintains warm connection pools close to Neon using Neon's direct endpoint (`ep-muddy-star-biv9b20f.c-5.ap-southeast-1.aws.neon.tech:5432`, `sslmode=require`), so each Worker call opens a short-lived `pg.Client` against the local Hyperdrive socket and closes it in `finally`.
- **Why Hyperdrive query caching is turned off (`--caching-disabled`):** Hyperdrive's query cache keys responses by SQL text and parameters—it does **not** inspect transaction-local session GUCs set by `SELECT set_config('app.tenant_id', $1, true)`. If caching were enabled on a query without a tenant parameter (or relying solely on RLS), a cached `SELECT` result from Company A could be served to Company B. Disabling caching ensures every query executes inside the caller's RLS transaction.
- **How to confirm requests go through Hyperdrive:**
  1. `npx wrangler secret list` on `learn-mcp-step-06` shows only `BETTER_AUTH_SECRET` (no `DATABASE_URL` secret exists in production, so `resolveNeonConnection()` in `src/db/client.ts` can only connect through `env.HYPERDRIVE.connectionString`).
  2. `npx wrangler hyperdrive get 9af55e986e1d4592b29caec536cf5f13` confirms `"caching": { "disabled": true }`, `"user": "stockroom_connector"`, and `"host": "ep-muddy-star-biv9b20f.c-5.ap-southeast-1.aws.neon.tech"`.
  3. Cloudflare Dashboard → **Workers & Pages → Hyperdrive → `learn-mcp-step-06-db` → Metrics** shows pooled query traffic and connection reuse as tools are called.

---

## 3. Production Data Tools & Shared Query Layer

- **`list_orders` (`src/tools/list-orders.ts`):** Read-only, keyset-paginated (`ORDER BY o.order_date DESC, o.order_id DESC`) with `fromDate`, `toDate`, `customer`, `product`, and `status` filters. Caps `limit` at 25 and returns an opaque base64url `nextCursor` plus compact order headers and line items so responses stay small for the model's context.
- **`get_sales_summary` (`src/tools/get-sales-summary.ts`):** Read-only totals grouped by `month`, `product`, or `customer` with optional date range and `includeCancelled` filters. Shares parameterized SQL builders in `src/db/sales-queries.ts` with `answer_business_question`.
- **`create_order` (`src/tools/create-order.ts`):** Validated transactional write tool (`readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`). Resolves `customer` and product `sku`s inside the caller's company, inserts `public.orders` and `public.order_items` in a single `forTenant` transaction, and copies `products.catalog_price` into `order_items.unit_price` on the server. Never accepts `org_id` or `unit_price` as tool input.

---

## 4. Row-Level Security & Lesson 19.10 Gap Closures

Migration `db/migrations/0005_rls_and_least_privilege.sql` enforces:

1. **Forced RLS on all 9 business/staging tables:** `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` on `public.{customers,categories,products,orders,order_items}` and `staging.{flat_sales,sales_1nf,orders_2nf,order_lines_2nf}` with policy `USING (org_id = current_setting('app.tenant_id', true))` and the same `WITH CHECK`.
2. **Transaction-local tenant binding (`forTenant(ctx, fn)`):** Every Neon tool runs inside `forTenant(ctx, fn)` (`src/db/client.ts`), which fails closed if `ctx.orgId` is empty, executes `BEGIN`, runs `SELECT set_config('app.tenant_id', $1, true)` with `ctx.orgId` from the verified JWT + D1 membership check, runs the queries, and `COMMIT`s (or `ROLLBACK`s on error). Because `is_local = true`, pooled Hyperdrive connections never leak `app.tenant_id` across transactions.
3. **Lesson 19.10 closures:**
   - Identical `"not found"` errors in `create_order` whether a customer or SKU is missing or belongs to another company.
   - `REVOKE TRUNCATE` on all business tables from `PUBLIC`, `stockroom_connector`, and the owner role.
   - Dynamic revocation of `EXECUTE` on any `SECURITY DEFINER` functions and `ALL` on materialized views and views without `security_invoker = true` in `public` and `staging`.
   - Hyperdrive query caching disabled.
   - `mapPgError()` logs only SQLSTATE codes and returns sanitized recoverable errors without embedding database rows or Postgres `DETAIL` values.

---

## 5. Verification Results

- **Workers Vitest suite (`npm test`):** 12/12 tests passed in `test/server.test.ts` (auth/DCR/CIMD, CSRF/clickjacking, tool annotations, `list_orders` filters & cursor pagination, `get_sales_summary`, transactional `create_order`, identical cross-tenant not-found errors, fail-closed `forTenant`, sanitized `mapPgError`).
- **Live Neon Data Matrix & Planted Bugs (`npm run test:rls` on `step-06-dev`):**
  - Passed across all 9 tables (`public.*` and `staging.*`): `stockroom_connector` `NOBYPASSRLS` verified, `TRUNCATE` denied for both roles, fail-closed `0` rows without `app.tenant_id`, Alpha/Beta `SELECT`/`INSERT`/`UPDATE`/`DELETE` isolation verified, and pooled connection reuse verified (`0` rows after `COMMIT`).
  - Planted bugs detected and removed:
    1. Missing `WHERE` clause: RLS still blocked all Beta rows (`0` leaked).
    2. Policy without `WITH CHECK` (`FOR INSERT WITH CHECK (true)`): matrix caught cross-tenant write and restored strict policy.
    3. Query outside `forTenant` / non-local `set_config(..., false)`: fail-closed (`0` rows) and pooled session leak caught.
- **Live Production Smoke Test (`https://learn-mcp-step-06.rabeetdev.workers.dev/mcp`):** Verified live OAuth PKCE flow, `describe_schema` (5 tables), `list_orders` cursor paging (`hasMore: true`, page 1 → page 2), `get_sales_summary`, and `create_order` through Cloudflare Hyperdrive against the `step-06` Neon branch (and cleaned up ephemeral test rows).

---

## 6. Prompts to Test in Claude and ChatGPT

Connect `https://learn-mcp-step-06.rabeetdev.workers.dev/mcp` in **Claude** (claude.ai / Claude Desktop) and **ChatGPT** (ChatGPT Plugins / developer mode), sign in with your Stockroom account, and try:

1. **Page through orders:**
   > Use `list_orders` with `limit: 5` to show my most recent 5 orders, then use the returned `nextCursor` to fetch page 2.
2. **Filtered orders:**
   > List confirmed or delivered orders for `Karachi Foods` placed in 2026.
3. **Sales summaries:**
   > Call `get_sales_summary` grouped by `month`, then grouped by `product` for 2026.
4. **Transactional order creation:**
   > Create a new `confirmed` order for `orders@karachifoods.pk` dated `2026-11-30` with 3 units of `GRN-001` and 2 units of `OIL-002`, and show me the copied unit prices and computed line totals.
5. **Recoverable validation test:**
   > Try creating an order for `GRN-001` with an unknown customer email `nobody@example.test` so I can confirm the server returns a clean error.
