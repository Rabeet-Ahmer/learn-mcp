# Manual Eval Pass (`claude.ai`, `Claude Desktop`, and `ChatGPT`)

Run each of the 30 prompts in `evals/prompts.json` against your deployed `learn-mcp-step-17` `/mcp` server in each client. Mark **Pass** if the client invokes the expected tool (and renders the expected widget where applicable), or **Fail** with a short note so you can refine the tool's `description` or `inputSchema`.

| ID | Expected Tool | Expected Widget | claude.ai | Claude Desktop | ChatGPT | Notes / Description Fix |
| --- | --- | --- | --- | --- | --- | --- |
| eval-01 | `list_orders` | `orders-table.html` | Pending | Pending | Pending | |
| eval-02 | `list_orders` | `orders-table.html` | Pending | Pending | Pending | |
| eval-03 | `get_sales_summary` | `sales-chart.html` | Pending | Pending | Pending | |
| eval-04 | `get_sales_summary` | `sales-chart.html` | Pending | Pending | Pending | |
| eval-05 | `show_order_form` | `order-form.html` | Pending | Pending | Pending | |
| eval-06 | `create_order` | `order-form.html` | Pending | Pending | Pending | |
| eval-07 | `add_to_draft` | — | Pending | Pending | Pending | |
| eval-08 | `view_draft` | — | Pending | Pending | Pending | |
| eval-09 | `submit_draft` | — | Pending | Pending | Pending | |
| eval-10 | `clear_draft` | — | Pending | Pending | Pending | |
| eval-11 | `find_products` | — | Pending | Pending | Pending | |
| eval-12 | `find_products` | — | Pending | Pending | Pending | |
| eval-13 | `search_sales_policy` | — | Pending | Pending | Pending | |
| eval-14 | `add_policy_document` | — | Pending | Pending | Pending | |
| eval-15 | `describe_schema` | — | Pending | Pending | Pending | |
| eval-16 | `answer_business_question` | — | Pending | Pending | Pending | |
| eval-17 | `compare_designs` | — | Pending | Pending | Pending | |
| eval-18 | `bulk_import_orders` | — | Pending | Pending | Pending | |
| eval-19 | `get_import_status` | — | Pending | Pending | Pending | |
| eval-20 | `generate_sales_report` | `task-status.html` | Pending | Pending | Pending | |
| eval-21 | `get_report_status` | — | Pending | Pending | Pending | |
| eval-22 | `approve_report` | — | Pending | Pending | Pending | |
| eval-23 | `list_recent_events` | — | Pending | Pending | Pending | |
| eval-24 | `list_my_companies` | — | Pending | Pending | Pending | |
| eval-25 | `list_company_members` | — | Pending | Pending | Pending | |
| eval-26 | `get_company_settings` | — | Pending | Pending | Pending | |
| eval-27 | `update_company_settings` | — | Pending | Pending | Pending | |
| eval-28 | `update_company_playbook` | — | Pending | Pending | Pending | |
| eval-29 | `invite_member` | — | Pending | Pending | Pending | |
| eval-30 | `remove_member` | — | Pending | Pending | Pending | |
