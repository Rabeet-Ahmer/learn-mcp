# Distribution & Directory Submission — Stockroom Sales MCP

This document prepares the **Stockroom Sales MCP Server** (`learn-mcp-step-20`) for submission to **Claude's Connectors Directory** and **ChatGPT's Plugin Directory**, and records when to choose a public listing versus a private custom connector.

---

## 1. Public Listing vs. Custom Connector

| Scenario | Recommended Path | Reason |
| --- | --- | --- |
| Self-serve SMB distributors discovering Stockroom | **Public Directory Listing** (Claude Connectors + ChatGPT Plugins) | Built-in discovery, directory trust badge, OAuth 2.1 sign-up, and Stripe self-serve Free / Pro / Team plans. |
| Dedicated enterprise client with custom SSO & private Neon DB | **Private Custom Connector** | Client connects directly to their dedicated Worker / custom domain without exposing an internal endpoint publicly. |

---

## 2. Claude Connectors Directory Pre-Flight Checklist

Matches `.claude/skills/build-mcp-app/references/directory-checklist.md` and Anthropic's review criteria:

- [x] **Auth:** OAuth 2.1 via Better Auth (`@better-auth/mcp`, `@better-auth/cimd`) with dynamic client registration and CIMD metadata; no static bearer tokens.
- [x] **Tool annotations:** Every tool sets `annotations.title`, `readOnlyHint`, `destructiveHint`, `idempotentHint`, and `openWorldHint` accurately (for example `get_my_plan` has `readOnlyHint: true`; `upgrade_plan` has `openWorldHint: true`).
- [x] **Tool names:** All tool names are `<= 64` characters in `snake_case` (e.g. `get_my_plan`, `upgrade_plan`, `get_sales_kpis`, `generate_sales_report`).
- [x] **Widget layout:** `plan-usage` and all 5 dashboard widgets render inline (`<= 500px` height), with no nested scroll containers, `44px` minimum touch targets, and WCAG-AA contrast in light and dark modes.
- [x] **Theming:** `widgets/shared/theme.css` sets `background: transparent`, `<meta name="color-scheme" content="light dark">`, and adopts host tokens via `applyHostStyleVariables` in `widgets/shared/runtime.ts`.
- [x] **External links & Allowed link URIs:** `plan-usage` opens Stripe Checkout via `app.openLink({ url })` — never an inline card form. **Allowed link URIs to declare in connector settings:** `https://checkout.stripe.com`.
- [x] **Helper tools:** All registered tools are user/model-facing; no internal geometry/image helper tools are exposed without `_meta.ui.visibility: ["app"]`.
- [x] **Cost & destructive confirmations:** Costly actions (e.g., year-long `generate_sales_report`) confirm via form-mode elicitation; upgrades confirm via URL-mode elicitation to Stripe Checkout (with plain-link fallback).
- [ ] **Screenshots (pending live capture):** 3–5 PNGs (`>= 1000px` wide), cropped to the app response only (no prompt text in frame), plus `claude.png` and `chatgpt.png` for bootcamp submission.

---

## 3. ChatGPT Plugin Directory Checklist

- [x] **Transport:** Stateless Streamable HTTP at `/mcp` over HTTPS with CORS headers (`GET, POST, DELETE, OPTIONS`).
- [x] **Authentication:** OAuth 2.1 discovery at `/.well-known/oauth-protected-resource/mcp` and `/.well-known/oauth-authorization-server`.
- [x] **Legal URLs served by Worker:** `/privacy` and `/terms` return valid HTML pages.
- [x] **No card collection in chat:** `upgrade_plan` creates a Stripe Checkout Session on the server and returns an external `https://checkout.stripe.com/...` URL.
- [ ] **Live custom domain & reviewer credentials:** Pending final production domain and reviewer account seeding (see Section 7).

---

## 4. Privacy Policy & Terms of Service Draft

Live endpoints served by the Worker:
- Privacy Policy: `https://<your-domain>/privacy`
- Terms of Service: `https://<your-domain>/terms`

### Privacy Policy Summary
- **Data collected:** Authenticated user profile (name, email, organization membership) in Cloudflare D1; company sales, order, policy, and subscription records in Neon Postgres isolated by `org_id` and forced Row-Level Security (`app.tenant_id`).
- **Payment data:** Card numbers and billing details are collected exclusively by Stripe on Stripe-hosted Checkout pages (`https://checkout.stripe.com`) and never pass through Stockroom's MCP server or AI chat transcripts.
- **Data retention & deletion:** Organizations may request export or deletion by contacting `privacy@stockroom.example.com`.

### Terms of Service Summary
- **Plans & limits:** Free (`$0/mo`, 100 monthly units), Pro (`$29/mo`, 5,000 monthly units), and Team (`$99/mo`, 25,000 monthly units).
- **Enforcement & cancellation:** Usage is metered per company in a dedicated Durable Object (`org:<orgId>`). Subscriptions are billed monthly via Stripe and may be canceled at any time; queued background jobs stop at their next run-time entitlement check upon cancellation.

---

## 5. Reviewer Test Account Plan

Provide reviewers with a dedicated sandbox organization so they can test both free-limit enforcement and Stripe test-mode upgrades without using real payment cards:

- **Demo Organization:** `Stockroom Reviewer Demo` (`org_reviewer_demo`)
- **Reviewer Account:** `reviewer@stockroom-demo.example.com` (role: `owner`, pre-seeded in `AUTH_DB`)
- **Pre-seeded Data:** 25 sample sales orders, 6 product SKUs, and 4 policy documents on the `step-20` Neon branch.
- **Stripe Test Mode Card:** Use Stripe's official test card `4242 4242 4242 4242`, any future expiry, any 3-digit CVC.
- **Verification Flow for Reviewers:**
  1. Connect to `/mcp` via OAuth 2.1 and select `Stockroom Reviewer Demo`.
  2. Call `get_my_plan` to view the `PlanUsage` widget (`Free` plan, `0 / 100` units).
  3. Run `get_sales_kpis` or `list_orders` to see live usage increment.
  4. Call `upgrade_plan` (`planId: "pro"`) -> opens Stripe Checkout (test mode) via URL-mode elicitation.
  5. Complete test checkout -> return to chat -> call `get_my_plan` to confirm plan updated to `Pro` (`5,000` monthly units) via verified Stripe webhook.

---

## 6. Screenshot Requirements

| File | Client | Required Content | Rules |
| --- | --- | --- | --- |
| `claude.png` | claude.ai / Claude Desktop | Usage limit reached message + `get_my_plan` widget after test-mode upgrade | PNG, `>= 1000px` wide, crop out private data & prompt text for directory |
| `chatgpt.png` | ChatGPT (custom MCP) | Usage limit reached message + `get_my_plan` after test-mode upgrade | PNG, `>= 1000px` wide, crop out private data & prompt text for directory |

---

## 7. What Is Still Missing Before Submitting

1. **Custom Domain:** Uncomment and configure a custom domain in `wrangler.jsonc` (`mcp.yourdomain.com`) instead of `*.workers.dev`.
2. **Stripe Test-Mode Credentials & Products:** Create `Pro` ($29/mo) and `Team` ($99/mo) products/prices in Stripe test mode, register the `/webhooks/stripe` endpoint in Stripe, and set `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_PRO`, and `STRIPE_PRICE_TEAM` via `wrangler secret put`.
3. **Neon `step-20` Branch & Migration `0012`:** Branch `step-20` from `step-19`, run `npm run db:migrate`, and point Hyperdrive at `step-20`.
4. **D1 Migration `0004` & Worker Deploy:** Apply `0004_billing_index.sql` to `AUTH_DB` and run `npm run deploy`.
5. **Reviewer Account & Screenshots:** Seed the reviewer test account and capture `claude.png` and `chatgpt.png`.
