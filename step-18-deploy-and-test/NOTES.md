**Live `/mcp` URL:** https://learn-mcp-step-18-production.rabeetdev.workers.dev/mcp  
**Staging `/mcp` URL:** https://learn-mcp-step-18-staging.rabeetdev.workers.dev/mcp

**Project Defence:** [Video recording](https://drive.google.com/file/d/1vaJoDSBgslTJPRoaRsoZAE-Ng4dbOgl-/view?usp=sharing)

# Step 18: Deploying and Testing on claude.ai, Claude Desktop and ChatGPT — Notes

## What I Built

- **Isolated `dev`, `staging`, and `production` Environments (`wrangler.jsonc` & `package.json`):** I renamed the Worker and MCP server to `learn-mcp-step-18` (`compatibility_date: 2026-12-05`) and configured isolated `ENVIRONMENT` variables, `SETTINGS_KV` namespaces, `AUTH_DB` D1 databases, `USER_STATE` Durable Object bindings, dedicated Queues & DLQs (`order-imports-step-18`, `events-step-18`), `SALES_REPORT_WORKFLOW`, and `HYPERDRIVE` / `HYPERDRIVE_ENTERPRISE` bindings (plus a `custom_domain` route template for `production`). I also added environment-specific npm scripts (`deploy:*`, `rollback:*`, `versions:*`, `tail:*`, `db:migrate:d1:*`, and `evals:staging`).
- **Release-Gated CI/CD (`.github/workflows/ci.yml` & `scripts/run-evals.ts`):** I added `--min-pass-rate` (`EVAL_MIN_PASS_RATE`) to `scripts/run-evals.ts` so CI blocks production releases if the staging eval pass rate drops below `85%`, and extended `.github/workflows/ci.yml` with `verify-step-18` (every push/PR), `deploy-staging` (merge to `main`), `eval-staging` (30-prompt evals against staging with `ANTHROPIC_API_KEY`), and `deploy-production` (gated by GitHub `production` environment manual approval).
- **Cross-Client Test Plan & Release Docs:** I created `CROSS_CLIENT_TEST_PLAN.md` covering all 29 tools, 4 MCP Apps widgets (`OrdersTable`, `SalesChart`, `OrderForm`, `TaskStatus`), skills, resources, prompts, and cross-tenant isolation checks across `claude.ai`, `Claude Desktop`, and `ChatGPT`, alongside `RELEASE_CHECKLIST.md` and `CHANGELOG.md` for SemVer releases, gradual rollouts (`wrangler versions upload` / `deploy`), observability checks, and one-step rollbacks.

## What I Learned

In this step, I learned how to separate `staging` and `production` cleanly across Cloudflare Workers, D1, KV, Queues, Hyperdrive, and Neon branches so testing never risks live data or earlier graded steps. I also learned how to wire automated evals (`--min-pass-rate`) and manual GitHub environment approvals into CI/CD before production deploys, and why practicing rollbacks (`wrangler versions` / `rollback:staging`) and testing all tools and widgets across `claude.ai`, `Claude Desktop`, and `ChatGPT` catches client-specific quirks early.

## How to Confirm Environments, CI Gates, and Provisioning

1. **Neon Databases:** Staging runs in a dedicated Neon project (`AI_Worker_Hackathon_2`) so earlier steps remain intact, and Production runs on the `production` branch in `AI_Worker_Hackathon`—both configured with `stockroom_connector` (`NOBYPASSRLS`) and all 11 migrations applied.
2. **Cloudflare Resources & Secrets:** Provisioned separate `SETTINGS_KV` namespaces, `AUTH_DB` D1 databases (with all 3 auth migrations applied), Hyperdrive configs, and all 12 Queues & DLQs for `staging` and `production`, with `BETTER_AUTH_SECRET` and `CONFIRMATION_HMAC_SECRET` set per environment via `wrangler secret put`.
3. **CI & Rollback Readiness:** `verify-step-18` -> `deploy-staging` -> `eval-staging` -> `deploy-production` gates releases automatically, and `npm run rollback:staging` / `rollback:production` revert Worker versions in one command.

## Verification Results

- Applied all 11 Neon migrations (`db:setup-role`, `db:migrate`) and all 3 D1 auth migrations on both `staging` and `production`.
- Deployed `learn-mcp-step-18-staging` (`https://learn-mcp-step-18-staging.rabeetdev.workers.dev/mcp`) and `learn-mcp-step-18-production` (`https://learn-mcp-step-18-production.rabeetdev.workers.dev/mcp`).
- Documented the full cross-client test matrix in `CROSS_CLIENT_TEST_PLAN.md` and release/rollback steps in `RELEASE_CHECKLIST.md` and `CHANGELOG.md`.

## Testing in Claude and ChatGPT

Connect `https://learn-mcp-step-18-production.rabeetdev.workers.dev/mcp` (and staging when validating releases) in **claude.ai**, **Claude Desktop**, and **ChatGPT** and work through `CROSS_CLIENT_TEST_PLAN.md`.

Use these natural prompts across all three clients:

1. **Orders table & sales chart:**
   > Show me our latest pending orders in a table, and then give me a monthly sales chart for this quarter.

   Expect `OrdersTable` and `SalesChart` to render cleanly with only the signed-in company's data.
2. **Order form & sales report task:**
   > Open a blank order form for me, and also start a 2026 sales report so I can track its progress.

   Expect `OrderForm` to open and `TaskStatus` (or the Step 13 fallback flow in clients without Tasks) to track the report.
3. **Cross-tenant isolation:**
   > (Signed in to a second company account) Check our recent orders and company settings.

   Expect zero data from the first company to appear.
