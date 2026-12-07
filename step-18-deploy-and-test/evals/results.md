# Automated MCP Tool Eval Results

- **Provider:** Cloudflare Workers AI
- **Model:** `@cf/meta/llama-3.3-70b-instruct-fp8-fast`
- **Server:** `https://learn-mcp-step-17.rabeetdev.workers.dev/mcp`
- **Score:** 25/30 (83.3%)

| ID | Role | Expected Tool | Actual Tool | Args Match | Expected Widget | Result | Suggestion |
| --- | --- | --- | --- | --- | --- | --- | --- |
| eval-01 | sales_manager | `list_orders` | `list_orders` | Yes | ui://stockroom/orders-table.html | PASS | OK |
| eval-02 | sales_manager | `list_orders` | `list_orders` | No | ui://stockroom/orders-table.html | FAIL | Actual args: {"status":"pending","limit":"10"}. Tests status and limit argument extraction. |
| eval-03 | sales_manager | `get_sales_summary` | `get_sales_summary` | Yes | ui://stockroom/sales-chart.html | PASS | OK |
| eval-04 | sales_manager | `get_sales_summary` | `answer_business_question` | No | ui://stockroom/sales-chart.html | FAIL | Actual args: {"question":"top_products","limit":"10"}. Tests groupBy=product on SalesChart. |
| eval-05 | sales_staff | `show_order_form` | `show_order_form` | Yes | ui://stockroom/order-form.html | PASS | OK |
| eval-06 | sales_staff | `create_order` | `create_order` | Yes | ui://stockroom/order-form.html | PASS | OK |
| eval-07 | sales_staff | `add_to_draft` | `add_to_draft` | No | — | FAIL | Actual args: {"items":"[{\"sku\": \"COLD-BOX-60\", \"quantity\": 3}]","customerEmail":"orders@karachifoods.pk"}. Multi-turn draft building should use add_to_draft, not create_order. |
| eval-08 | sales_staff | `view_draft` | `view_draft` | Yes | — | PASS | OK |
| eval-09 | sales_staff | `submit_draft` | `submit_draft` | Yes | — | PASS | OK |
| eval-10 | sales_staff | `clear_draft` | `clear_draft` | Yes | — | PASS | OK |
| eval-11 | sales_staff | `find_products` | `find_products` | Yes | — | PASS | OK |
| eval-12 | sales_staff | `find_products` | `find_products` | Yes | — | PASS | OK |
| eval-13 | sales_staff | `search_sales_policy` | `search_sales_policy` | Yes | — | PASS | OK |
| eval-14 | sales_manager | `add_policy_document` | `add_policy_document` | Yes | — | PASS | OK |
| eval-15 | sales_manager | `describe_schema` | `describe_schema` | Yes | — | PASS | OK |
| eval-16 | sales_manager | `answer_business_question` | `answer_business_question` | Yes | — | PASS | OK |
| eval-17 | sales_manager | `compare_designs` | `compare_designs` | Yes | — | PASS | OK |
| eval-18 | sales_manager | `bulk_import_orders` | `bulk_import_orders` | Yes | — | PASS | OK |
| eval-19 | sales_manager | `get_import_status` | `get_import_status` | Yes | — | PASS | OK |
| eval-20 | sales_manager | `generate_sales_report` | `generate_sales_report` | Yes | ui://stockroom/task-status.html | PASS | OK |
| eval-21 | sales_manager | `get_report_status` | `get_report_status` | Yes | — | PASS | OK |
| eval-22 | sales_manager | `approve_report` | `approve_report` | Yes | — | PASS | OK |
| eval-23 | sales_manager | `list_recent_events` | `list_recent_events` | Yes | — | PASS | OK |
| eval-24 | sales_staff | `list_my_companies` | `list_my_companies` | Yes | — | PASS | OK |
| eval-25 | sales_manager | `list_company_members` | `list_company_members` | Yes | — | PASS | OK |
| eval-26 | sales_staff | `get_company_settings` | `get_company_settings` | Yes | — | PASS | OK |
| eval-27 | sales_manager | `update_company_settings` | `update_company_settings` | No | — | FAIL | Actual args: {"salesThreshold":"500000"}. Admin-only company settings update. |
| eval-28 | sales_manager | `update_company_playbook` | `update_company_playbook` | Yes | — | PASS | OK |
| eval-29 | sales_manager | `invite_member` | `invite_member` | Yes | — | PASS | OK |
| eval-30 | sales_manager | `remove_member` | `remove_member` | No | — | FAIL | Actual args: {"memberEmail":"usr_former_staff","requestState":"","confirmationToken":"","memberId":"","confirmationPhrase":"I confirm"}. Destructive admin-only member removal. |
