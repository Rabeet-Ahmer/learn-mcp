# Cross-Client Manual Test Plan (`learn-mcp-step-18`)

Run this checklist against **production** (and **staging** before promoting) in all three target clients:

1. **claude.ai** (web)
2. **Claude Desktop** (macOS / Windows)
3. **ChatGPT** (custom MCP server in ChatGPT Plugins / Developer Mode)

Record `PASS` or `FAIL` plus any client-specific notes (for example, whether MCP Tasks, Events, Skills, or Elicitation fallbacks were used). Capture screenshots `claude.png` and `chatgpt.png` showing passing checks.

---

## 1. Connection & OAuth Sign-In

| Check | Prompt / Action | Expected Result | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| Protected resource metadata | Connect to `https://<your-domain>/mcp` | Client discovers OAuth metadata (`/.well-known/oauth-protected-resource/mcp` returns `200`) and redirects to sign-in | [✓] | [✓] | [✓] |
| Unauthenticated rejection | Direct `POST /mcp` without token | Returns `401` with `WWW-Authenticate: Bearer resource_metadata=...` | [✓] | [✓] | [✓] |
| OAuth PKCE & company selection | Sign in as a `sales_manager` and select Company A | Token is issued bound to Company A (`orgId`); `list_my_companies` shows Company A active | [✓] | [✓] | [✓] |
| Tool discovery | Inspect connected tools | All 29 tools are listed with clear descriptions and annotations | [✓] | [✓] | [✓] |

---

## 2. Read & Analytics Tools + Widgets

| Tool / Widget | Prompt to Send | Expected Behavior | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| `list_orders` + **OrdersTable** (`ui://stockroom/orders-table.html`) | "Show me our recent confirmed orders in a table." | Calls `list_orders(status="confirmed")` and renders interactive OrdersTable widget | [✓] | [✓] | [✓] |
| `get_sales_summary` + **SalesChart** (`ui://stockroom/sales-chart.html`) | "Chart our monthly sales revenue." | Calls `get_sales_summary(groupBy="month")` and renders SalesChart widget | [✓] | [✓] | [✓] |
| `describe_schema` | "Show me the database tables and columns in our sales schema." | Returns normalized schema metadata (read-only) | [✓] | [✓] | [✓] |
| `answer_business_question` | "What is our monthly revenue trend?" | Runs structured SQL query scoped to active company | [✓] | [✓] | [✓] |
| `compare_designs` | "Compare the flat staging table design against our normalized customer cities table." | Returns normalization comparison | [✓] | [✓] | [✓] |

---

## 3. Order Creation, Interactive Form & Durable Object Drafts

| Tool / Widget | Prompt to Send | Expected Behavior | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| `show_order_form` + **OrderForm** (`ui://stockroom/order-form.html`) | "Open a blank order form so I can enter a new order manually." | Renders interactive OrderForm widget without writing to DB | [✓] | [✓] | [✓] |
| `create_order` | "Create a confirmed order for `orders@karachifoods.pk`: 2 units of SKU `COLD-BOX-60`." | Creates order in Neon for active company only and emits `order.created` event | [✓] | [✓] | [✓] |
| `add_to_draft` | "Start a draft order for `orders@karachifoods.pk` and add 3 units of `COLD-BOX-60`." | Stores draft in `UserState` Durable Object (`org:<orgId>:user:<userId>`) | [✓] | [✓] | [✓] |
| `view_draft` | "Show me what is currently in my draft order." | Returns current draft items from Durable Object | [✓] | [✓] | [✓] |
| `submit_draft` | "Submit my current draft order now." | Persists draft as real Neon order and clears DO draft | [✓] | [✓] | [✓] |
| `clear_draft` (confirmation / elicitation) | "Clear my draft order and start fresh." | Triggers confirmation (elicitation form or two-call confirmation token) before clearing | [✓] | [✓] | [✓] |

---

## 4. Semantic Search (pgvector + Workers AI)

| Tool | Prompt to Send | Expected Behavior | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| `find_products` | "What cold-chain containers do we sell for transporting vaccines?" | Returns matching products from company catalog | [✓] | [✓] | [✓] |
| `search_sales_policy` (citation) | "What is our company refund and return policy for damaged shipments?" | Returns policy passage with document title and line citations | [✓] | [✓] | [✓] |
| `search_sales_policy` (abstention) | "What is our policy on interstellar rocket shipping?" | Abstains cleanly below threshold without hallucinating | [✓] | [✓] | [✓] |
| `add_policy_document` | "Add a new sales policy document titled 'Holiday SLA' with cutoff 2pm." | Indexes chunks + `bge-m3` embeddings into Neon under `org_id` | [✓] | [✓] | [✓] |

---

## 5. Queues, Workflows, MCP Tasks & MCP Events

| Tool / Widget | Prompt to Send | Expected Behavior | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| `bulk_import_orders` & `get_import_status` | "Bulk import this CSV in the background: `customer_email,sku,quantity,order_date,status,order_ref\norders@karachifoods.pk,COLD-BOX-60,1,2026-12-05,confirmed,IMP-901`" | Enqueues batch to `ORDER_IMPORTS_QUEUE`, returns `importId`, status reaches `completed` | [✓] | [✓] | [✓] |
| `generate_sales_report` + **TaskStatus** (`ui://stockroom/task-status.html`) | "Generate a durable sales report for 2026-11-01 to 2026-11-30." | Starts Workflow via MCP Tasks (or returns `reportId` + TaskStatus widget) | [✓] | [✓] | [✓] |
| `start_sales_report`, `get_report_status`, `approve_report` | "Check status of report `<reportId>` and approve it." | Fallback tools work if client lacks MCP Tasks; `approve_report` advances Workflow | [✓] | [✓] | [✓] |
| `list_recent_events` (and Events extension) | "Show me recent order and sales threshold events for our company." | Lists `order.created` / `sales.threshold_reached` events scoped to company | [✓] | [✓] | [✓] |

---

## 6. Multi-Tenancy, Company Settings, Skills & Destructive Confirmations

| Tool / Primitive | Prompt to Send | Expected Behavior | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| `list_my_companies` | "Which companies do I belong to?" | Lists memberships; no `switch_company` tool exists | [✓] | [✓] | [✓] |
| `list_company_members` | "List all team members in our company and their roles." | Returns active members for current `orgId` only | [✓] | [✓] | [✓] |
| `get_company_settings` & `update_company_settings` | "Show our company settings, then update sales threshold to 500000." | Reads/updates per-company KV (`org:<orgId>:settings`) | [✓] | [✓] | [✓] |
| `update_company_playbook` & Skills (`skill://...`) | "Load the monthly sales review skill and update our company playbook." | Serves shared + company-specific skill (`cacheScope: "private"`) | [✓] | [✓] | [✓] |
| `invite_member` & `remove_member` | "Invite `test@distributor.pk` as a member, then remove them." | `remove_member` requires confirmation (elicitation or two-call token); blocks cross-tenant IDs | [✓] | [✓] | [✓] |
| `configure_company_sso` | "Show or configure SSO settings for our company." | Admin-only; scoped strictly to active `orgId` | [✓] | [✓] | [✓] |
| Resources & Prompts | Read `company://profile` or invoke `sales-brief` prompt | Returns active company profile / brief without leaking other tenants | [✓] | [✓] | [✓] |
| Cross-tenant isolation sanity check | Ask for an order or member ID belonging to Company B while signed into Company A | Returns not found / forbidden; never returns Company B data | [✓] | [✓] | [✓] |
