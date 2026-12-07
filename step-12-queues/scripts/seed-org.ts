import { Client } from "pg";
import { loadVar, requireVar } from "./env-loader.ts";

const DEMO_ORG_ID = "org_demo_stockroom";

async function seedCompany(targetOrgId: string, useEnterprise: boolean): Promise<void> {
  const databaseUrl = useEnterprise
    ? requireVar(
        "ENTERPRISE_DATABASE_URL",
        "Set ENTERPRISE_DATABASE_URL in .dev.vars or export it in your shell.",
      )
    : requireVar(
        "DATABASE_URL",
        "Set the owner-role Neon connection string in .dev.vars or export DATABASE_URL in your shell.",
      );
  const sharedUrl = loadVar("DATABASE_URL") ?? databaseUrl;

  const client = new Client({ connectionString: databaseUrl });
  const sourceClient = useEnterprise ? new Client({ connectionString: sharedUrl }) : client;
  await client.connect();
  if (useEnterprise) {
    await sourceClient.connect();
  }

  try {
    // Ensure demo source rows exist in the target DB (or read from shared DB when seeding enterprise).
    const catSource = await sourceClient.query<{ category_id: string; name: string }>(
      "SELECT category_id, name FROM public.categories WHERE org_id = $1",
      [DEMO_ORG_ID],
    );
    const prodSource = await sourceClient.query<{
      product_id: string;
      category_id: string;
      sku: string;
      name: string;
      catalog_price: string;
    }>(
      "SELECT product_id, category_id, sku, name, catalog_price::text FROM public.products WHERE org_id = $1",
      [DEMO_ORG_ID],
    );
    const custSource = await sourceClient.query<{
      customer_id: string;
      name: string;
      email: string;
      city: string;
    }>(
      "SELECT customer_id, name, email, city FROM public.customers WHERE org_id = $1",
      [DEMO_ORG_ID],
    );
    const ordSource = await sourceClient.query<{
      order_id: string;
      customer_id: string;
      order_ref: string;
      order_date: string;
      status: string;
    }>(
      "SELECT order_id, customer_id, order_ref, order_date::text, status FROM public.orders WHERE org_id = $1",
      [DEMO_ORG_ID],
    );
    const itemSource = await sourceClient.query<{
      order_id: string;
      line_number: number;
      product_id: string;
      quantity: number;
      unit_price: string;
    }>(
      "SELECT order_id, line_number, product_id, quantity, unit_price::text FROM public.order_items WHERE org_id = $1",
      [DEMO_ORG_ID],
    );

    await client.query("BEGIN");

    for (const c of catSource.rows) {
      await client.query(
        `INSERT INTO public.categories (org_id, category_id, name)
         VALUES ($1, $2, $3)
         ON CONFLICT (org_id, category_id) DO NOTHING`,
        [targetOrgId, c.category_id, c.name],
      );
    }

    for (const p of prodSource.rows) {
      await client.query(
        `INSERT INTO public.products (org_id, product_id, category_id, sku, name, catalog_price)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (org_id, product_id) DO NOTHING`,
        [targetOrgId, p.product_id, p.category_id, p.sku, p.name, p.catalog_price],
      );
    }

    for (const cust of custSource.rows) {
      await client.query(
        `INSERT INTO public.customers (org_id, customer_id, name, email, city)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (org_id, customer_id) DO NOTHING`,
        [targetOrgId, cust.customer_id, cust.name, cust.email, cust.city],
      );
    }

    for (const o of ordSource.rows) {
      await client.query(
        `INSERT INTO public.orders (org_id, order_id, customer_id, order_ref, order_date, status)
         VALUES ($1, $2, $3, $4, $5::date, $6)
         ON CONFLICT (org_id, order_id) DO NOTHING`,
        [targetOrgId, o.order_id, o.customer_id, o.order_ref, o.order_date, o.status],
      );
    }

    for (const item of itemSource.rows) {
      await client.query(
        `INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (org_id, order_id, line_number) DO NOTHING`,
        [targetOrgId, item.order_id, item.line_number, item.product_id, item.quantity, item.unit_price],
      );
    }

    await client.query(
      `INSERT INTO public.company_settings (org_id, currency, fiscal_year_start, sales_threshold, updated_by)
       VALUES ($1, 'PKR', 7, 50000.00, 'seed_script')
       ON CONFLICT (org_id) DO NOTHING`,
      [targetOrgId],
    );

    await client.query(
      `INSERT INTO public.company_playbooks (
         org_id, sales_target, product_terms, sign_off_steps, updated_by
       )
       VALUES (
         $1,
         250000.00,
         ARRAY[
           'Prices are quoted in PKR and exclude delivery unless the quote says otherwise.',
           'Cold-chain products ship only with insured, temperature-controlled delivery.'
         ],
         ARRAY[
           'Check the credit terms before confirming an order above 100,000 PKR.',
           'Ask a company admin to approve discounts above 10 percent.'
         ],
         'seed_script'
       )
       ON CONFLICT (org_id) DO NOTHING`,
      [targetOrgId],
    );

    await client.query("COMMIT");
    console.log(
      `Seeded Stockroom sample sales data into ${useEnterprise ? "enterprise" : "shared"} company "${targetOrgId}".`,
    );
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
    if (useEnterprise) {
      await sourceClient.end();
    }
  }
}

const args = process.argv.slice(2);
const useEnterprise = args.includes("--enterprise");
const targetOrgId = args.find((a) => !a.startsWith("--"))?.trim();

if (!targetOrgId) {
  console.error("Usage: npm run db:seed -- <your-org-id> [--enterprise]");
  process.exit(1);
}

seedCompany(targetOrgId, useEnterprise).catch((error) => {
  console.error("Seed failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
