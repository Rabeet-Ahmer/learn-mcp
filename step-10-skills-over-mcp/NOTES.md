**Live MCP URL:** https://learn-mcp-step-10.rabeetdev.workers.dev/mcp 

**Project Defence:** [Video Recording](https://drive.google.com/file/d/1paExMWkoaw6EY0y-1LAMIBJUgSljj7dO/view?usp=sharing)

# Step 10: Skills over MCP — Notes

## What I Built

- **Shared Skill (`monthly-sales-review` at `skill://monthly-sales-review/SKILL.md`):** I authored the shared skill in `src/skills/monthly-sales-review/` (with `references/report-template.md`), inlined by `scripts/build-skills.mjs` into `src/skills/generated.ts` (gitignored). It guides the model to fix a period, call `get_sales_summary` (`month`, `product`, `customer`), check `list_orders`, pull in the company playbook when listed, choose chart/table widgets, and write a short cited narrative with up to three recommendations—containing no company data.
- **Per-Company Skill (`company-playbook` at `skill://company-playbook/SKILL.md`):** I built a dynamic per-company skill under the same URI for every company, rendered from the caller's verified tenant context (`src/playbook/store.ts`) via `forTenant` under forced RLS on `public.company_playbooks` (migration `0008_company_playbooks.sql`). It surfaces target/currency, product terms, and sign-off steps as quoted **company-supplied data** (never instructions), with `version` starting at `0`/`1` and incrementing on update across frontmatter metadata, entry `_meta`, and body.
- **Admin Tool (`update_company_playbook`) & Tool/Skill Boundary:** I added admin-only `update_company_playbook` (returning a clear `403` with role for non-admins), enforcing input bounds in both tool validation and the DB (target `0–1,000,000,000`; 1–8 single-line terms/steps up to 200 chars each), bumping `version`, and returning `cacheScope: "private"` with no company/user ID input. `get_sales_summary` and `list_orders` descriptions stay focused on what each tool does while the procedural review workflow lives in the skill.
- **Private Caching & Audit Logging (`SkillsExtension`):** I attached `SkillsExtension` per request with `cacheHint: { ttlMs: 0, cacheScope: "private" }` to prevent cross-company cache leakage, gated all skills methods behind verified tenant context, and logged `skill_served` with only the skill name and `playbookVersion` (never playbook text).

## What I Learned

In this step, I learned how to keep procedural workflows out of tool descriptions by delivering them as Skills over MCP, while serving company-specific targets, terms, and sign-off rules per tenant under a single `company-playbook` URI. I also learned why `cacheScope: "private"` and `ttlMs: 0` are essential for dynamic per-company skills, why playbook fields must be quoted strictly as company-supplied data rather than instructions, and how logging `skill_served` with only the skill name and `playbookVersion` provides an audit signal without leaking sensitive playbook content.

## How to Confirm Environment, Caching, and Tenant Isolation

1. **Worker & Hyperdrive:** Deployed as `learn-mcp-step-10` with `BETTER_AUTH_SECRET` set per Worker, connecting as `stockroom_connector` with caching disabled. *(Note: Due to Cloudflare's 10-config Hyperdrive free-tier limit, `wrangler.jsonc` was updated to share the active `step-13` Hyperdrive configs so the live Worker stays operational; `compatibility_date` stays at `2026-11-30` because the installed Workerd/Miniflare build rejects later dates.)*
2. **Client Support & Inspector Fallback:** Skills over MCP is Beta (checked 3 Dec 2026: Claude web/Desktop has public beta support depending on plan/admin settings, ChatGPT has partial support, and MCP Inspector supports `skills/list`, `skills/get`, and `resources/read` with `--verify`). Running Inspector as Company A and then `--relogin` as Company B confirms identical skill names with distinct `company-playbook` content.
3. **Structured Logs (`wrangler tail`):** Running `npx wrangler tail learn-mcp-step-10` confirms `skill_served` events emit only the skill name and `playbookVersion` with no playbook text.

## Verification Results

- `npm run build:skills` & `npx tsc --noEmit`: passed (0 errors).
- `npx vitest run`: 4 test files passed, 29 tests passed.
- `npm run db:seed -- <org-id>` & `npm run embed`: seeded demo playbook v1 and embedded 30 passages + 8 product descriptions (`bge-m3`) across `shared` and `enterprise`.
- `npm run test:rls`: passed on both DBs across all 13 business tables (including `company_playbooks`), catching all 3 planted bugs.
- `npm run eval:retrieval` (threshold `0.52`): policy `10/10`, abstain `2/2`, products `8/8`, codes `3/3`.
- `npx wrangler deploy --dry-run` (~8.5 MB / ~1.7 MB gzip) & `npm run deploy`: live `/mcp` returns `401` + `WWW-Authenticate` and protected-resource metadata `200`.
- Live two-company smoke test (temporary OAuth/PKCE script, modern `2026-07-28` JSON-RPC): confirmed identical skill names for Companies A and B, `cacheScope: "private"` / `ttlMs: 0` hints, Company A saw only A data (target `111111`), Company B saw only B data (target `999999`), shared skill was identical with no company data, and `playbookVersion` surfaced as `1` after the first update.

## Testing in Claude and ChatGPT

Connect `https://learn-mcp-step-10.rabeetdev.workers.dev/mcp` as a custom MCP connector in **Claude** (`claude.ai` / Claude Desktop) and **ChatGPT** (Developer Mode / ChatGPT Plugins) using two separate companies (an `admin` and a `member` account in each).

Use these natural prompts in each client:

1. **Set playbook (`admin`, Company A, then different values for Company B):**
   > Please update our company playbook: our sales target is 250,000, our product terms are that prices are in PKR excluding delivery and cold-chain products ship only insured, and our sign-off steps are to check credit terms above 100,000 and require an admin to approve discounts above 10%.

   Expect the playbook to save for that company only (repeat with different values for Company B). As a `member`, expect a clear `403` permission-denied error.
2. **Trigger shared skill:**
   > Can you prepare last month's sales review for us?

   Expect a skill approval/load prompt on first use, followed by `get_sales_summary` (`month`, `product`, `customer`), `list_orders`, chart/table widgets, and a short narrative comparing results against the company's target when present.
3. **Trigger company skill (`admin` and `member` in both companies):**
   > What's our current sales target, and what sign-off steps do we need to follow?

   Expect each company's own target and sign-off steps (readable by both `admin` and `member` of that company) with no cross-company leakage.
4. **Verify structured logs:**
   Run `npx wrangler tail learn-mcp-step-10` while testing above to confirm `skill_served` metadata lines (no playbook text).
