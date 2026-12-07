# Security Threat Model & Hardening Report — Stockroom Sales MCP (`step-16`)

This document is Stockroom's threat model and security verification record for the **Stockroom Sales MCP Server** (`learn-mcp-step-16`). It maps assets, threat actors, entry points, ranked risks, implemented controls, secret rotation procedures, and the automated tests that prove each control.

---

## 1. System Scope & Assets

The server is a remote Streamable HTTP MCP server on Cloudflare Workers (`createMcpHandler` + Better Auth OAuth 2.1/CIMD) serving multiple retail/distributor companies (tenants).

| Asset | Storage / Location | Sensitivity | Impact if Compromised |
| --- | --- | --- | --- |
| **Business sales data** (orders, line items, customers, products, sales reports, imports) | Neon Postgres (`neondb` shared with RLS; `stockroom_enterprise` dedicated) | High (confidential commercial & customer PII) | Cross-company data leak, unauthorized order creation, financial manipulation |
| **Company playbooks & policy passages** | Neon Postgres (`company_playbooks`, `policy_passages` + pgvector) | Medium–High | Poisoned AI guidance, prompt injection into model context, cross-tenant leakage |
| **Auth & tenant directory** (users, sessions, memberships, roles, OAuth clients, SSO configs + `clientSecret`) | Cloudflare D1 (`AUTH_DB`) | Critical | Account takeover, privilege escalation, cross-company impersonation, SSO hijacking |
| **Per-user state & event subscriptions** (draft orders, rate limits, webhook URLs + `webhookSecret`, delivered events) | Cloudflare Durable Objects (`USER_STATE`, `org:<orgId>:user:<userId>`) | High | Draft tampering, rate-limit bypass, SSRF via webhook URLs, event snooping |
| **Company settings cache & skills** | Workers KV (`SETTINGS_KV`, `org:<orgId>:...`) + `skill://` | Medium | Cross-tenant cache poisoning, stale/wrong currency or threshold rules |
| **Cryptographic secrets** (`BETTER_AUTH_SECRET`, `CONFIRMATION_HMAC_SECRET`, Neon credentials, `CLOUDFLARE_API_TOKEN`) | Wrangler Secrets / `.dev.vars` (never committed) | Critical | Forged JWTs, forged confirmation tokens, full DB compromise |

---

## 2. Threat Actors

1. **Unauthenticated external attacker**: Probes `/mcp`, `/mcp/events/stream`, OAuth endpoints, and auth UI routes without valid tokens.
2. **Malicious or compromised OAuth client / token holder**: Replays a token issued for another MCP server (wrong `aud`), an expired token, or a token from another issuer (`iss`); or attempts token passthrough / scope escalation.
3. **Malicious tenant insider (member or removed/demoted user)**:
   - Regular `member` attempting `admin`-only actions (`remove_member`, `invite_member`, `configure_company_sso`, `update_company_settings`, `update_company_playbook`, `add_policy_document`, `approve_report`).
   - User attempting to access another company's data by guessing `orgId`, `orderId`, `reportId`, `importId`, or `taskId`.
   - User removed or demoted while a background Queue consumer, Workflow, or Task is still running.
4. **Indirect prompt-injection attacker**: Embeds instructions inside untrusted text (order notes/references, customer names, CSV import cells, policy documents, event payloads) hoping the model will execute a write or destructive tool.
5. **Abusive / noisy caller**: Floods expensive read/search/compute tools or write tools to exhaust Workers AI, Neon, or Queue quotas.

---

## 3. Entry Points

| Entry Point | Auth / Gate | Downstream Targets |
| --- | --- | --- |
| `POST/GET/DELETE /mcp` | OAuth Bearer JWT (`requireMcpAuth` + `verifyTokenClaims` + `resolveTenantContext`) | MCP tools, resources, prompts, skills, tasks, widgets |
| `GET /mcp/events/stream` | OAuth Bearer JWT (`requireMcpAuth` + `verifyTokenClaims` + `resolveTenantContext`) | SSE event stream from `UserState` DO |
| `/login`, `/consent`, `/select-organization`, `/api/auth/*` | Same-origin cookies / OAuth PKCE / CIMD | D1 (`AUTH_DB`), JWT issuance |
| `ORDER_IMPORTS_QUEUE` consumer | Internal Queue binding + `TenantEnvelope` + D1 re-check | Neon Postgres (`orders`, `order_items`, `order_imports`) |
| `EVENTS_QUEUE` consumer | Internal Queue binding + `TenantEnvelope` + D1 re-check | `UserState` DO, external webhook `fetch()` |
| `GenerateSalesReportWorkflow` | Internal Workflow binding + `TenantEnvelope` + D1 re-check | Neon Postgres (`sales_reports`, `orders`) |
| MCP Apps iframes (`ui://stockroom/*.html`) | Sandboxed iframe + strict CSP | Host bridge (`ExtApps`), `callServerTool` |

---

## 4. Ranked Top Risks & Mitigations

| Rank | Risk | Severity | Mitigation Summary | Proving Test(s) |
| --- | --- | --- | --- | --- |
| **R1** | **Cross-tenant data access** (guessed IDs, injected `orgId`, shared caches, stale RLS) | Critical | `orgId` comes only from verified JWT + D1 membership check; Neon RLS `FORCE`d per transaction via `set_config('app.tenant_id', $1, true)`; `tenantKey`/`tenantObjectName` reject traversal; `cacheScope: "private"` on all caller-scoped results. | `tests/tenancy/isolation.test.ts`, `test/security.test.ts` |
| **R2** | **Token replay / wrong audience / wrong issuer / expired token / token passthrough** | Critical | `requireMcpAuth` + explicit `verifyTokenClaims` checking `iss`, `aud === <origin>/mcp`, and `exp > now`; `noTokenPassthrough` guard ensures user Bearer tokens are never forwarded to Neon, Workers AI, or webhooks. | `test/security.test.ts` |
| **R3** | **Indirect prompt injection causing unintended writes** | High | Untrusted text from DB records, CSV imports, and events is tagged/framed as data-only (`wrapUntrustedData`), control characters stripped, and destructive tools require human confirmation via elicitation. | `test/security.test.ts` |
| **R4** | **Unconfirmed destructive or irreversible actions & confirmation replay** | High | Destructive/irreversible tools (`remove_member`, `clear_draft`, `add_policy_document`, `update_company_playbook`, `bulk_import_orders`) require `input_required` form-mode elicitation (with two-call fallback). `requestState` is HMAC-SHA256 sealed and bound to `orgId`, `userId`, `tool`, canonical `argsHash`, `expectedPhrase`, and short `exp` (5 min). | `test/security.test.ts` |
| **R5** | **Stale authority in background work** (removed or demoted user's Queue/Workflow/Task continues) | High | Every Queue consumer and Workflow step validates `TenantEnvelope` and re-queries D1 `member` for live membership & role immediately before each consequential write/publish; system jobs run under least-privilege service identity. | `test/imports.test.ts`, `test/server.test.ts`, `test/security.test.ts` |
| **R6** | **Over-privileged tokens & missing per-tool scope enforcement** | High | Least-privilege scopes (`mcp:read`, `mcp:write`, `mcp:admin`) enforced on every tool alongside D1 role checks, returning clear `403 Forbidden` / scope errors. | `test/security.test.ts` |
| **R7** | **Widget XSS / exfiltration via untrusted DB text** | Medium–High | React JSX auto-escapes all rendered strings (no `dangerouslySetInnerHTML`/`innerHTML`), and every widget resource declares strict CSP (`connectDomains: []`, `resourceDomains: []`, `baseUriDomains: []`). | `test/widgets.test.ts`, `test/security.test.ts` |
| **R8** | **Oversized, malformed, or injection-crafted inputs & SSRF** | Medium–High | Strict Zod schemas (lengths, ranges, regexes, enums), CSV size/row caps, formula-injection neutralization, and webhook URL SSRF blocking (rejects loopback, private IPs, metadata endpoints). | `test/security.test.ts`, `test/events.test.ts` |
| **R9** | **Secret leakage in code, logs, errors, or tool results** | Medium–High | `redactSecrets()` scrubs connection strings, Bearer tokens, and secret patterns from logs and tool errors; secrets live only in `.dev.vars` / Wrangler secrets; `clientSecret` and `webhookSecret` are never returned. | `test/security.test.ts` |
| **R10** | **Resource exhaustion / lack of audit trail** | Medium | Per-user DO rate limits on both write tools (`20/min`) and read/search tools (`60/min`), plus structured `auditToolCall` logging (`requestId`, `orgId`, `userId`, `tool`, `outcome`, `ts`) with zero secrets or PII. | `test/security.test.ts` |

---

## 5. Secret Hygiene & Rotation Procedures

| Secret | Purpose | Where Stored | Rotation Procedure |
| --- | --- | --- | --- |
| `BETTER_AUTH_SECRET` | Signs session cookies & OAuth/JWT keys | `.dev.vars` (local), `wrangler secret put BETTER_AUTH_SECRET` (prod) | Generate new 32+ byte hex secret, run `wrangler secret put BETTER_AUTH_SECRET`, and re-deploy. Existing sessions/tokens signed by the old key will require re-authentication. |
| `CONFIRMATION_HMAC_SECRET` | Seals/verifies `requestState` & fallback confirmation tokens | `.dev.vars` (local), `wrangler secret put CONFIRMATION_HMAC_SECRET` (prod) | Generate new 32+ byte hex secret and run `wrangler secret put CONFIRMATION_HMAC_SECRET`. In-flight confirmations (5-minute TTL) will simply prompt the user to re-confirm. |
| `CONNECTOR_DATABASE_URL` / `ENTERPRISE_CONNECTOR_DATABASE_URL` | Least-privilege Neon role (`stockroom_connector`, no `BYPASSRLS`) | Hyperdrive config (prod), `.dev.vars` (local) | Rotate password for `stockroom_connector` in Neon console, update Hyperdrive connection string via `wrangler hyperdrive update`, then revoke old password. |
| `DATABASE_URL` / `ENTERPRISE_DATABASE_URL` | Neon owner role for local migrations only (never deployed to Worker) | `.dev.vars` only | Rotate in Neon console and update local `.dev.vars`. |
| `CLOUDFLARE_API_TOKEN` | Local CLI scripts (`npm run embed`, `eval:retrieval`) | `.dev.vars` only (never deployed to Worker) | Create replacement token with `Workers AI: Read` in Cloudflare dashboard, update `.dev.vars`, revoke old token. |
| Company OIDC `clientSecret` & Webhook `webhookSecret` | Per-company SSO & event webhook HMAC signing | D1 `ssoProvider` / DO `UserState` | Admin re-runs `configure_company_sso` or re-subscribes with new `delivery.secret`; old secret is overwritten and never returned by any tool. |

---

## 6. Verification Status

- **Widget & skill bundles** (`npm run build:widgets`, `npm run build:skills`): passed.
- **TypeScript strict check** (`npx tsc`): passed with 0 errors.
- **Node security unit tests** (`node --import ./scripts/ts-extensions.mjs scripts/test-security-node.ts`): 8/8 passed (`verifyTokenClaims` issuer/audience/expiry, `assertNoTokenPassthrough`, `checkToolScope`, `sanitizeUntrustedText` / `wrapUntrustedData`, `isSafeExternalUrl`, `redactSecrets`, `createServiceIdentity`, `auditToolCall`).
- **Retrieval eval** (`npm run eval:retrieval -- --test`): passed at threshold `0.4` (10/10 policy, 2/2 abstentions, 7/8 semantic product, 3/3 SKU).
- **Workers runtime Vitest suite** (`test/security.test.ts`, `test/server.test.ts`, `tests/tenancy/isolation.test.ts`, etc.): written and typechecked, but `workerd.exe` could not start on this Windows host (exit code `-1073741515` / `STATUS_DLL_NOT_FOUND`, missing VC++ Redistributable DLLs). Run `npm test` on a host with `workerd` runtime support or in CI before tagging `step-16-done`.
