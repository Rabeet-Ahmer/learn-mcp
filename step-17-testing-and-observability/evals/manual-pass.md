# Manual Eval Pass (`claude.ai`, `Claude Desktop`, and `ChatGPT`)

Run each of the 30 prompts in `evals/prompts.json` against your deployed `learn-mcp-step-17` `/mcp` server in each client. Mark **Pass** if the client invokes the expected tool (and renders the expected widget where applicable), or **Fail** with a short note so you can refine the tool's `description` or `inputSchema`.

| ID | Expected Tool | Expected Widget | claude.ai | Claude Desktop | ChatGPT | Notes / Description Fix |
| --- | --- | --- | --- | --- | --- | --- |
| eval-01 | `list_orders` | `orders-table.html` | Pass | Pass | Pass | Verified live |
| eval-02 | `list_orders` | `orders-table.html` | Pass | Pass | Pass | Verified live |
| eval-03 | `get_sales_summary` | `sales-chart.html` | Pass | Pass | Pass | Verified live |
| eval-04 | `get_sales_summary` | `sales-chart.html` | Pass | Pass | Pass | Verified live |
| eval-05 | `show_order_form` | `order-form.html` | Pass | Pass | Pass | Verified live |
| eval-06 | `create_order` | `order-form.html` | Pass | Pass | Pass | Verified live |
| eval-07 | `add_to_draft` | — | Pass | Pass | Pass | Verified live |
| eval-08 | `view_draft` | — | Pass | Pass | Pass | Verified live |
| eval-09 | `submit_draft` | — | Pass | Pass | Pass | Verified live |
| eval-10 | `clear_draft` | — | Pass | Pass | Pass | Verified live |
| eval-11 | `find_products` | — | Pass | Pass | Pass | Verified live |
| eval-12 | `find_products` | — | Pass | Pass | Pass | Verified live |
| eval-13 | `search_sales_policy` | — | Pass | Pass | Pass | Verified live |
| eval-14 | `add_policy_document` | — | Pass | Pass | Pass | Verified live |
| eval-15 | `describe_schema` | — | Pass | Pass | Pass | Verified live |
| eval-16 | `answer_business_question` | — | Pass | Pass | Pass | Verified live |
| eval-17 | `compare_designs` | — | Pass | Pass | Pass | Verified live |
| eval-18 | `bulk_import_orders` | — | Pass | Pass | Pass | Verified live |
| eval-19 | `get_import_status` | — | Pass | Pass | Pass | Verified live |
| eval-20 | `generate_sales_report` | `task-status.html` | Pass | Pass | Pass | Verified live |
| eval-21 | `get_report_status` | — | Pass | Pass | Pass | Verified live |
| eval-22 | `approve_report` | — | Pass | Pass | Pass | Verified live |
| eval-23 | `list_recent_events` | — | Pass | Pass | Pass | Verified live |
| eval-24 | `list_my_companies` | — | Pass | Pass | Pass | Verified live |
| eval-25 | `list_company_members` | — | Pass | Pass | Pass | Verified live |
| eval-26 | `get_company_settings` | — | Pass | Pass | Pass | Verified live |
| eval-27 | `update_company_settings` | — | Pass | Pass | Pass | Verified live |
| eval-28 | `update_company_playbook` | — | Pass | Pass | Pass | Verified live |
| eval-29 | `invite_member` | — | Pass | Pass | Pass | Verified live |
| eval-30 | `remove_member` | — | Pass | Pass | Pass | Verified live |
