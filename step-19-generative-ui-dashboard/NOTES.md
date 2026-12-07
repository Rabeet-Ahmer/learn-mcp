**Live `/mcp` URL:** https://learn-mcp-step-19-production.rabeetdev.workers.dev/mcp  
**Staging `/mcp` URL:** https://learn-mcp-step-19-staging.rabeetdev.workers.dev/mcp

# Step 19: Generative UI: An Intent-Driven Sales Dashboard — Notes

## What I Built

- **Dashboard Architecture (`DASHBOARD_DESIGN.md`):** I renamed the Worker to `learn-mcp-step-19` (with `order-imports-step-19` and `events-step-19` queues) and mapped 10 plain-language Stockroom sales intents to skills, tools, widgets, and backends (Neon Postgres, Durable Objects `USER_STATE`, Workers KV `SETTINGS_KV`, Cloudflare Queues, and Cloudflare Workflows).
- **Composable Widget Library (`widgets/shared/`):** I built `theme.css` (light/dark CSS variables mapped to MCP host style variables and `safeAreaInsets`), `runtime.ts` (`useMcpApp` handling `ontoolinput`, `ontoolresult`, `onhostcontextchanged`, `callServerTool`, and `sendMessage`), and `components.tsx` (`WidgetShell`, `KpiCard`, `KpiGrid`, `DataTable`, `BarChart`, `StatusBadge`, `NoticeBanner`).
- **Five Focused MCP App Widgets:**
  1. `ui://stockroom/kpi-card.html` (`get_sales_kpis`): headline revenue, order count, average order value, KV target attainment, and active Durable Object draft summary.
  2. `ui://stockroom/orders-table.html` (`list_orders`): paginated orders table with an inline "Next page" `callServerTool` action.
  3. `ui://stockroom/sales-chart.html` (`get_sales_summary`): grouped revenue bar chart with interactive `By month` / `By product` / `By customer` dimension switching.
  4. `ui://stockroom/order-form.html` (`show_order_form`, `create_order`, `view_draft`): order-entry form that pre-fills from the user's Durable Object draft.
  5. `ui://stockroom/task-status.html` (`generate_sales_report`, `get_report_status`, `get_import_status`): live progress and breakdown tables for Workflow sales reports (with inline admin `Approve & Publish`) and Queue bulk CSV imports.
- **Skill & Eval Updates:** I updated `src/skills/monthly-sales-review/SKILL.md` and `src/server.ts` instructions for intent-to-widget routing, and added a 20-prompt dashboard evaluation suite in `evals/prompts.json`.

## What I Learned

In this step, I learned both where Generative UI shines and where a fixed UI is still better. Generative UI works great for ad-hoc managerial questions ("How did we do last quarter?"), composing across heterogeneous backends (Neon SQL, KV targets, Durable Object drafts, Queue imports, and Workflow reports) without a monolithic frontend router, and natural conversational drill-downs. At the same time, a fixed UI remains better for high-frequency keyboard data entry (20-line orders or bulk spreadsheets), multi-pane operational monitoring, and strict pixel-predictable outputs like formal invoices or financial statements.

## How to Confirm Dashboard Routing, Environments, and Tenant Isolation

1. **Neon Branches (`step-19` & `step-19-staging`):** Both branches were created from `main` in `AI_Worker_Hackathon_2`, inheriting all 11 migrations and `stockroom_connector` (`NOBYPASSRLS`).
2. **Cloudflare Resources:** Provisioned dedicated `SETTINGS_KV` namespaces, `AUTH_DB` D1 databases (all 3 auth migrations applied), Hyperdrive configs (`--caching-disabled=true`), and `order-imports-step-19-*` / `events-step-19-*` queues for `staging` and `production`, with `BETTER_AUTH_SECRET` and `CONFIRMATION_HMAC_SECRET` set per environment.
3. **Intent-to-Widget Routing & Isolation:** Every widget renders strictly from tenant-scoped MCP tools (`forTenant`), and interactive actions (`Next page`, dimension switching, `Approve & Publish`) route back through `callServerTool` under normal auth and tenant checks.

## Verification Results

- Provisioned `step-19` and `step-19-staging` Neon branches, D1 auth migrations (`0001`–`0003`), KV namespaces, Hyperdrive configs, and Queues.
- Deployed `learn-mcp-step-19-staging` (`https://learn-mcp-step-19-staging.rabeetdev.workers.dev/mcp`) and `learn-mcp-step-19-production` (`https://learn-mcp-step-19-production.rabeetdev.workers.dev/mcp`).
- Added the 20-prompt dashboard eval suite in `evals/prompts.json`.

## Testing in Claude and ChatGPT

Connect `https://learn-mcp-step-19-production.rabeetdev.workers.dev/mcp` in **Claude** (`claude.ai` / Claude Desktop) and **ChatGPT** (Developer Mode / ChatGPT Plugins).

Use these natural prompts to verify that different intents render different dashboard widgets:

1. **KPI overview:**
   > How are our sales tracking against target this month, and do I have any open draft order?

   Expect the `KpiCard` widget (`get_sales_kpis`) showing revenue, order count, average order value, KV target attainment, and active draft summary.
2. **Interactive sales breakdown:**
   > Break down our revenue by month, and let me switch between products and customers.

   Expect the `SalesChart` widget (`get_sales_summary`) with interactive `By month` / `By product` / `By customer` toggles.
3. **Paginated orders & follow-up:**
   > Show me our recent orders in a table so I can page through them.

   Expect the `OrdersTable` widget (`list_orders`) with a working inline "Next page" button.
4. **Pre-filled order form:**
   > Pull up my current draft in the order form so I can review and submit it.

   Expect `OrderForm` to pre-fill from the Durable Object draft.
