**Live MCP URL:** https://learn-mcp-step-08.rabeetdev.workers.dev/mcp

# Step 08: Search by Meaning with pgvector — Notes

## What Was Built

- **pgvector Schema & Forced RLS (0007_pgvector_and_policy_passages.sql): Enabled `vector` on Neon branch `step-08` (`neondb` and `stockroom_enterprise`), added `public.policy_documents` and `public.policy_passages` (`embedding vector(1024)`), added `products.description` and `products.description_embedding vector(1024)`, created HNSW cosine indexes on both vector columns, granted least-privilege access to `stockroom_connector` (with `TRUNCATE` revoked), and enabled `FORCE ROW LEVEL SECURITY` using `current_setting('app.tenant_id', true)`.
- **Embeddings & Retrieval Runtime (`src/retrieval/`):** Added `bge-m3` embedding support (`@cf/baai/bge-m3`, 1,024 dimensions) via the Worker's `AI` binding (`src/retrieval/embeddings.ts`, `src/retrieval/runtime.ts`), with a deterministic CI stand-in when `EMBEDDING_MODE=deterministic`, plus passage splitting, document upsert, cosine search, hybrid SKU/meaning product search, and company fixtures (`src/retrieval/policy.ts`, `src/retrieval/policy-fixtures.ts`).
- **Retrieval & Admin Tools (`src/tools/`):**
  - `search_sales_policy` (read-only): Embeds the question with `bge-m3`, returns up to 3 passages (`documentTitle`, `line`, `content`, `similarity`) for the signed-in company only, or `abstained: true` below threshold `0.52` with `cacheScope: "private"`.
  - `find_products` (read-only): Hybrid search that checks an exact SKU/product code match first (`match: "sku"`), then merges semantic description matches inside the caller's catalog (`cacheScope: "private"`).
  - `add_policy_document` (admin-only, destructive): Splits a policy into one passage per numbered rule, embeds via the `AI` binding, and replaces the document in one transaction; returns a clear 403-style error to non-admins.
- **Seeding & Retrieval Eval (`scripts/`, `evals/retrieval.json`):** Added `npm run embed` (`scripts/embed-policies.ts`) to seed and embed 15 policy passages (3 documents) and 4 cold-chain products per company, plus `npm run eval:retrieval` (`scripts/eval-retrieval.ts`) measuring found-in-top-three ranking independently from abstention.
- **Cross-Tenant & RLS Verification (`tests/tenancy/isolation.test.ts`, `scripts/test-rls-matrix.ts`):** Verified that the same policy question returns `shared` company's 10% rule and `enterprise` company's 5% rule without cross-tenant leakage, product search stays scoped to the caller's Hyperdrive binding, and all 12 tables enforce RLS.

## Retrieval Thresholds, Index Behavior & Cost

1. **Thresholds (`evals/retrieval.json`):** `abstainThreshold` is `0.52` for real `@cf/baai/bge-m3` embeddings (`workers_ai`), while `testAbstainThreshold` is `0.40` for the deterministic CI stand-in. Found-in-top-three ranking is measured separately from abstention so neither a threshold tweak nor a ranking regression can mask the other.
2. **HNSW Index Behavior:** At demo scale (15 passages per company), PostgreSQL typically selects a sequential scan because the per-tenant slice is small. The HNSW indexes (`idx_policy_passages_embedding_hnsw` and product description HNSW index) are in place for growth and can be verified in `EXPLAIN (ANALYZE, BUFFERS)` with `SET LOCAL enable_seqscan = off;`.
3. **Cost Estimate:** Each `vector(1024)` embedding is 4,096 bytes (~5–7 KB/passage with text, row overhead, and HNSW graph links). Workers AI `@cf/baai/bge-m3` is $0.012 per 1M input tokens (1,075 neurons/1M tokens; 10,000 free neurons/day), so embedding 1,000 ~25-token passages costs ~$0.0003.

## Verification Results

- `npm run db:migrate:all`: applied `0007_pgvector_and_policy_passages.sql` (7/7 migrations) on both `neondb` (`shared`) and `stockroom_enterprise` (`enterprise`) on Neon branch `step-08`.
- `npm run embed`: embedded 15 policy passages (3 documents) and 4 product descriptions per company using `@cf/baai/bge-m3` (`workers_ai`, 1,024 dims).
- `npm run eval:retrieval` (`@cf/baai/bge-m3`, `workers_ai`, threshold `0.52`, top 3):
  - `policy found in top three`: `10/10 = 100.0%`
  - `correct abstentions`: `2/2 = 100.0%`
  - `products found by meaning in top three`: `8/8 = 100.0%`
  - `product codes found by word search`: `3/3 = 100.0%`
- `npm run test:rls`: passed across all 12 tables and all 3 planted-bug checks on both `neondb` (`shared`) and `stockroom_enterprise` (`enterprise`).
- Deployed `learn-mcp-step-08` to `https://learn-mcp-step-08.rabeetdev.workers.dev` with Hyperdrive bindings `497b188781b34b8fa911d8346fc188e3` (`HYPERDRIVE`) and `a53dd4c32f0940c39c6f32c8f8d7bf1b` (`HYPERDRIVE_ENTERPRISE`), `AI` binding, and `BETTER_AUTH_SECRET` uploaded.

## Testing in Claude and ChatGPT

Connect `https://learn-mcp-step-08.rabeetdev.workers.dev/mcp` as a custom MCP connector in **Claude** (`claude.ai` / Claude Desktop) and **ChatGPT** (Developer Mode / ChatGPT Plugins) using two separate test accounts — one in the `shared` company and one in the `enterprise` company.

Use these prompts in each client:

1. **Policy search with citation (run in both accounts):**
   > What's the biggest discount I can give a brand-new buyer?
   - Expect a citation (`documentTitle`, `line`, `similarity`): **10%** for the `shared` company and **5%** for the `enterprise` company, with neither mentioning the other's rule.
2. **Off-topic abstention:**
   > Do you repair laptops and phones?
   - Expect `abstained: true`, no passages, and a clear response that company policies do not cover this.
3. **Product search by meaning:**
   > I need something to keep vaccines cold on the way to a clinic.
   - Expect cold-chain products from that company's catalog only.
4. **Hybrid SKU lookup (`shared` company):**
   > Find product SKU COLD-DISP-1.
   - Expect the exact SKU first (`match: "sku"`), followed by any semantic matches.
5. **Admin-only document loading:**
   > (As an `admin`) Call `add_policy_document` with a short numbered policy, then search for it. (As a `member`) Try calling `add_policy_document` and confirm a clear permission-denied error.
