**Live MCP URL:** https://learn-mcp-step-07.rabeetdev.workers.dev/mcp

# Step 07: Multi-Tenant Architecture — Notes

## What Was Built

- **Architecture & Data Inventory ([TENANCY.md](file:///D:/GIAIC/Hackathon/ai-worker-hackathon/step-07-multi-tenancy/TENANCY.md)):** Compared shared schema + RLS, schema-per-tenant, and database/project-per-tenant; documented Stockroom's hybrid model (shared Neon Postgres + RLS for `shared` tier via `HYPERDRIVE`, dedicated Neon DB `stockroom_enterprise` for `enterprise` tier via `HYPERDRIVE_ENTERPRISE`) and inventoried all D1, KV, Neon, and log touchpoints.
- **Per-Request Tenant Context (`src/tenant/`):** Resolved `{ orgId, userId, role, tier }` once per request in `resolveTenantContext` by validating the OAuth bearer token and re-checking D1 `member` + `tenants` on every request. Added `tenantKey(ctx, ...parts)`, `tenantObjectName(ctx, ...parts)`, `createTenantEnvelope(ctx, requestId)`, and `validateTenantEnvelope(envelope, expected)` for upcoming Durable Objects, Queues, and Workflows.
- **Tenant Router & Dedicated Enterprise Database (`src/db/`):** Added D1 migration `migrations/0002_tenants.sql` (`tenants` table mapping `org_id` to `tier` and `db_binding_name`), created `stockroom_enterprise` on Neon branch `step-07`, bound `HYPERDRIVE_ENTERPRISE`, added `npm run db:migrate:all` to migrate both Neon databases together, and updated `forTenant` to route transparently without exposing tier details to tools.
- **Company, Settings & Membership Tools (`src/tools/`):** Added `list_my_companies`, `get_company_settings`, admin-only `update_company_settings` (Neon + RLS + `SETTINGS_KV` cache under `tenantKey(ctx, "settings")` invalidated on update), `invite_member`, and `remove_member` (returning clear 403-style errors to non-admins).
- **Optional Enterprise OIDC SSO (`@better-auth/sso`):** Added D1 migration `migrations/0003_sso_provider.sql`, enabled `sso()` in `src/auth/config.ts`, added an **Enterprise SSO** tab on `/login`, and added admin-only `configure_company_sso` so enterprise staff sign in via OIDC and land with `member` role without spawning a personal organization.
- **Cross-Tenant Isolation Suite (`tests/tenancy/`):** Added `helpers.test.ts` and `isolation.test.ts` covering zero tenant/user ID tool inputs, shared vs. enterprise routing, guessed order IDs/URIs/KV keys, unfiltered SQL blocked by RLS, non-member org switch refusal, and immediate revocation/demotion checks.

## How to Confirm Which Database Each Company Reached

1. **Worker Structured Logs (`wrangler tail`):** Every authorized MCP request emits a JSON log event `mcp_request_authorized` with `orgId`, `tier` (`"shared"` or `"enterprise"`), and `dbBindingName` (`"HYPERDRIVE"` or `"HYPERDRIVE_ENTERPRISE"`). Run `npx wrangler tail learn-mcp-step-07` inside `step-07-multi-tenancy` while testing in Claude or ChatGPT to observe live routing.
2. **Neon Databases (`neondb` vs. `stockroom_enterprise`):**
   - `shared` companies write/read rows in `neondb` on branch `step-07`.
   - `enterprise` companies write/read rows in `stockroom_enterprise` on branch `step-07`.
   - You can verify directly with `psql` or Neon SQL Editor by checking `SELECT org_id, currency, approval_limit_cents FROM company_settings;` in each database — each company's row appears only in its assigned database.
3. **Hyperdrive Configs:** `wrangler.jsonc` binds `HYPERDRIVE` to `neondb` and `HYPERDRIVE_ENTERPRISE` to `stockroom_enterprise`, both with `caching-disabled=true` so RLS transactions never serve stale cross-tenant reads. *(Note: Due to Cloudflare's 10-config Hyperdrive free-tier limit, `wrangler.jsonc` was later updated to share the active `step-13` `HYPERDRIVE` and `HYPERDRIVE_ENTERPRISE` configs so the live Worker stays operational.)*

## Verification Results

- `npm run typecheck` (`wrangler types && tsc`): passed (0 errors).
- `npm test` (`vitest run`): 3 test files passed, 20/20 tests passed.
- `npm run test:rls`: passed across all 10 tables and all 3 planted-bug checks on both `neondb` (`shared`) and `stockroom_enterprise` (`enterprise`).
- Live smoke test against `https://learn-mcp-step-07.rabeetdev.workers.dev/mcp`: passed OAuth + PKCE login/consent, 13 tools exposed, shared vs. enterprise order isolation, cross-tenant `stockroom://orders/{orderId}` refusal, `update_company_settings` / `get_company_settings` (`neon USD`), and `list_my_companies` tier check.

## Testing in Claude and ChatGPT

Connect `https://learn-mcp-step-07.rabeetdev.workers.dev/mcp` as a custom MCP connector in **Claude** (`claude.ai` / Claude Desktop) and **ChatGPT** (Developer Mode / ChatGPT Plugins) using two separate test accounts — one in a `shared` company and one in an `enterprise` company (`tenants.tier = 'enterprise'`, `db_binding_name = 'HYPERDRIVE_ENTERPRISE'`).

Use these prompts in each client:

1. **Verify company & tier:**
   > Call `list_my_companies` and tell me which company is active, my role, and whether the tier is `shared` or `enterprise`.
2. **Verify company settings & KV cache:**
   > Call `get_company_settings` to check our current currency and approval limit. Then call `update_company_settings` to set currency to `USD` and approval limit to `750.00`, and call `get_company_settings` again.
3. **Verify cross-tenant isolation:**
   > Call `find_orders` to list our orders, then try reading an order ID or resource URI belonging to the other company and confirm it is denied or not found.
4. **Verify admin-only role enforcement:**
   > (As a `member`, not `admin`) Try calling `update_company_settings` or `invite_member` and confirm the server returns a clear permission-denied error.
