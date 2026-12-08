# Security & Threat Model — Stockroom Inventory (Step 21)

## 1. Architecture & Trust Boundaries

1. **OAuth & Token Audience (`src/index.ts`, `src/security/token.ts`)**
   - Every `/mcp` request is authenticated by `@better-auth/mcp`'s `requireMcpAuth` and checked by `verifyTokenClaims` against the canonical resource URL (`<origin>/mcp`).
   - `resolveTenantContext` re-reads live membership and role from D1 (`AUTH_DB`) on every request, so removed or demoted users lose access immediately.
2. **Tenant Isolation (`src/db/client.ts`, `db/migrations/0002_rls_and_least_privilege.sql`)**
   - Every Postgres query runs inside `forTenant(ctx, ...)` which executes `SELECT set_config('app.tenant_id', $1, true)` inside a transaction.
   - All 11 tenant-owned tables (`suppliers`, `products`, `stock_movements`, `purchase_orders`, `purchase_order_items`, `company_settings`, `supplier_documents`, `supplier_passages`, `company_subscriptions`, `stripe_checkout_sessions`, `stripe_webhook_events`) enforce `FORCE ROW LEVEL SECURITY` with `org_id = current_setting('app.tenant_id', true)`.
   - The Worker connects only through Hyperdrive using the least-privilege `stockroom_connector` role (`rolbypassrls = false`, no DDL).
3. **Least-Privilege Roles & Scopes (`src/security/guard.ts`)**
   - Every tool enforces an OAuth scope (`mcp:read`, `mcp:write`, `mcp:admin`) and per-user Durable Object rate limits (60 reads/min, 20 writes/min).
   - `staff` (`member`) can inspect stock, KPIs, suppliers, purchase orders, search supplier terms, record stock movements, and build PO drafts.
   - `manager` (`admin` / `owner`) is required for `submit_po_draft`, `create_purchase_order`, `approve_purchase_order`, `receive_purchase_order`, `cancel_purchase_order`, `upsert_product`, `archive_product`, `add_supplier_document`, `update_company_settings`, and billing/member management.
4. **Destructive Action Confirmation (`src/security/confirmation.ts`)**
   - `submit_po_draft`, `create_purchase_order`, `cancel_purchase_order`, and `archive_product` require `requireDestructiveConfirmation` (HMAC-SHA256 sealed `requestState` / `confirmationToken` + exact typed confirmation phrase).
5. **Untrusted Data & Prompt Injection (`src/tools/errors.ts`, `db/migrations/0001_inventory_core.sql`)**
   - Supplier notes, PO notes, and semantic-search passages are treated strictly as untrusted data; `toToolError` sanitizes Postgres errors so raw SQL, connection strings, or cross-tenant rows never leak.
6. **Widget CSP (`src/widgets/resources.ts`)**
   - All 5 MCP App HTML widgets declare `connectDomains: []`, `resourceDomains: []`, `baseUriDomains: []`, with React and `@modelcontextprotocol/ext-apps` bundled inline.
7. **Stripe Webhook Verification (`src/billing/stripe.ts`)**
   - Stripe webhooks verify HMAC-SHA256 signatures with a 5-minute replay tolerance and record `stripe_webhook_events` idempotently.

## 2. Threat Matrix & Verification

| Threat | Mitigation | Verification |
| --- | --- | --- |
| Cross-tenant data leak via `supplierId` / `sku` / `poNumber` | `forTenant` + `FORCE ROW LEVEL SECURITY` + `WHERE org_id = $1` | `scripts/test-rls-matrix.ts`, `test/user-state.test.ts` |
| Staff user submits/cancels PO or archives SKU | `adminOnly: true` in `guardToolAccess` | `src/security/guard.ts`, `test/inventory.test.ts` |
| Unconfirmed destructive PO cancellation or SKU archival | `requireDestructiveConfirmation` HMAC + phrase check | `src/security/confirmation.ts` |
| Token replay across resources | `verifyTokenClaims` checks `aud` === `<origin>/mcp` | `src/security/token.ts` |
| Prompt injection via supplier/PO notes | Structured Zod schemas, 500-char bounds, sanitized `toToolError` | `src/tools/errors.ts`, `test/observability.test.ts` |
| Monthly plan quota race condition | Atomic SQLite counter inside `org:<orgId>` Durable Object | `test/billing.test.ts` |
