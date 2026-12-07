# Changelog (`learn-mcp-step-18`)

All notable changes to Stockroom's remote MCP server for Step 18 are documented in this file.

## [0.1.0] - 2026-12-05

### Added
- Separate `dev`, `staging`, and `production` environments in `wrangler.jsonc` with isolated KV, D1, Queues (and DLQs), Workflows, Hyperdrive configs, and Durable Object bindings.
- Environment-specific deploy, D1 migration, version listing, tailing, and rollback npm scripts in `package.json`.
- `--min-pass-rate` threshold enforcement in `scripts/run-evals.ts` to block production releases if staging evals drop below 85%.
- Extended `.github/workflows/ci.yml` with `verify-step-18`, `deploy-staging`, `eval-staging` (eval gate), and `deploy-production` (manual approval via GitHub `production` environment).
- `CROSS_CLIENT_TEST_PLAN.md` covering all 29 tools, 4 widgets, skills, resources, prompts, and tenant-isolation checks across `claude.ai`, `Claude Desktop`, and `ChatGPT`.
- `RELEASE_CHECKLIST.md` covering SemVer, changelog, gradual rollout, observability checks, and rollback steps.
