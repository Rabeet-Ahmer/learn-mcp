# Client Handover & Validation — Stockroom Inventory

## 1. Discovery Notes (30-Minute Interview)

- **Client**: Crescent Cold-Chain & Packaging Supply (small regional distributor, 14 staff, 2 warehouse managers, ~180 active SKUs across 4 categories).
- **Current workflow**: Stock counts live in a shared spreadsheet updated at end-of-day; purchase orders are typed into email templates by checking supplier PDFs for MOQs and freight minimums.
- **Pain points**:
  1. Staff frequently miss low-stock SKUs (`on_hand <= reorder_point`) until a rush order fails.
  2. Warehouse staff build reorder lists across several Slack messages, and managers lose track of who approved what.
  3. Staff spend 15–20 minutes hunting through supplier terms PDFs for MOQ, freight thresholds, and return windows.
  4. Multiple branch/company accounts need strict separation so one distributor never sees another's suppliers, pricing, or POs.

## 2. One-Page Proposal

- **Scope (In Scope)**:
  - Multi-tenant remote MCP server on Cloudflare Workers (`learn-mcp-step-21`) usable directly inside **Claude** and **ChatGPT**.
  - 3NF Neon Postgres inventory database (`suppliers`, `products`, `stock_movements`, `purchase_orders`, `purchase_order_items`, `company_settings`) with forced Row-Level Security.
  - 4 intent-driven MCP App screens: **Stock Table**, **Reorder Form**, **Purchase-Order Card**, and **Inventory KPI Dashboard** (plus **Plan & Usage**).
  - Role separation (`staff` vs `manager`) with explicit confirmation prompts before submitting, creating, or cancelling POs or archiving SKUs.
  - Semantic search (`pgvector` + `@cf/baai/bge-m3`) over supplier terms, return policies, and catalog specs with `[source:line]` citations and abstention when unsupported.
  - Persistent per-user PO drafts & write rate limits via Durable Objects.
  - Self-serve SaaS plans (`Free`, `Pro $29/mo`, `Team $99/mo`) with Stripe Checkout.
- **Out of Scope**:
  - Barcode scanner hardware integration, automated EDI/AS2 supplier transmission, multi-warehouse bin-level transfers, and enterprise SAML SSO (available as Phase 2).

## 3. Pricing & Underlying Costs

- **Suggested Price**: **$49 / month per company** (or **$29/mo Pro** / **$99/mo Team** on self-serve tiers).
- **Estimated Monthly Infrastructure Cost (per 10 active companies)**:
  - Cloudflare Workers Paid ($5/mo base) + D1 + Durable Objects: ~$5–$8/mo.
  - Neon Postgres Launch/Scale (shared multi-tenant DB with RLS): ~$19/mo.
  - Workers AI (`@cf/baai/bge-m3` embeddings): < $1/mo at typical query volume.
  - **Gross margin**: > 80% at 10+ paying companies.

## 4. Live Demo Feedback

- *(Record notes from your live walkthrough with the client or classmate here after deploying and testing.)*
  - Feedback 1:
  - Feedback 2:

## 5. Acceptance Tests (in the Client's Words)

| # | Acceptance Criterion | Result |
| --- | --- | --- |
| 1 | "When I ask what's running low, show me a table of low-stock SKUs with a button to start a reorder." | Pending live test |
| 2 | "Let my warehouse staff add items to a PO draft over several messages without losing them, but don't let them submit or cancel a PO without a manager." | Pending live test |
| 3 | "When I ask about a supplier's minimum order quantity or return window, give me the exact rule and file/line citation—or tell me if it's not in our docs." | Pending live test |
| 4 | "When a manager marks a PO received, automatically increase on-hand stock and log the stock movement." | Pending live test |
| 5 | "Prove that Company A can never see or modify Company B's products, suppliers, or purchase orders." | Pending live test |
