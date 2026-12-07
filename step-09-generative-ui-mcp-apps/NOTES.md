**Live MCP URL:** https://learn-mcp-step-09.rabeetdev.workers.dev/mcp

# Step 09: Generative UI with MCP Apps — Notes

## What I Built

- **MCP Apps UI Resources & Tool Linkage (`@modelcontextprotocol/ext-apps`):** I built three React widgets (`OrdersTable`, `SalesChart`, `OrderForm`) using standard MCP Apps APIs only and linked them to tenant-scoped tools via `_meta.ui.resourceUri`: `list_orders` → `ui://stockroom/orders-table.html`, `get_sales_summary` → `ui://stockroom/sales-chart.html`, and `create_order` → `ui://stockroom/order-form.html`. Tool descriptions steer the model between table/browsing (`list_orders`), charts/trends (`get_sales_summary`), direct order creation (`create_order`), and opening a blank form (`show_order_form`).
- **Widget Build Pipeline (`scripts/build-widgets.mjs`):** I configured esbuild to bundle each React widget and inline `@modelcontextprotocol/ext-apps/app-with-deps`, writing self-contained HTML strings to `src/widgets/generated.ts` (gitignored). `npm run build:widgets` runs automatically before `dev`, `deploy`, `typecheck`, and tests.
- **Blank Order Form & Host Callback (`show_order_form` & `OrderForm`):** I added a read-only, no-argument `show_order_form` tool (`readOnlyHint: true`) linked to `ui://stockroom/order-form.html` so users can open a blank form without failing `create_order` input validation, while keeping `create_order` as the write tool that owns resource registration. `OrderForm` submits via `app.callServerTool({ name: "create_order", arguments })` through the MCP host so normal auth and tenant checks run again on submit.
- **Key Fixes & Regression Guards (`test/widgets.test.ts`):** I fixed blank widget bundles caused by esbuild `write: false` `<stdout>` output selection and deferred script ordering by selecting output by loader with `<stdout>` fallback, throwing on empty JS, and emitting the bridge and app as ordered `<script type="module">` tags (guarded by `test/widgets.test.ts`). I also updated `get_sales_summary` to emit normalized `label` and `revenuePkr` fields alongside raw SQL columns so `SalesChart` renders clean labels instead of `Unknown`.

## What I Learned

In this step, I learned how to build portable Generative UI widgets using standard `@modelcontextprotocol/ext-apps` `ui://` resources so the same React components render in both Claude and ChatGPT without client-specific APIs. I also learned why a read-only launcher tool (`show_order_form`) is needed to open a blank form without triggering write-tool validation, how `app.callServerTool` routes widget submissions back through the server's auth and tenant checks, and how critical build-pipeline details—like ordered module scripts and normalized output fields—are for reliable widget rendering.

## How to Confirm Widgets, Build Pipeline, and Tenant Isolation

1. **Worker & Neon Branch:** Deployed as `learn-mcp-step-09` with `BETTER_AUTH_SECRET` set per Worker. *(Note: Due to Cloudflare's 10-config Hyperdrive free-tier limit, `wrangler.jsonc` was updated to share the active `step-13` Hyperdrive configs with caching disabled so the live Worker stays operational.)*
2. **Widget Bundle Structure:** `npm run build:widgets` produces self-contained HTML strings (`ordersTable` 725 KB, `salesChart` 726 KB, `orderForm` 727 KB). Reading `resources/read` confirms each widget contains 2 `<script type="module">` tags (bridge first, app second), `ExtApps`, `createRoot`, and `#root`, served with `mimeType: "text/html;profile=mcp-app"`.
3. **Tenant-Scoped Rendering & Submissions:** Widgets render only data returned by tenant-scoped MCP tools (`forTenant`), and every tool—including `show_order_form` and widget-initiated `create_order` calls through the MCP host—re-checks verified tenant context on every call.

## Verification Results

- `npm run build:widgets`: built `ordersTable` (725 KB), `salesChart` (726 KB), and `orderForm` (727 KB).
- `npm run typecheck` (`wrangler types && tsc --noEmit`): passed (exit 0).
- `npm run test:unit`: 4 test files passed, 27 tests passed.
- `npm run deploy`: uploaded `learn-mcp-step-09` to `https://learn-mcp-step-09.rabeetdev.workers.dev`.
- Live MCP smoke checks (temporary `@modelcontextprotocol/client` scripts, not committed) against deployed `/mcp`:
  - Completed OAuth/DCR/PKCE flow; `tools/list` showed `_meta.ui.resourceUri` on UI tools and `resources/list` returned 3 widgets with `mimeType: "text/html;profile=mcp-app"`.
  - `resources/read` confirmed 2 module scripts (bridge before app), `ExtApps`, `createRoot`, and `#root` in each widget, plus `createOrder` in the order-form resource.
  - `show_order_form` returned caller `orgId` as read-only; a fresh company received empty tenant-scoped results; `create_order` returned a recoverable `Customer not found for this company.` error on invalid input.

## Testing in Claude and ChatGPT

Connect `https://learn-mcp-step-09.rabeetdev.workers.dev/mcp` as a custom MCP connector in **Claude** (`claude.ai` / Claude Desktop) and **ChatGPT** (Developer Mode / ChatGPT Plugins) after pointing the step at a seeded Neon `step-09` branch.

Use these natural prompts in each client:

1. **Orders table:**
   > Can you show me our latest 10 pending orders in a table?

   Expect the `OrdersTable` widget to render with only the signed-in company's pending orders.
2. **Sales chart:**
   > How have our sales been trending? Show me a monthly breakdown for the last quarter.

   Expect the `SalesChart` widget to render with proper period labels and revenue figures (no `Unknown` labels).
3. **Open blank order form:**
   > I want to place a new confirmed order—can you pull up a blank order form for me?

   Expect the blank `OrderForm` widget to open and submit back to the server when filled out.
4. **Form validation:**
   > (In the open order form) Submit an order with a missing customer or an invalid SKU.

   Expect a clear, recoverable validation error without crashing the widget.
5. **Tenant isolation:**
   > (Compare across two separate company accounts) Show me our recent orders and a monthly sales chart.

   Expect each company to see only its own data.

