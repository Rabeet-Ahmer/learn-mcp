**Live MCP URL:** https://learn-mcp-step-16.rabeetdev.workers.dev/mcp

# Step 16: Security Hardening for MCP Servers — Notes

## What I Built

- **Threat Model & Verification Matrix (SECURITY.md):** I renamed the Worker to `learn-mcp-step-16` (with `order-imports-step-16` and `events-step-16` queues + DLQs) and documented the full threat model and verification matrix in `SECURITY.md`.
- **Token Validation, No Passthrough & Least-Privilege Scopes (`src/security/`):** I added explicit JWT `iss`, `aud` (`<origin>/mcp`), and `exp` verification in `src/security/token.ts` and `src/index.ts`, `assertNoTokenPassthrough` before outbound webhook calls, and least-privilege OAuth scopes (`mcp:read`, `mcp:write`, `mcp:admin`) in `src/security/scopes.ts` and `src/auth/config.ts`, enforced alongside D1 admin role checks in `src/security/guard.ts`.
- **Stateless Elicitation & Confirmation Fallback (`src/security/confirmation.ts`):** I implemented HMAC-SHA256 sealed `requestState` (`input_required` form-mode elicitation) plus a plain two-call `confirmationToken` fallback for destructive or irreversible tools (`remove_member`, `clear_draft`, `add_policy_document`, `update_company_playbook`, `bulk_import_orders`), bound to company, user, tool, arguments, and expiry.
- **Injection, SSRF, CSP, Secrets, Rate Limits, & Audit (`src/security/`):** I added untrusted-data sanitization/framing (`src/security/untrusted.ts`), SSRF blocking (`isSafeExternalUrl` in `src/tools/validation.ts`), strict empty widget CSP (`src/widgets/resources.ts`), secret redaction (`src/security/secrets.ts`), per-user read rate limiting (`READ_RATE_LIMIT = 60/min` in `UserState`), and structured tool audit logging (`src/security/audit.ts`).

## What I Learned

In this step, I learned how to layer defense-in-depth across an MCP server without breaking stateless Workers: verifying `iss`, `aud`, and `exp` on every request, pairing OAuth scopes with live D1 role checks, and preventing token passthrough on outbound webhooks. I also learned how HMAC-sealed `requestState` lets destructive tools confirm with the user via form-mode elicitation (with a two-call fallback for clients without elicitation) while binding confirmations to the exact company, user, and arguments so a retry from anyone else is refused.

## How to Confirm Security Controls and Tenant Isolation

1. **Deployment, Neon Branch, & Secrets:** Deployed `learn-mcp-step-16` (`https://learn-mcp-step-16.rabeetdev.workers.dev`) with `BETTER_AUTH_SECRET` and `CONFIRMATION_HMAC_SECRET` set via `wrangler secret put` (and `.dev.vars` locally, gitignored), plus dedicated `order-imports-step-16` and `events-step-16` queues. Reused the `step-13` Neon branch via the existing Hyperdrive bindings (due to Neon's 10-branch free-tier limit) with no new schema migrations.
2. **Confirmation & Scope Enforcement:** Destructive tools require both the matching OAuth scope (`mcp:write` / `mcp:admin`), D1 role check, and a valid sealed confirmation bound to the caller's `orgId` and `userId`.
3. **Widget CSP & Outbound Safety:** Widget resources serve with a strict empty CSP, untrusted text is sanitized/framed, and outbound webhook URLs pass `isSafeExternalUrl` and `assertNoTokenPassthrough`.

## Verification Results

- Live deploy (`https://learn-mcp-step-16.rabeetdev.workers.dev`): `GET /.well-known/oauth-protected-resource/mcp` returned `200`, and unauthenticated `POST /mcp` returned `401`.
- Security controls and verification matrix documented in `SECURITY.md`.

## Testing in Claude and ChatGPT

Connect `https://learn-mcp-step-16.rabeetdev.workers.dev/mcp` as a custom MCP connector in **Claude** (`claude.ai` / Claude Desktop) and **ChatGPT** (Developer Mode / ChatGPT Plugins).

Use these natural prompts in each client:

1. **Destructive action confirmation:**
   > Clear my current draft order.

   Expect a confirmation prompt (form-mode elicitation or two-call confirmation token) before the draft is actually cleared, rather than deleting immediately.
2. **Admin-only destructive action:**
   > (As a `member`, not `admin`) Remove a member from our company, or overwrite one of our policy documents.

   Expect a clear permission-denied error enforced by both OAuth scope and D1 role checks.
3. **SSRF & unsafe URL rejection:**
   > (As `admin`) Set up a webhook or event delivery URL pointing to `http://127.0.0.1:8080/hook` or `http://169.254.169.254/latest/meta-data/`.

   Expect `isSafeExternalUrl` to reject internal/loopback/metadata addresses with a clear validation error.
