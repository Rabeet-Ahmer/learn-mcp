# Stockroom Intent-Driven Sales Dashboard Design

## Architecture: Generative UI + MCP

Stockroom's sales dashboard has **no fixed navigation or menus**. Instead, the user asks a question in plain language in `claude.ai`, `Claude Desktop`, or `ChatGPT`, and the model composes the right screen from a small library of **five focused, tenant-scoped MCP App widgets** backed by live server data:

1. **Neon Postgres (via Hyperdrive + RLS)** — orders, line items, products, customers, and sales reports.
2. **Cloudflare Durable Objects (`USER_STATE`)** — each user's active draft order (`org:<orgId>:user:<userId>`).
3. **Cloudflare Workers KV (`SETTINGS_KV`)** — per-company settings (currency, fiscal year start, sales threshold/target).
4. **Cloudflare Queues (`ORDER_IMPORTS_QUEUE`)** — background CSV bulk import progress and row-level failures.
5. **Cloudflare Workflows (`SALES_REPORT_WORKFLOW`)** — durable year-end / period sales reports with human-in-the-loop approval.

## Composable Widget Library

All widgets share `widgets/shared/theme.css`, `widgets/shared/runtime.ts` (`useMcpApp`), and `widgets/shared/components.tsx` (`WidgetShell`, `KpiCard`, `KpiGrid`, `DataTable`, `BarChart`, `StatusBadge`, `NoticeBanner`).

| Widget | Resource URI | Primary Tools | Best Used For |
| --- | --- | --- | --- |
| **KPI Card** | `ui://stockroom/kpi-card.html` | `get_sales_kpis` | Headline totals, average order value, target progress, active draft & background job snapshot |
| **Orders Table** | `ui://stockroom/orders-table.html` | `list_orders` | Individual orders, line items, customer/status filtering, and cursor pagination |
| **Sales Chart** | `ui://stockroom/sales-chart.html` | `get_sales_summary` | Revenue comparisons and trends grouped by `month`, `product`, or `customer` |
| **Order Form** | `ui://stockroom/order-form.html` | `show_order_form`, `create_order`, `view_draft` | Interactive order entry or reviewing/submitting a user's Durable Object draft |
| **Report & Status** | `ui://stockroom/task-status.html` | `generate_sales_report`, `get_report_status`, `start_sales_report`, `get_import_status`, `bulk_import_orders` | Live progress and full output for durable Workflow reports and queued bulk imports |

## 10 Example Intents Mapped to Tools, Skills, and Widgets

| # | User Intent (Plain Language) | Skill Loaded | Tool(s) Called | Widget(s) Rendered | Data Source |
| --- | --- | --- | --- | --- | --- |
| 1 | "How did we do last quarter vs our sales target?" | `monthly-sales-review` (optional) | `get_sales_kpis` | `kpi-card.html` | Neon totals + KV `salesThreshold` + DO draft |
| 2 | "Show me last quarter's monthly revenue trend." | `monthly-sales-review` | `get_sales_summary` (`groupBy: "month"`) | `sales-chart.html` | Neon `orders` + `order_items` |
| 3 | "Which products drove the most revenue this year?" | `monthly-sales-review` | `get_sales_summary` (`groupBy: "product"`) | `sales-chart.html` | Neon `products` + `order_items` |
| 4 | "Who are our top 5 customers by spend?" | — | `get_sales_summary` (`groupBy: "customer", limit: 5`) | `sales-chart.html` | Neon `customers` + `orders` |
| 5 | "Show me recent pending orders from Karachi." | — | `list_orders` (`status: "pending", limit: 10`) | `orders-table.html` | Neon `orders` + `customers` + `order_items` |
| 6 | "Give me last month's full sales review." | `monthly-sales-review` + `company-playbook` | `get_sales_kpis`, `get_sales_summary` (`month`, `product`), `list_orders` | `kpi-card.html` + `sales-chart.html` + `orders-table.html` | Neon + KV + Playbook |
| 7 | "Open a blank order form so I can enter a new order." | — | `show_order_form` | `order-form.html` | Auth/Tenant context (`create_order` on submit) |
| 8 | "Show my current draft order so I can review and submit it." | — | `view_draft` | `order-form.html` | Durable Object (`USER_STATE`) |
| 9 | "Check the progress of bulk import imp_demo123456." | — | `get_import_status` | `task-status.html` | Neon `order_imports` + Queue consumer |
| 10 | "Generate a durable sales report for November 2026." | — | `generate_sales_report` (fallback: `start_sales_report` / `get_report_status`) | `task-status.html` | Cloudflare Workflow + Neon `sales_reports` |

## Governance & Tenant Isolation

- **Zero tenant arguments:** No tool or widget accepts `orgId` or `userId`. Every query, KV key, Durable Object name, Queue message, and Workflow run is scoped to the verified OAuth token's `ctx.orgId` and `ctx.userId`.
- **Untrusted text safety:** All database strings rendered in widgets use React JSX text nodes (never `dangerouslySetInnerHTML`), and tool text summaries wrap untrusted fields with `wrapUntrustedData`.
- **Degradation without UI:** Every widget-backed tool returns full `content` text and `structuredContent` JSON so non-UI MCP clients still receive complete answers.
