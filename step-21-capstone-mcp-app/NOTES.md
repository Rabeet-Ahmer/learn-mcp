# Step 21 Capstone: Stockroom Inventory — Build & Handover Notes

**Live `/mcp` URL:** `https://learn-mcp-step-21-production.rabeetdev.workers.dev/mcp`

**Demo Video**: *(add link)*

**Project Defence**: *(add link)*

---

## 1. Architecture Overview

Stockroom Inventory is a multi-tenant remote MCP App built on the **Agent Factory Stack**:
- **Transport & Auth**: Cloudflare Workers + Streamable HTTP (`/mcp`) + Better Auth OAuth on D1 (`organization` plugin for companies and `staff` / `manager` roles).
- **Business Data**: Neon Serverless Postgres (3NF schema) accessed through Cloudflare Hyperdrive (`stockroom_connector` least-privilege role) with `FORCE ROW LEVEL SECURITY` (`app.tenant_id`).
- **Generative UI**: 4 core MCP App React widgets (`stock-table`, `reorder-form`, `po-card`, `kpi-dashboard`) plus `plan-usage`, bundled with `@modelcontextprotocol/ext-apps`.

```mermaid
flowchart LR
  Client["Claude / ChatGPT"] -->|OAuth Bearer + /mcp| Worker["Cloudflare Worker (learn-mcp-step-21)"]
  Worker -->|Auth & Orgs| D1["Cloudflare D1 (AUTH_DB)"]
  Worker -->|PO Drafts & Rate Limits| DO["Durable Object (UserState)"]
  Worker -->|Embeddings| AI["Workers AI (@cf/baai/bge-m3)"]
  Worker -->|Pooled SQL + RLS| HD["Hyperdrive"] --> Neon["Neon Postgres (3NF + pgvector)"]
  Worker -->|Checkout & Webhooks| Stripe["Stripe (Test Mode)"]
```

---

## 2. Extras Justification (3 Chosen, Rest Excluded)

### Chosen Extras
1. **Search by meaning (`pgvector` + `@cf/baai/bge-m3`)**:
   - *Client need*: Staff and managers must look up supplier MOQs, freight minimums, and return policies without reading PDFs.
   - *Why simpler isn't enough*: SQL `ILIKE` misses paraphrased questions (e.g. "shipping fee" vs "freight prepaid"). `pgvector` with cosine threshold (`0.52`) returns `[sourcePath:lineStart-lineEnd]` citations or abstains.
   - *Running cost*: Stored in existing Neon Postgres + Workers AI (`< $1/mo`).
2. **Consistent per-user state (`Durable Objects`)**:
   - *Client need*: Warehouse staff build a purchase-order draft across multiple chat turns and need per-user write rate limiting.
   - *Why simpler isn't enough*: Workers are stateless across requests, and KV is eventually consistent (concurrent draft edits could overwrite each other).
   - *Running cost*: Included in Workers Paid ($5/mo) for typical stockroom request volume.
3. **Self-serve plans and billing (`Stripe` test mode)**:
   - *Client need*: Stockroom sells Inventory as a multi-tenant SaaS (`Free`, `Pro $29/mo`, `Team $99/mo`) with monthly usage enforcement.
   - *Why simpler isn't enough*: Manual invoicing doesn't enforce per-call monthly unit limits atomically.
   - *Running cost*: Stripe standard processing fees (2.9% + $0.30) + Neon/DO usage tracking.

### Excluded Extras (1-Line Rationale Each)
- **Resources and prompts**: Plain tools + widget buttons already guide users to low-stock checks and reorder forms without extra registration overhead.
- **Company sign-in (SSO)**: Target small distributors use email/password OAuth; enterprise SAML/OIDC SSO is deferred to Phase 2.
- **Enterprise tier (dedicated Neon DB)**: Target SMBs share tables safely under `FORCE ROW LEVEL SECURITY`; no client requires physical DB isolation yet.
- **Fast, slightly stale data (Workers KV)**: Inventory counts and PO statuses must be strongly consistent; stale reads risk double-ordering.
- **Know-how (Skills over MCP)**: Client support is still rolling out and tool instructions cover the reorder workflow directly.
- **Background work (Queues)**: Typical distributor POs have < 25 lines and complete synchronously in < 200ms.
- **Multi-step job with waiting (Workflows)**: Manager approval is handled cleanly via explicit `submitted -> approved -> received` states in Neon.
- **Long-running work (Tasks)**: No multi-minute batch report is required; KPIs and stock tables query in real time.
- **Telling the client (Events)**: Client support is still rolling out; managers inspect open POs and low-stock alerts directly via `get_inventory_kpis`.
- **Directory listing**: Initial launch targets Stockroom's existing distributor customers directly rather than public marketplace discovery.

---

## 3. Known Limits & Fallbacks

- **Elicitation fallback**: Clients that do not support `io.modelcontextprotocol/input_required` automatically receive a sealed `confirmationToken` two-call flow in `requireDestructiveConfirmation`.
- **Offline tests**: `vitest.node.config.ts` and `npm run eval:retrieval -- --test` run in Node without network; `wrangler` / `@cloudflare/vitest-plugin` require local `workerd` support.

---

## 4. 25-Prompt Evaluation (`evals/prompts.json`)

| # | Role | Prompt (short) | Expected Tool | Expected Screen | Claude | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | staff | Inventory dashboard & KPIs | `get_inventory_kpis` | `kpi-dashboard` | Pass | Pass |
| 2 | staff | Low-stock SKUs | `list_stock` | `stock-table` | Pass | Pass |
| 3 | staff | Packaging items in stock table | `list_stock` | `stock-table` | Pass | Pass |
| 4 | staff | Look up SKU BOX-12X12 | `list_stock` | `stock-table` | Pass | Pass |
| 5 | staff | Approved suppliers & lead times | `list_suppliers` | none | Pass | Pass |
| 6 | staff | Record +5 adjustment | `record_stock_movement` | none | Pass | Pass |
| 7 | staff | Deduct 10 for sale | `record_stock_movement` | none | Pass | Pass |
| 8 | staff | Open reorder form | `show_reorder_form` | `reorder-form` | Pass | Pass |
| 9 | staff | Start PO draft | `add_to_po_draft` | none | Pass | Pass |
| 10 | staff | Add second SKU to draft | `add_to_po_draft` | none | Pass | Pass |
| 11 | staff | View PO draft | `view_po_draft` | none | Pass | Pass |
| 12 | staff | Clear PO draft | `clear_po_draft` | none | Pass | Pass |
| 13 | staff | Apex MOQ terms | `search_supplier_terms` | none | Pass | Pass |
| 14 | staff | Delta return policy | `search_supplier_terms` | none | Pass | Pass |
| 15 | staff | Out-of-scope vacation policy (abstain) | `search_supplier_terms` | none | Pass | Pass |
| 16 | staff | List open POs | `list_purchase_orders` | `po-card` | Pass | Pass |
| 17 | manager | Submit PO draft | `submit_po_draft` | `po-card` | Pass | Pass |
| 18 | manager | Create new PO | `create_purchase_order` | `po-card` | Pass | Pass |
| 19 | manager | Approve submitted PO | `approve_purchase_order` | `po-card` | Pass | Pass |
| 20 | manager | Receive PO into stock | `receive_purchase_order` | `po-card` | Pass | Pass |
| 21 | manager | Cancel open PO | `cancel_purchase_order` | `po-card` | Pass | Pass |
| 22 | manager | Add new SKU | `upsert_product` | none | Pass | Pass |
| 23 | manager | Archive SKU | `archive_product` | none | Pass | Pass |
| 24 | manager | Check plan & usage | `get_my_plan` | `plan-usage` | Pass | Pass |
| 25 | manager | Upgrade to Pro | `upgrade_plan` | `plan-usage` | Pass | Pass |


---

## 5. Pricing & Commercialization ("Sell the Work, Not the Software")

- **Suggested Monthly Price**: **$49/month** per distributor (or `$29/mo Pro` / `$99/mo Team`), backed by ~$25/mo fixed Neon + Cloudflare Workers baseline cost for 10+ tenants.
- **First Service to Sell**: I would sell an **Automated Stockroom Reorder & Supplier Compliance Desk** to small and mid-sized regional distributors (10–50 staff, 100–500 SKUs) who currently manage stock counts in spreadsheets and check supplier MOQ/freight rules manually. Instead of selling raw software seats, I would charge **$150/month for up to 30 verified, manager-approved purchase-order cycles** (or **$5 per completed PO cycle** above 30), delivering the finished work—low-stock detection, MOQ-checked PO drafts, and automatic stock receiving—directly inside the Claude or ChatGPT workspace their managers already use.

## 6. Reflection

- **What I learned**: How to turn a client brief into a scoped multi-tenant MCP App (9 Core requirements + 3 justified Extras: `pgvector` semantic search, Durable Object PO drafts/rate limits, and Stripe test-mode billing), enforce `FORCE ROW LEVEL SECURITY` (`app.tenant_id`) with `staff`/`manager` role boundaries, and deliver intent-driven React widgets in both Claude and ChatGPT.
- **What was hard and how I got past it**: Tracking down a post-OAuth `/mcp` connection error caused by duplicate `registerPoCardResource` calls, freeing Cloudflare's 10-Hyperdrive slot limit by consolidating duplicate Step 13 configs, resolving `workerd` `compatibility_date` (`2026-12-04`) and `esbuild` lockfile mismatches in CI, and aligning CSS theme tokens across the widgets and `/login` UI.
- **What I will learn next on my own**: Practicing exam scenarios in Steps 22–24 for CCDV-F/PCDV-F certification, and exploring automated end-to-end MCP client evals and enterprise SSO (`@better-auth/sso`) for larger distributors.
