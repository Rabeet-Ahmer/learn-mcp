**Live MCP URL:** https://learn-mcp-step-12.rabeetdev.workers.dev/mcp

# Step 12: Background Work with Queues — Notes

## What I Built

- **Cloudflare Queues Setup (`wrangler.jsonc` & `src/index.ts`):** I renamed the Worker to `learn-mcp-step-12`, created `order-imports` and `order-imports-dlq`, bound the producer as `ORDER_IMPORTS_QUEUE`, configured the consumer (`max_batch_size=10`, `max_batch_timeout=5`, `max_retries=3`, `dead_letter_queue="order-imports-dlq"`, `retry_delay=30`), and exported `queue()` from `src/index.ts`.
- **Import Tracking & Idempotency Schema (`db/migrations/0009_order_imports.sql`):** I added `order_imports`, `order_import_processed`, and `order_import_failures` tables on Neon branch `step-12` (created from `step-11`), each with `org_id`, forced RLS, `tenant_isolation` policies, and least-privilege connector grants/revokes.
- **`bulk_import_orders` & `get_import_status` Tools:** I added `bulk_import_orders` to validate CSV headers (`customer_email,sku,quantity,order_date,status,order_ref`) and size limits (`MAX_CSV_BYTES`, `MAX_IMPORT_ROWS`), create the import record in Neon, split valid rows into batches of 50, enqueue messages carrying the tenant envelope (`orgId`, `userId`, `requestId`), and return an import ID immediately. I also added read-only `get_import_status` (scoped to the signed-in user's imports) returning processed/succeeded/failed counts, completion state, refusal reason, and truncated failure details.
- **Idempotent Queue Consumer (`src/queues/imports.ts`):** I implemented the consumer to validate each message envelope, verify the import belongs to the company, re-check D1 membership/role before each consequential row write, refuse remaining batches if the user was removed or demoted, insert valid orders through `createOrderForTenant` (under RLS), record row-level validation failures, and enforce idempotency via `order_import_processed` `(org_id, import_id, row_number)`.

## What I Learned

In this step, I learned how to offload large batch imports to Cloudflare Queues so MCP tool calls return immediately while rows are processed asynchronously. Because queue delivery is at-least-once, I learned why every row write must be idempotent (`order_import_processed`), why transient infrastructure errors should retry (`delaySeconds: 30`) while bad data (unknown customer/SKU or invalid quantity) should be recorded and acknowledged without retrying, and why re-checking D1 membership and role right before each write prevents a removed or demoted user's queued work from continuing.

## How to Confirm Queues, Idempotency, and Tenant Isolation

1. **Neon Branch (`step-12`) & Hyperdrive:** Both `shared` (`neondb`) and `enterprise` (`stockroom_enterprise`) databases run on Neon branch `step-12` with dedicated Hyperdrive configs (`caching-disabled`, connecting as `stockroom_connector`).
2. **Error Handling & Authority Checks:**
   - **Transient DB/network errors:** Retried with `message.retry({ delaySeconds: 30 })`, with `order_import_processed` preventing duplicate inserts on replay.
   - **Validation failures:** Recorded in `order_import_failures` and acked so bad rows don't loop or hit the DLQ.
   - **Authority loss mid-import:** D1 membership/role is re-checked before each row write; if revoked, the import is marked `refused` with a clear reason and remaining batches are acked without writing.
   - **Poison messages:** Missing envelopes or import IDs are logged and acked to avoid infinite retries.
3. **Inspecting Queues:** Check **Workers & Pages -> Queues** (`order-imports` and `order-imports-dlq`) in the Cloudflare dashboard for message rates, backlog, retries, and DLQ depth, or run `npx wrangler queues list` and `npx wrangler queues info order-imports`.

## Verification Results

- Applied `db/migrations/0009_order_imports.sql` on Neon branch `step-12`: 1 migration applied, 9 total recorded in `public.schema_migrations`.
- Created Cloudflare queues `order-imports` and `order-imports-dlq` and bound both Step 12 Hyperdrive configs in `wrangler.jsonc` (removing the unused Step 06 Hyperdrive config with explicit confirmation to free a slot).
- Configured `step-12-queues/.dev.vars` pointing at the `step-12` Neon branch (never committed).

## Testing in Claude and ChatGPT

Connect `https://learn-mcp-step-12.rabeetdev.workers.dev/mcp` as a custom MCP connector in **Claude** (`claude.ai` / Claude Desktop) and **ChatGPT** (Developer Mode / ChatGPT Plugins).

Sample CSV for testing:

```csv
customer_email,sku,quantity,order_date,status,order_ref
orders@karachifoods.pk,GRN-001,2,2026-12-01,pending,
orders@karachifoods.pk,GRN-001,1,2026-12-02,confirmed,IMP-TEST-OK1
missing-customer@example.test,GRN-001,1,2026-12-03,pending,BAD-CUST
orders@karachifoods.pk,NOT-A-SKU,1,2026-12-04,pending,BAD-SKU
orders@karachifoods.pk,GRN-001,0,2026-12-05,pending,BAD-QTY
```

Use these natural prompts in each client:

1. **Start a bulk import:**
   > Please bulk-import these orders for us and give me the import ID to track:
   > `<paste CSV>`

   Expect an immediate response with an import ID while the rows process in the background.
2. **Check import progress and failures:**
   > How is that order import going? Keep checking until it finishes and show me any rows that failed.

   Expect processed, succeeded, and failed counts (2 succeeded, 3 failed with clear reasons for `BAD-CUST`, `BAD-SKU`, and `BAD-QTY`).
3. **Authority loss mid-import:**
   > Start another bulk import, and then remove my account from the company before it finishes.

   Expect the consumer to mark the import `refused` on its next membership check and stop writing remaining batches.
4. **Future MCP File Uploads note:**
   Once MCP File Uploads are supported by clients, `bulk_import_orders` should accept an upload target (e.g., a pre-signed R2 URL under `org:<orgId>:...`) so CSV bytes stay out of model context.
