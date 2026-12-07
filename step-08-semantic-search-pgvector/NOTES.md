**Live MCP URL:** https://learn-mcp-step-08.rabeetdev.workers.dev/mcp

**Project Defence:** [Video Recording](https://drive.google.com/file/d/1o9JOE06OOv17F9hSdZkhDmF_7WAL9q_-/view?usp=sharing)

# Step 08: Search by Meaning with pgvector — Notes

## What I Built

- **pgvector Schema & Forced RLS (`db/migrations/0007_pgvector_and_policy_passages.sql`):** I enabled the `vector` extension on Neon branch `step-08` (created from `step-07`) for both `neondb` (`shared`) and `stockroom_enterprise` (`enterprise`), added `public.policy_documents`, `public.policy_passages` (`embedding vector(1024)`), and `products.description_embedding vector(1024)` with HNSW cosine indexes (`idx_policy_passages_embedding_hnsw` and the product description index), applied least-privilege grants (including revoking `TRUNCATE`), and enforced RLS across all 12 business tables using `current_setting('app.tenant_id', true)`.
- **Retrieval Runtime (`src/retrieval/`):** I implemented `@cf/baai/bge-m3` (1,024-dimension) embeddings via the Workers `AI` binding (with an offline `EMBEDDING_MODE=deterministic` mode for CI/tests), passage splitting, transactional document upserts, cosine similarity search, hybrid SKU/meaning product search, and seeded fixtures.
- **MCP Search & Policy Tools (`src/tools/`):** I added `search_sales_policy` (read-only, `cacheScope: "private"`, returning up to 3 cited passages with `documentTitle`, `line`, `content`, and `similarity`, or `abstained: true` below threshold), `find_products` (read-only, `cacheScope: "private"`, running exact SKU/code matches first with `match: "sku"` before semantic matches), and admin-only `add_policy_document` (splitting numbered rules into passages, embedding via `AI`, and replacing the document in one transaction while returning a clear permission error to non-admins).
- **Seeding, Retrieval Evals & Cross-Tenant Tests (`scripts/`, `evals/`, `tests/`):** I added `npm run embed` (`scripts/embed-policies.ts`) to seed and embed 3 policy docs (15 passages) and 4 cold-chain products per company, `npm run eval:retrieval` (`scripts/eval-retrieval.ts`) against `evals/retrieval.json` (separating top-3 ranking from abstention at `abstainThreshold: 0.52` for `bge-m3` and `testAbstainThreshold: 0.40` for deterministic mode), and updated `tests/tenancy/isolation.test.ts` and `scripts/test-rls-matrix.ts` to cover the 12-table RLS posture.

## What I Learned

In this step, I learned how to build semantic search directly inside Neon with `pgvector` and Cloudflare Workers AI (`@cf/baai/bge-m3`) without introducing a separate vector database, while keeping every passage and product embedding under the same forced row-level security policies as the rest of the business data. I also learned why hybrid search (checking exact SKU/code matches before vector similarity) matters for product catalogs, how calibrating an abstention threshold (`0.52`) prevents returning weak or off-topic matches, and how a retrieval eval suite (`evals/retrieval.json`) lets me measure ranking quality and abstentions objectively instead of guessing.

## How to Confirm Retrieval, Thresholds, and Tenant Isolation

1. **Bindings & Neon Branch:** Both `neondb` (`shared` via `HYPERDRIVE`) and `stockroom_enterprise` (`enterprise` via `HYPERDRIVE_ENTERPRISE`) run with Hyperdrive query caching disabled, `AI` bound for `bge-m3`, and `BETTER_AUTH_SECRET` set on the Worker. *(Note: Due to Cloudflare's 10-config Hyperdrive free-tier limit, `wrangler.jsonc` was updated to share the active `step-13` Hyperdrive configs so the live Worker stays operational.)*
2. **Thresholds, Indexing & Cost:** `evals/retrieval.json` uses `abstainThreshold: 0.52` for real `bge-m3` and `testAbstainThreshold: 0.40` for deterministic CI embeddings, keeping top-3 ranking separate from abstention. At demo scale (~15 passages per company), Postgres often chooses sequential scans per tenant; HNSW indexes are in place for growth and can be verified with `EXPLAIN (ANALYZE, BUFFERS)` using `SET LOCAL enable_seqscan = off`. Storage overhead is roughly 4 KB per 1,024-dim vector (~5–7 KB/passage including text and overhead).
3. **Tenant-Scoped Search:** Every search runs through `forTenant` and the tenant router using the company from the verified token (no tool accepts `org_id`), so the same question returns each company's own rule (e.g. `10%` for `shared` vs. `5%` for `enterprise`) and only its own catalog.

## Verification Results

- `npm run db:migrate:all`: applied `0007_pgvector_and_policy_passages.sql` on both `shared` and `enterprise` databases (Neon branch `step-08`).
- `npm run embed`: embedded 15 passages + 4 product descriptions per company using `bge-m3`.
- `npm run eval:retrieval` (`bge-m3`, threshold `0.52`, top 3):
  - Policy found in top three: 10/10 (100%)
  - Correct abstentions: 2/2 (100%)
  - Products found by meaning: 8/8 (100%)
  - Product codes by word search: 3/3 (100%)
- `npm run test:rls`: passed on both databases, including all 3 planted-bug checks across the 12-table RLS matrix.
- Live deploy (`learn-mcp-step-08` at `https://learn-mcp-step-08.rabeetdev.workers.dev`): deployed with Hyperdrive IDs, `AI`, and `BETTER_AUTH_SECRET` configured; `/mcp` responds with OAuth `401` as expected before authentication.

## Testing in Claude and ChatGPT

Connect `https://learn-mcp-step-08.rabeetdev.workers.dev/mcp` as a custom MCP connector in **Claude** (`claude.ai` / Claude Desktop) and **ChatGPT** (Developer Mode / ChatGPT Plugins) using two separate test accounts — one in the `shared` company and one in the `enterprise` company.

Use these natural prompts in each client:

1. **Cited policy answer (run in both accounts):**
   > A brand-new customer is asking for a discount. What's the maximum I'm allowed to offer them?

   Expect a cited answer (`documentTitle`, `line`, `similarity`): **10%** for `shared`, **5%** for `enterprise`, with no cross-company text.
2. **Abstain on off-topic:**
   > A customer asked if we repair laptops and phones—do we have a policy or service for that?

   Expect a clear "not covered by company policies" response with no fabricated citations.
3. **Product search by meaning:**
   > A clinic needs something to keep vaccines cold during delivery. What do we carry that fits?

   Expect cold-chain products from that company's catalog only.
4. **Hybrid SKU lookup (`shared`):**
   > Can you check what product COLD-DISP-1 is and if we have anything similar?

   Expect the exact SKU match first (`match: "sku"`), followed by any related semantic matches.
5. **Admin-only document load:**
   > Please save this as our new shipping policy:
   > 1. Orders over $500 qualify for free standard shipping.
   > 2. Cold-chain items ship overnight only.
   > Once it's saved, tell me when free shipping applies.

   As **admin**, expect the policy to be saved and searchable right away. As **member**, expect a clear permission-denied error.
