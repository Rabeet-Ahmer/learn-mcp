# Release & Rollback Checklist (`learn-mcp-step-18`)

Follow this checklist for every staging and production release.

---

## 1. Versioning & Changelog

- [ ] Bump `"version"` in `package.json` and `src/server.ts` (`McpServer({ name: "learn-mcp-step-18", version: "X.Y.Z" })`) following SemVer (`MAJOR.MINOR.PATCH`).
- [ ] Add an entry to `CHANGELOG.md` (date, version, summary of tools/widgets/migrations added or changed, and any breaking schema or env var changes).
- [ ] Confirm `compatibility_date` in `wrangler.jsonc` is current and no secrets or `.dev.vars` values are staged in Git (`git status`).

---

## 2. Pre-Release Checks (Local & CI)

- [ ] Run `npm run typecheck` (`build:widgets` + `build:skills` + `wrangler types` + `tsc`).
- [ ] Run `npm test` (unit tests, MCP integration tests, cross-tenant RLS/isolation suite, and retrieval evals).
- [ ] Run `npm run evals -- --validate` to verify the 30-prompt eval manifest.
- [ ] Verify Neon migrations (`npm run db:migrate:all`) and D1 migrations (`npm run db:migrate:d1:staging`) are additive and backwards-compatible with the currently running Worker version.
- [ ] Confirm secrets exist in the target environment (`wrangler secret list --env staging` / `--env production`):
  - `BETTER_AUTH_SECRET`
  - `CONFIRMATION_HMAC_SECRET`

---

## 3. Staging Deploy & Automated Eval Gate

- [ ] Merge to `main` (triggers `.github/workflows/ci.yml`):
  1. `verify-step-18` passes `typecheck`, `test`, and `evals --validate`.
  2. `deploy-staging` applies D1 migrations, deploys `learn-mcp-step-18-staging`, and verifies `200` on `/.well-known/oauth-protected-resource/mcp` and `401` on unauthenticated `POST /mcp`.
  3. `eval-staging` runs `npm run evals -- --require-api --min-pass-rate 85` against staging and blocks production if the pass rate drops below 85%.
- [ ] Inspect the uploaded `staging-eval-results` artifact in GitHub Actions.

---

## 4. Gradual Rollout to Production

For low-risk releases, approve `deploy-production` in GitHub Actions. For higher-risk changes, use Cloudflare Workers **gradual deployments** (`versions upload` + `versions deploy` traffic splitting):

```bash
# 1. Build widgets and skills, then upload a new version without shifting 100% traffic yet
npm run build:widgets && npm run build:skills
npx wrangler versions upload --env production --message "vX.Y.Z: <summary>"

# 2. List versions to get the new Version ID
npm run versions:production

# 3. Shift 10% of traffic to the new version, 90% to the previous stable version
npx wrangler versions deploy <NEW_VERSION_ID>@10 <PREVIOUS_VERSION_ID>@90 --env production --yes

# 4. Watch logs & error rate for 10-15 minutes; if healthy, promote to 100%
npx wrangler versions deploy <NEW_VERSION_ID>@100 --env production --yes
```

---

## 5. What to Watch in Logs and Traces After Each Release

Run live tailing (`npm run tail:production`) and check **Cloudflare Dashboard → Workers & Pages → `learn-mcp-step-18-production` → Observability (Logs & Traces)**:

- [ ] **HTTP & Auth errors:** Watch for spikes in `5xx` responses or unexpected `401`/`403` bursts on `/mcp` or `/api/auth/*`.
- [ ] **Structured tool-call logs (`mcp_tool_call`):** Filter by `result: "error"` and inspect `tool`, `orgId`, `requestId`, `durationMs`, and `errorType`.
- [ ] **Traces (`withSpan`):**
  - `db.neon.transaction` latency and connection errors (Hyperdrive + Neon RLS).
  - `queue.order_imports.*` and `queue.events.*` consumer failures or messages landing in `-dlq`.
  - `workflow.sales_report.*` step timeouts or stuck approvals.
- [ ] **Resource limits:** Check Workers Analytics for CPU time spikes or Durable Object (`UserState`) storage/error anomalies.
- [ ] **Cross-tenant sanity:** Confirm every `mcp_tool_call` log carries the expected `orgId` and no secrets/PII appear in logs (verified by `redact.ts` and `redact_query_string: true`).

---

## 6. Rollback Procedure

If error rates rise, evals regress, or a client breaks after a release:

```bash
# 1. Inspect recent versions and identify the last known-good Version ID
npm run versions:production

# 2. Roll back immediately to the previous stable version
npm run rollback:production
# (or specify a version explicitly:)
# npx wrangler rollback <PREVIOUS_VERSION_ID> --env production --yes --message "Rollback due to <reason>"

# 3. Verify production health
curl -s -o /dev/null -w "%{http_code}\n" https://<your-production-domain>/.well-known/oauth-protected-resource/mcp
```

> **Note on database migrations:** Cloudflare rollback reverts Worker code and bindings immediately, not database schemas. Keep all Neon and D1 migrations additive/backwards-compatible so a rolled-back Worker continues to run cleanly against the current schema.
