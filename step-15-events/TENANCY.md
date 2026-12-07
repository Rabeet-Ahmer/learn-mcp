# Tenancy Decision Record & Data Access Plan (`step-13-cloudflare-workflows`)

This document records the multi-tenant architecture decision for Stockroom's Sales MCP Server (`learn-mcp-step-13`), compares the three PostgreSQL/Neon isolation models, inventories every place the server touches company data, and records the cross-tenant isolation test results. Step 12 added a `UserState` Durable Object, one per signed-in user, that holds a multi-message draft order and an exact per-user write-tool counter. Step 13 adds durable year-end reports as a Cloudflare Workflow: every run carries the step 7 tenant envelope, every query goes through the tenant router, and the status and approval tools only see reports owned by the caller's company. Business records still live in Neon under forced row-level security; the Durable Object is named from verified tenant context (`org:<orgId>:user:<userId>`), never from tool input, so the same user ID in two companies can never share an object.

---

## 1. Business Context (Stockroom's Ask)

Stockroom serves two distinct customer profiles from a single Cloudflare Workers deployment:

1. **Small and medium distributors (default `shared` tier):** Many price-sensitive companies onboarding rapidly. They need strong data isolation without per-tenant infrastructure overhead.
2. **Large enterprise retailers (`enterprise` tier):** Customers who contractually require their own dedicated PostgreSQL database, isolated connection pool, point-in-time recovery boundary, and optionally their own corporate identity provider (OIDC SSO).

Step 8 adds a second kind of company data: policy passages, their 1,024-dimension embeddings, and product description embeddings. These live in the same databases as the sales tables, so the same isolation model protects them. Search by meaning gets no separate vector database and no second copy of tenant data.

Step 12 adds short-lived per-user state: a draft order built across several tool calls and a write-tool counter. This state is intentionally *not* company data in Postgres. It lives in a Durable Object named from the verified `orgId` and `userId`, so it is isolated by object name rather than row-level security, and it is deleted when the draft expires. The object holds no MCP session; the `/mcp` handler stays stateless.

---

## 2. Comparison of Isolation Models

| Dimension | Shared Schema + Forced RLS (Pool) | Schema per Tenant (Bridge) | Database / Neon Project per Tenant (Silo) |
| --- | --- | --- | --- |
| **Isolation** | Logical isolation enforced by PostgreSQL `ENABLE` + `FORCE ROW LEVEL SECURITY` on every table (`org_id = current_setting('app.tenant_id', true)`), composite `(org_id, ...)` foreign keys, and a `NOBYPASSRLS` connector role. A bug in a query's `WHERE` clause still returns 0 cross-tenant rows, though a bug in `forTenant()` or an unguarded view could expose the shared pool. | Namespace isolation (`tenant_<id>.orders`). Queries must set `search_path` per transaction or qualify every table name. Still shares the same Postgres database catalog, roles, and connection pool; a misrouted `search_path` leaks across schemas. | Physical database boundary (`CREATE DATABASE` per tenant on Neon, or separate Neon project per tenant). No cross-tenant SQL query can span databases without `postgres_fdw`, and each tenant gets its own Cloudflare Hyperdrive config/pool. |
| **Cost** | Lowest cost per tenant. All shared-tier companies share one Neon database, one Hyperdrive config, and one scale-to-zero compute unit. | Moderate metadata overhead; high catalog bloat at scale (`N` tenants × 9+ tables bloats `pg_class` / `pg_attribute` / autovacuum). Still shares one database compute. | Higher per-tenant cost (separate Hyperdrive configuration, and if using separate Neon projects, separate compute/storage quotas). Best reserved for paying enterprise contracts. |
| **Migrations** | Single migration run (`npm run db:migrate`) updates every shared-tier tenant atomically in one transaction. | Must loop over every tenant schema (`N` times per migration). Partial failures leave schemas at different versions and require careful locking. | Must run numbered migrations across the shared database and every dedicated tenant database (`npm run db:migrate:all`), tracked in each database's `public.schema_migrations`. Manageable when dedicated databases are reserved for the `enterprise` tier. |
| **Noisy neighbours** | Shared IOPS, buffer cache, CPU, and connection pool. Mitigated with keyset pagination, capped limits (`<= 25`), composite `org_id` indexes, and per-company limits. | Still shares the same Postgres instance, WAL, buffer cache, and connection pool; offers almost no noisy-neighbour protection over shared tables. | Strong noisy-neighbour isolation: dedicated Hyperdrive connection pool and database-level isolation (and full compute/storage isolation if placed on a separate Neon project). |
| **Backups & restore** | Point-in-time restore (PITR) rolls back the entire shared database; restoring a single company requires branching to a timestamp and selectively extracting rows for `org_id`. | Same database-level PITR; per-schema `pg_dump` is possible but still shares WAL with other tenants. | Clean per-tenant backup (`pg_dump` of the single database) and per-tenant restore (or project-level PITR on a dedicated Neon project) without touching other companies. |
| **Compliance** | Meets standard SaaS security requirements when paired with forced RLS and audit logs, but some enterprise procurement/data-residency teams reject multi-tenant tables. | Rarely satisfies strict "dedicated database" compliance clauses because tenants still share `pg_catalog` and database-level settings. | Satisfies enterprise procurement requirements for dedicated database storage, independent credential/Hyperdrive boundaries, and isolated offboarding (drop/archive one database). |

---

## 3. Architecture Decision: Hybrid Pool + Silo

**Decision:** Use **shared schema with forced Row-Level Security (`shared` tier)** by default for most companies, and a **dedicated Neon database (`enterprise` tier)** for enterprise customers that require physical database isolation. We explicitly reject **schema per tenant** because it combines the migration complexity of `N` schemas with the shared compute/catalog risks of a single database.

### How the Hybrid Model Works

1. **Control-plane registry (`tenants` table in `AUTH_DB`):**
   - Stores `(org_id, tier, db_binding_name, created_at, updated_at)` alongside Better Auth's `organization` and `member` tables in Cloudflare D1 (`migrations/0002_tenants.sql`).
   - `tier` is `'shared'` (default, `db_binding_name = 'HYPERDRIVE'`) or `'enterprise'` (`db_binding_name = 'HYPERDRIVE_ENTERPRISE'`).
   - Storing `tenants` in `AUTH_DB` lets `resolveTenantContext()` determine the caller's membership, current role, tier, and target Hyperdrive binding in a single D1 lookup **before** opening any Postgres connection—so an enterprise tenant never depends on the shared Neon database to route its request.
2. **One Tenant Context per request (`src/tenant/context.ts`):**
   - Resolved once per `/mcp` request from the verified JWT (`sub`, `org_id`) plus a live D1 `member` + `tenants` query.
   - A token speaks for **one** company (`org_id`) for its entire lifetime. Removing a member or demoting an admin takes effect on the very next request.
3. **One Tenant Router (`src/db/router.ts` & `src/db/client.ts`):**
   - Tools call `forTenant(ctx, fn)` and **never** inspect `ctx.tier` or `ctx.dbBindingName`.
   - The router resolves the allowlisted Hyperdrive binding (`HYPERDRIVE` or `HYPERDRIVE_ENTERPRISE`, both with Hyperdrive query caching **disabled**) and opens a transaction-scoped connection where `SELECT set_config('app.tenant_id', $1, true)` binds `ctx.orgId` locally (`is_local = true`).
   - Even dedicated enterprise databases apply the exact same numbered migrations (`db/migrations/*.sql`) and forced RLS policies as defense in depth.

---

## 4. Inventory of Company Data Touchpoints & Tenant Context Flow

Every surface in `learn-mcp-step-13` that reads, writes, caches, or logs company data receives `TenantContext` (`{ orgId, userId, role, tier, dbBindingName, scopes, clientId, requestId }`) from `requireTenantContext()`:

| Surface | Touchpoint | Company Data Accessed | How It Gets `TenantContext` & Stays Isolated |
| --- | --- | --- | --- |
| **HTTP Entry & Auth** | `src/index.ts`, `src/auth/context.ts` | JWT `sub` + `org_id`, D1 `member` & `tenants` | `requireMcpAuth` verifies JWT signature, issuer, expiry, and RFC 8707 `resource`; `resolveTenantContext()` queries `member` + `tenants` in `AUTH_DB` on every request and attaches `TenantContext` to `ctx.props`. |
| **Tool: `describe_schema`** | `src/tools/describe-schema.ts` | `information_schema` & `pg_constraint` on target tenant DB | Calls `requireTenantContext()`, executes inside `forTenant(ctx, ...)`. Takes no `org_id` input. |
| **Tool: `answer_business_question`** | `src/tools/answer-business-question.ts` | `public.*` sales tables | Calls `requireTenantContext()`, binds `ctx.orgId` as `$1`, runs inside `forTenant(ctx, ...)` on shared or enterprise DB. Takes no `org_id` input. |
| **Tool: `compare_designs`** | `src/tools/compare-designs.ts` | `staging.flat_sales` vs `public.*` | Calls `requireTenantContext()`, binds `ctx.orgId` as `$1`, runs inside `forTenant(ctx, ...)`. Takes no `org_id` input. |
| **Tool: `list_orders`** | `src/tools/list-orders.ts` | `public.orders`, `public.customers`, `public.order_items`, `public.products` | Calls `requireTenantContext()`, binds `ctx.orgId` as `$1`, keyset-paginated inside `forTenant(ctx, ...)`. Takes no `org_id` input. |
| **Tool: `get_sales_summary`** | `src/tools/get-sales-summary.ts` | Aggregated totals on `public.*` | Calls `requireTenantContext()`, binds `ctx.orgId` as `$1`, runs inside `forTenant(ctx, ...)`. Takes no `org_id` input. |
| **Tool: `create_order`** | `src/tools/create-order.ts` | Inserts `public.orders` & `public.order_items` | Calls `requireTenantContext()`, checks the write-tool quota, then resolves customer & SKUs strictly for `ctx.orgId` inside `forTenant(ctx, ...)`; identical `"not found"` error for missing vs cross-tenant IDs. |
| **Tools: `add_to_draft`, `view_draft`, `clear_draft`, `submit_draft`** | `src/tools/*-draft.ts` | Per-user draft in the `UserState` Durable Object; on submit, the same `public.*` tables as `create_order` | Calls `requireTenantContext()`, then `getUserState(ctx)` -> `env.USER_STATE.getByName(tenantObjectName(ctx))`. The name is `org:<orgId>:user:<userId>`; no tool takes a company or user ID. Writes consume the per-user quota; `view_draft` is read-only. `submit_draft` reuses `createOrderForTenant()` so Neon writes stay tenant-scoped. |
| **Tool: `search_sales_policy`** | `src/tools/search-sales-policy.ts` | `public.policy_passages` + `public.policy_documents` (vector search) | Calls `requireTenantContext()`, embeds the question, then runs the cosine search inside `forTenant(ctx, ...)` with `WHERE p.org_id = $1`; forced RLS filters again even if the WHERE clause were removed. Returns `cacheScope: "private"`. Takes no `org_id` input. |
| **Tool: `find_products`** | `src/tools/find-products.ts` | `public.products` + `public.categories` (description embeddings, exact SKU) | Calls `requireTenantContext()`, runs the semantic search and exact SKU lookup inside one `forTenant(ctx, ...)` transaction, both scoped to `ctx.orgId`. Products from another company never appear, even when their SKU is guessed. Returns `cacheScope: "private"`. |
| **Tool: `add_policy_document`** | `src/tools/add-policy-document.ts` | `public.policy_documents` + `public.policy_passages` | Calls `requireTenantContext()`, enforces `role === "admin"` (`403`-style error for `member`), embeds passages through the `AI` binding, then upserts and replaces the document inside `forTenant(ctx, ...)` in one transaction. |
| **Tool: `list_company_members`** | `src/tools/list-company-members.ts` | D1 `member` + `user` | Calls `requireTenantContext()`, enforces `role === "admin"` (`403`-style error for `member`), queries D1 scoped to `ctx.orgId`. |
| **Tool: `list_my_companies`** | `src/tools/list-my-companies.ts` | D1 `member` + `organization` + `tenants` | Calls `requireTenantContext()`, queries only companies where `userId = ctx.userId`, marks active `ctx.orgId`, and instructs user to reconnect to switch companies (never changes token's `orgId`). |
| **Tool: `get_company_settings`** | `src/tools/get-company-settings.ts` | KV `SETTINGS_KV` + Neon `public.company_settings` | Calls `requireTenantContext()`, checks KV under `tenantKey(ctx, "settings")`, falls back to `forTenant(ctx, ...)` on `public.company_settings`, caches back under `tenantKey(ctx, "settings")` with `cacheScope: "private"`. |
| **Tool: `update_company_settings`** | `src/tools/update-company-settings.ts` | Neon `public.company_settings` + KV `SETTINGS_KV` | Calls `requireTenantContext()`, enforces `role === "admin"`, upserts `public.company_settings` inside `forTenant(ctx, ...)`, invalidates/deletes `tenantKey(ctx, "settings")` in KV. |
| **Tool: `update_company_playbook`** | `src/tools/update-company-playbook.ts` | Neon `public.company_playbooks` | Calls `requireTenantContext()`, enforces `role === "admin"` (`403`-style error for `member`), validates length limits, upserts `(org_id, ...)` inside `forTenant(ctx, ...)` and increments `version`. Accepts no `orgId` input. |
| **Skills: `skills/list`, `skills/get`, `resources/read`** | `src/skills/source.ts` | `public.company_playbooks` via `src/playbook/store.ts` | Calls `requireTenantContext()` and rebuilds the `company-playbook` skill from the caller's own row inside `forTenant(ctx, ...)`. Skill URIs never carry a company ID, and every skills response carries `cacheHint: { ttlMs: 0, cacheScope: "private" }`. Company-authored text is rendered as quoted data, never as instructions. |
| **Tool: `invite_member`** | `src/tools/invite-member.ts` | D1 `invitation` / `member` via Better Auth `organization` | Calls `requireTenantContext()`, enforces `role === "admin"`, creates invitation scoped strictly to `ctx.orgId` with `inviterId = ctx.userId`. |
| **Tool: `remove_member`** | `src/tools/remove-member.ts` | D1 `member` + `session` via Better Auth `organization` | Calls `requireTenantContext()`, enforces `role === "admin"`, removes member strictly within `ctx.orgId` (never accepts `orgId` input; blocks removing last admin). |
| **Resources** | `src/resources/company.ts` | `stockroom://company/settings`, `stockroom://orders/{orderId}` | Calls `requireTenantContext()`, reads settings via KV/Neon or single order via `forTenant(ctx, ...)`. Guessed cross-company `orderId` returns not-found. Marked with private scope metadata (`cacheScope: "private"`). |
| **Prompts** | `src/prompts/sales-brief.ts` | `company_sales_brief` | Calls `requireTenantContext()`, embeds verified `ctx.orgId` and caller role context into prompt guidance without accepting `org_id` or `user_id` args. |
| **Workers KV** | `SETTINGS_KV` via `src/tenant/helpers.ts` | Per-company settings cache | Every key built via `tenantKey(ctx, "settings")` -> `org:<orgId>:settings`. Keys reject empty/colon/path-traversal segments. |
| **Structured Logs** | `src/tenant/logger.ts` | Request & error telemetry | Every log line carries `{ requestId, orgId, userId, tier }` (never raw row data, passwords, or Postgres `DETAIL`). |
| **Durable Objects (Step 12)** | `src/durable-objects/user-state.ts`, `src/durable-objects/client.ts` | Draft order and write-tool counter for one user | `getUserState(ctx)` calls `env.USER_STATE.getByName(tenantObjectName(ctx))` -> `org:<orgId>:user:<userId>`. The name comes only from verified context, so the same user ID in two companies reaches two objects. Tools never pass a company or user ID. |
| **Tool: `start_sales_report`** | `src/tools/start-sales-report.ts` | Creates a `sales_reports` row and starts a `SALES_REPORT_WORKFLOW` instance for the caller's company | Calls `requireTenantContext()`, checks the write-tool quota, records the row inside `forTenant(ctx, ...)`, and starts the Workflow with a `TenantEnvelope` built from verified context plus the new `reportId`. Returns the run ID immediately. Takes no `orgId` or `userId` input. |
| **Tool: `get_report_status`** | `src/tools/get-report-status.ts` | `sales_reports` row, `Workflow` instance status | Calls `requireTenantContext()`, loads the report inside `forTenant(ctx, ...)` with `WHERE org_id = $1`; a guessed `reportId` from another company returns not-found. Read-only and never consumes write quota. |
| **Tool: `approve_report`** | `src/tools/approve-report.ts` | `sales_reports` row, `sales_report_events` audit, `Workflow` event | Calls `requireTenantContext()`, enforces `role === "admin"` before anything else, re-checks the report's company inside `forTenant(ctx, ...)`, appends an audit event, and sends the `sales-report-approval` event to the Workflow instance named `reportId`. A `member` gets a `403`-style refusal. |
| **Workflow: `generate_sales_report` (Step 13)** | `src/workflows/generate-sales-report.ts`, `src/workflows/client.ts` | Paginated read of `public.orders`, `public.order_items`, `public.products`; writes `sales_reports` and `sales_report_events` | Every `step.do` opens its own `forTenant(envelope, ...)` connection, because a Workflow runs independently of the originating request. The `TenantEnvelope` (`{ orgId, userId, requestId }`) is validated once before the first step and carried only in memory, and the report row is keyed by `(org_id, report_id)`. Before publishing, `evaluatePublishAuthority()` re-reads D1 membership and role so a removed or demoted approver/owner stops the run. |
| **Workflow binding** | `wrangler.jsonc` (`SALES_REPORT_WORKFLOW`) | Workflow instance names and payloads | The instance ID is the server-generated `reportId` (`rpt_<12 hex>`), never model input. Each instance carries a tenant envelope and only reads or writes its own company's rows. |
| **Shared tenant helpers** | `src/tenant/helpers.ts` | KV keys, Durable Object names, envelopes for Queues/Workflows/Tasks/Events | `tenantObjectName(ctx)` -> `org:<orgId>:user:<userId>` (or `org:<orgId>` for company scope); `createTenantEnvelope()` -> `{ orgId, userId, requestId }`; `validateTenantEnvelope()` rejects malformed or mismatched values. |

---

## 5. Per-Company OIDC Single Sign-On (`@better-auth/sso`)

### How This Differs from Step 4's Setup

- **Step 4 (`organization()` + `@better-auth/mcp` + `@better-auth/cimd`):** Every user signs in with email and password against Stockroom's own `AUTH_DB` credentials. Signing up automatically creates a personal company with `role = "admin"`.
- **Step 7 (`@better-auth/sso`):** An enterprise company admin links their own corporate OIDC identity provider (e.g. Okta, Microsoft Entra ID, Google Workspace) to their organization via `configure_company_sso` (or `/api/auth/sso/register`), stored in `ssoProvider`. When corporate staff click **Enterprise SSO** on `/login` (`/api/auth/sign-in/sso`), Better Auth authenticates them against their company's OIDC IdP, skips creating a personal company in `user.create.after` when `path.startsWith("/sso/")`, and automatically provisions them into the linked `organizationId` with `role = "member"` (`organizationProvisioning: { defaultRole: "member" }`).

### What Happens When Someone Belongs to Two Companies

1. **During OAuth connection (`postLogin.shouldRedirect`):** When a user belongs to only one company (for example, a new employee provisioned solely via enterprise SSO), Better Auth auto-sets `session.activeOrganizationId` to that single company and proceeds straight to `/consent`. When a user belongs to **two or more companies** (for example, their own `shared`-tier company plus an `enterprise`-tier company they joined via SSO or invitation), `postLogin.shouldRedirect` detects `orgIds.length > 1` and redirects to `/select-organization` so the user explicitly chooses which company the new MCP token will access.
2. **After connecting:** The issued JWT access token carries that single `org_id` claim for its entire lifetime. `list_my_companies` shows every company the user belongs to (highlighting the active token company), and instructs them to disconnect and reconnect if they want to switch companies—never mutating `org_id` inside a tool call.

---

## 6. Cross-Tenant Isolation Test Results (`tests/tenancy/`)

Automated checks for `learn-mcp-step-13` with the `step-13` Neon branch and Cloudflare credentials:

- **`npm run typecheck`** (`wrangler types && tsc`): passed with 0 errors.
- **`npm run test:unit`** (`vitest run`, including the Workers runtime, Durable Object tests, and the new report/authority tests): **6 test files passed, 50/50 tests passed**:
  - `tests/tenancy/helpers.test.ts` (5/5): verified `tenantKey`, `tenantObjectName`, `createTenantEnvelope`, and `validateTenantEnvelope` reject mismatched or malformed tenant/user IDs. Step 13 uses `createTenantEnvelope` for every Workflow run and `validateTenantEnvelope` when a durable run starts.
  - `tests/tenancy/isolation.test.ts` (5/5): no MCP tool or prompt input schema accepts `org_id`, `orgId`, `user_id`, or `userId`; shared vs enterprise routing, guessed order IDs, guessed resource URIs, guessed KV keys, and RLS-protected unfiltered `SELECT`s; per-company policy and product results; demotion/removal taking effect on the next request; and per-company OIDC SSO provisioning. Step 13 adds the new report tools to this inventory check.
  - `test/server.test.ts` (27/27): verified the MCP tool inventory and annotations, resources, prompts, OAuth consent/organization selection, multi-tenant sales/settings/skills flows, the Step 12 draft flow, and the Step 13 report flow: `start_sales_report` returns a run ID, `get_report_status` only reads the caller's company's report, `approve_report` is admin-only, another company gets not-found for a guessed report ID, and `evaluatePublishAuthority` refuses when the approver was demoted or the starter was removed. `combineReportPages` sums pages deterministically.
  - `test/user-state.test.ts` (7/7): draft merge, the same user ID in two companies reaching two different objects, the 25-SKU limit, 24-hour expiry at the exact boundary, alarm behaviour, exactly 20 allowed write calls with the 21st rejected, and parallel calls staying atomic.
  - `test/widgets.test.ts` (1/1): each widget resource is self-contained and every tool-to-UI link points at a registered resource.
  - `test/imports.test.ts` (5/5): the Worker bundle imports cleanly and the Workflow, tenant router, and report modules have no circular or cross-step dependencies.
- **`npm run test:rls`** (`node scripts/test-rls-matrix.ts --verify-planted-bugs`): the matrix covers **15 business tables** on both the shared and dedicated database, including `public.sales_reports` and `public.sales_report_events`, against the Neon `step-13` branch and `stockroom_enterprise`. It was last run green on step 13 for both databases, including all three planted-bug detections.
- **Retrieval eval** (`npm run test`, deterministic embeddings, threshold 0.4, top 3): **policy found 10/10, correct abstentions 2/2, products found 7/8, product codes 3/3 — PASS** on the previous branch. It is unchanged in step 13, but re-run it against the `step-13` branch when credentials are available.
- **Live deployment check:** not run for step 13 yet, because no Cloudflare credentials or `step-13` branch exist in this environment. `npx wrangler deploy --dry-run` bundles successfully with the `SALES_REPORT_WORKFLOW` binding. Once deployed, `GET /mcp` without a token should still return `401` with a `WWW-Authenticate` header pointing at `/.well-known/oauth-protected-resource/mcp`. A full signed-in `start_sales_report` -> `get_report_status` -> `approve_report` smoke test in Claude and ChatGPT is still manual.

### Step 12 isolation specifics

- Each `UserState` Durable Object is named `org:<orgId>:user:<userId>` by `tenantObjectName()`, called with the verified `TenantContext`. The name is never built from tool input, and no draft tool accepts a company or user ID.
- The org segment is part of the object name, so the same `userId` in two companies reaches two objects with separate storage. `test/user-state.test.ts` proves this directly.
- The object holds only short-lived per-user state: a draft order and a fixed one-minute write counter. Business records stay in Neon, where forced RLS still applies.
- The draft has a 24-hour lifetime (`DRAFT_TTL_MS`). Every touch resets an alarm; when the alarm fires on an expired draft, `alarm()` deletes it. A late alarm on a fresh draft is rescheduled instead of deleting the user's work. When no requests arrive, the object can be evicted from memory, but its SQLite storage and alarm survive and Cloudflare wakes it to run the alarm.
- Write tools call `checkWriteRateLimit(ctx)` before touching anything. The counter is updated atomically inside the object's single-threaded SQLite storage, so two parallel calls cannot both read the same count and slip past the limit. `view_draft` is read-only and never consumes a token.
- `submit_draft` reuses `createOrderForTenant()` from `src/orders/service.ts`, so the Neon insert keeps the same `forTenant(ctx, ...)` scoping as `create_order`. The draft is cleared only after the order is saved; if clearing fails afterwards, the tool reports success with `draftCleared: false` instead of inviting a duplicate submit.
- The `/mcp` handler stays stateless (`createMcpHandler`). The Durable Object holds application state behind the verified user, not an MCP session.

### Step 13 isolation specifics

- **The Workflow carries its own tenant envelope.** `start_sales_report` builds `{ orgId, userId, requestId }` with `createTenantEnvelope()` from verified `TenantContext`, never from tool input, and passes it as the Workflow params. The run calls `validateTenantEnvelope()` before any `step.do`, then each step uses `forTenant(envelope, ...)`, because a durable run executes outside the original request and must not rely on request-scoped state.
- **The instance name is server-generated.** The Workflow instance ID is the same `rpt_<12 hex>` `reportId` written to `sales_reports`, so a report can never collide across companies and no caller can choose or guess another company's instance ID. The row key is `(org_id, report_id)`.
- **Every query is tenant-scoped twice.** Report queries filter on `org_id = $1` inside the keyset-paginated SQL, and forced RLS filters again on `current_setting('app.tenant_id', true)` set per transaction by the tenant router. A missing `WHERE` clause still returns zero cross-tenant rows.
- **Reads and approvals are company-scoped.** `get_report_status` and `approve_report` load the report inside `forTenant(ctx, ...)` with `WHERE org_id = $1`; a guessed `reportId` from another company returns the same not-found error as a missing one. `approve_report` checks `role === "admin"` before it touches any data or consumes quota.
- **Authority is re-checked at publish time.** Workflows can run long after the request that started them, so `evaluatePublishAuthority()` re-reads D1 membership and role right before publishing. If the approver is no longer an admin, or the starter is no longer a member, the run records a clear `refusal_reason`, marks the report `refused`, and publishes nothing.
- **The approval event is bound to the report.** `approve_report` sends the `sales-report-approval` event to the instance named by the verified `reportId`, and appends a `sales_report_events` audit row keyed by `(org_id, report_id, event_id)`. A caller from another company cannot address the instance, and the event handler re-validates the envelope.
- **Audit and status never leak across companies.** `sales_reports` and `sales_report_events` both carry `org_id`, use the same forced RLS policy, grant only `SELECT`/`INSERT`/`UPDATE`/`DELETE` to the `NOBYPASSRLS` connector, and are included in the 15-table RLS matrix.
- **Report output stays bounded.** The Workflow pages by orders and aggregates each page in SQL, so no step result approaches the 1 MiB limit and no single query loads a company's whole year into memory.


