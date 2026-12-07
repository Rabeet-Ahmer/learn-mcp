import { Client } from "pg";
import { buildSalesSummaryQuery } from "../src/db/sales-queries.ts";
import { loadVar, maskConnectionString, requireVar } from "./env-loader.ts";

const CONNECTOR_ROLE = "stockroom_connector";
const ORG_ALPHA = "org_matrix_alpha";
const ORG_BETA = "org_matrix_beta";

const BUSINESS_TABLES = [
  "public.customers",
  "public.categories",
  "public.products",
  "public.orders",
  "public.order_items",
  "public.company_settings",
  "public.company_playbooks",
  "public.policy_documents",
  "public.policy_passages",
  "public.sales_reports",
  "public.sales_report_events",
  "staging.flat_sales",
  "staging.sales_1nf",
  "staging.orders_2nf",
  "staging.order_lines_2nf",
] as const;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`ASSERTION FAILED: ${message}`);
  }
}

async function seedMatrixTenants(owner: Client): Promise<void> {
  await owner.query("BEGIN");
  try {
    for (const [orgId, suffix, city] of [
      [ORG_ALPHA, "alpha", "Lahore"],
      [ORG_BETA, "beta", "Karachi"],
    ] as const) {
      await owner.query(
        `INSERT INTO public.categories (org_id, category_id, name)
         VALUES ($1, $2, $3)
         ON CONFLICT (org_id, category_id) DO NOTHING`,
        [orgId, `cat_${suffix}`, `Category ${suffix}`],
      );
      await owner.query(
        `INSERT INTO public.products (org_id, product_id, category_id, sku, name, catalog_price)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (org_id, product_id) DO NOTHING`,
        [orgId, `prod_${suffix}`, `cat_${suffix}`, `SKU-${suffix.toUpperCase()}`, `Product ${suffix}`, 1500.0],
      );
      await owner.query(
        `INSERT INTO public.customers (org_id, customer_id, name, email, city)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (org_id, customer_id) DO NOTHING`,
        [orgId, `cust_${suffix}`, `Customer ${suffix}`, `${suffix}@matrix.test`, city],
      );
      await owner.query(
        `INSERT INTO public.orders (org_id, order_id, customer_id, order_ref, order_date, status)
         VALUES ($1, $2, $3, $4, '2026-11-15', 'confirmed')
         ON CONFLICT (org_id, order_id) DO NOTHING`,
        [orgId, `ord_${suffix}`, `cust_${suffix}`, `ORD-MTX-${suffix.toUpperCase()}`],
      );
      await owner.query(
        `INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price)
         VALUES ($1, $2, 1, $3, 2, 1500.00)
         ON CONFLICT (org_id, order_id, line_number) DO NOTHING`,
        [orgId, `ord_${suffix}`, `prod_${suffix}`],
      );
      await owner.query(
        `INSERT INTO public.company_settings (org_id, currency, fiscal_year_start, sales_threshold, updated_by)
         VALUES ($1, 'PKR', 7, 50000.00, 'matrix_seed')
         ON CONFLICT (org_id) DO NOTHING`,
        [orgId],
      );
      await owner.query(
        `INSERT INTO public.company_playbooks (
           org_id, sales_target, product_terms, sign_off_steps, updated_by
         )
         VALUES ($1, 100000.00, ARRAY[$2], ARRAY[$3], 'matrix_seed')
         ON CONFLICT (org_id) DO NOTHING`,
        [
          orgId,
          `Term for ${suffix} company.`,
          `Sign-off step for ${suffix} company.`,
        ],
      );
      const documentId = `pol_matrix_${suffix}`;
      await owner.query(
        `INSERT INTO public.policy_documents (org_id, document_id, title, source)
         VALUES ($1, $2, $3, 'matrix_seed')
         ON CONFLICT (org_id, document_id) DO NOTHING`,
        [orgId, documentId, `Matrix Policy ${suffix}`],
      );
      // 1,024 zero-valued dimensions are enough to verify RLS on vector columns.
      await owner.query(
        `INSERT INTO public.policy_passages (org_id, passage_id, document_id, line, content, embedding)
         VALUES ($1, $2, $3, 1, $4, $5::vector)
         ON CONFLICT (org_id, passage_id) DO NOTHING`,
        [
          orgId,
          `${documentId}:line:1`,
          documentId,
          `Rule 1 for ${suffix} company.`,
          `[${new Array(1024).fill(0).join(",")}]`,
        ],
      );
      await owner.query(
        `INSERT INTO public.sales_reports (org_id, report_id, created_by_user_id, year, status, current_step, summary)
         VALUES ($1, $2, 'matrix_seed', 2026, 'completed', 'published', 'matrix report')
         ON CONFLICT (org_id, report_id) DO NOTHING`,
        [orgId, `rpt_matrix_${suffix}`],
      );
      await owner.query(
        `INSERT INTO public.sales_report_events (org_id, report_id, event_id, event_type, actor_user_id, detail)
         VALUES ($1, $2, 'evt_matrix_seed', 'completed', 'matrix_seed', 'matrix seed event')
         ON CONFLICT (org_id, report_id, event_id) DO NOTHING`,
        [orgId, `rpt_matrix_${suffix}`],
      );
      await owner.query(
        `INSERT INTO staging.flat_sales (
           org_id, order_ref, order_date, order_status,
           customer_name, customer_email, customer_city,
           product_sku, product_name, category_name,
           quantity, unit_price, line_total
         )
         SELECT $1, $2, '2026-11-15', 'confirmed', $3, $4, $5, $6, $7, $8, '2', '1500.00', 3000.00
         WHERE NOT EXISTS (
           SELECT 1 FROM staging.flat_sales WHERE org_id = $1 AND order_ref = $2
         )`,
        [
          orgId,
          `ORD-MTX-${suffix.toUpperCase()}`,
          `Customer ${suffix}`,
          `${suffix}@matrix.test`,
          city,
          `SKU-${suffix.toUpperCase()}`,
          `Product ${suffix}`,
          `Category ${suffix}`,
        ],
      );
      await owner.query(
        `INSERT INTO staging.sales_1nf (
           org_id, order_ref, line_number, order_date, order_status,
           customer_name, customer_email, customer_city,
           product_sku, product_name, category_name,
           quantity, unit_price, line_total
         )
         VALUES ($1, $2, 1, '2026-11-15', 'confirmed', $3, $4, $5, $6, $7, $8, 2, 1500.00, 3000.00)
         ON CONFLICT (org_id, order_ref, line_number) DO NOTHING`,
        [
          orgId,
          `ORD-MTX-${suffix.toUpperCase()}`,
          `Customer ${suffix}`,
          `${suffix}@matrix.test`,
          city,
          `SKU-${suffix.toUpperCase()}`,
          `Product ${suffix}`,
          `Category ${suffix}`,
        ],
      );
      await owner.query(
        `INSERT INTO staging.orders_2nf (
           org_id, order_ref, order_date, order_status,
           customer_name, customer_email, customer_city
         )
         VALUES ($1, $2, '2026-11-15', 'confirmed', $3, $4, $5)
         ON CONFLICT (org_id, order_ref) DO NOTHING`,
        [orgId, `ORD-MTX-${suffix.toUpperCase()}`, `Customer ${suffix}`, `${suffix}@matrix.test`, city],
      );
      await owner.query(
        `INSERT INTO staging.order_lines_2nf (
           org_id, order_ref, line_number, product_sku, product_name, category_name,
           quantity, unit_price, line_total
         )
         VALUES ($1, $2, 1, $3, $4, $5, 2, 1500.00, 3000.00)
         ON CONFLICT (org_id, order_ref, line_number) DO NOTHING`,
        [
          orgId,
          `ORD-MTX-${suffix.toUpperCase()}`,
          `SKU-${suffix.toUpperCase()}`,
          `Product ${suffix}`,
          `Category ${suffix}`,
        ],
      );
    }
    await owner.query("COMMIT");
  } catch (error) {
    await owner.query("ROLLBACK");
    throw error;
  }
}

async function cleanupMatrixTenants(owner: Client): Promise<void> {
  const orgs = [ORG_ALPHA, ORG_BETA];
  await owner.query("BEGIN");
  try {
    await owner.query("DELETE FROM public.sales_report_events WHERE org_id = ANY($1::text[])", [orgs]);
  await owner.query("DELETE FROM public.sales_reports WHERE org_id = ANY($1::text[])", [orgs]);
  await owner.query("DELETE FROM public.policy_passages WHERE org_id = ANY($1::text[])", [orgs]);
    await owner.query("DELETE FROM public.policy_documents WHERE org_id = ANY($1::text[])", [orgs]);
    await owner.query("DELETE FROM public.company_playbooks WHERE org_id = ANY($1::text[])", [orgs]);
    await owner.query("DELETE FROM public.company_settings WHERE org_id = ANY($1::text[])", [orgs]);
    await owner.query("DELETE FROM public.order_items WHERE org_id = ANY($1::text[])", [orgs]);
    await owner.query("DELETE FROM public.orders WHERE org_id = ANY($1::text[])", [orgs]);
    await owner.query("DELETE FROM public.products WHERE org_id = ANY($1::text[])", [orgs]);
    await owner.query("DELETE FROM public.categories WHERE org_id = ANY($1::text[])", [orgs]);
    await owner.query("DELETE FROM public.customers WHERE org_id = ANY($1::text[])", [orgs]);
    await owner.query("DELETE FROM staging.order_lines_2nf WHERE org_id = ANY($1::text[])", [orgs]);
    await owner.query("DELETE FROM staging.orders_2nf WHERE org_id = ANY($1::text[])", [orgs]);
    await owner.query("DELETE FROM staging.sales_1nf WHERE org_id = ANY($1::text[])", [orgs]);
    await owner.query("DELETE FROM staging.flat_sales WHERE org_id = ANY($1::text[])", [orgs]);
    await owner.query("COMMIT");
  } catch (error) {
    await owner.query("ROLLBACK");
    throw error;
  }
}

async function expectPgErrorCode(
  client: Client,
  sql: string,
  params: unknown[],
  expectedCode: string,
  description: string,
): Promise<void> {
  await client.query("SAVEPOINT sp_expect_err");
  try {
    await client.query(sql, params);
    throw new Error(`Expected SQLSTATE ${expectedCode} for ${description}, but query succeeded.`);
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT sp_expect_err");
    const code = (error as { code?: string }).code;
    assert(code === expectedCode, `${description}: expected SQLSTATE ${expectedCode}, got ${code ?? "none"}`);
  } finally {
    await client.query("RELEASE SAVEPOINT sp_expect_err").catch(() => {});
  }
}

async function runHardeningAndMatrixChecks(owner: Client, connector: Client): Promise<void> {
  // 1. Verify connector role flags (NOBYPASSRLS, no DDL/superuser).
  const roleRes = await owner.query<{
    rolcanlogin: boolean;
    rolsuper: boolean;
    rolcreatedb: boolean;
    rolcreaterole: boolean;
    rolbypassrls: boolean;
  }>(
    `SELECT rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolbypassrls
     FROM pg_roles WHERE rolname = $1`,
    [CONNECTOR_ROLE],
  );
  const roleRow = roleRes.rows[0];
  assert(roleRow, `Role ${CONNECTOR_ROLE} does not exist.`);
  assert(roleRow.rolcanlogin, `${CONNECTOR_ROLE} must have LOGIN.`);
  assert(!roleRow.rolsuper && !roleRow.rolcreatedb && !roleRow.rolcreaterole, `${CONNECTOR_ROLE} must be least-privilege.`);
  assert(!roleRow.rolbypassrls, `${CONNECTOR_ROLE} must NOT have BYPASSRLS.`);

  // 2. Verify ENABLE + FORCE RLS and revoked TRUNCATE on every business table for BOTH roles.
  for (const fullTable of BUSINESS_TABLES) {
    const [schema, table] = fullTable.split(".") as [string, string];
    const clsRes = await owner.query<{
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
      connector_truncate: boolean;
      owner_truncate: boolean;
    }>(
      `SELECT
         c.relrowsecurity,
         c.relforcerowsecurity,
         has_table_privilege($3, c.oid, 'TRUNCATE') AS connector_truncate,
         has_table_privilege(current_user, c.oid, 'TRUNCATE') AS owner_truncate
       FROM pg_class AS c
       JOIN pg_namespace AS n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relname = $2`,
      [schema, table, CONNECTOR_ROLE],
    );
    const cls = clsRes.rows[0];
    assert(cls, `Table ${fullTable} not found.`);
    assert(cls.relrowsecurity, `${fullTable} must have ENABLE ROW LEVEL SECURITY.`);
    assert(cls.relforcerowsecurity, `${fullTable} must have FORCE ROW LEVEL SECURITY.`);
    assert(!cls.connector_truncate, `${CONNECTOR_ROLE} must not have TRUNCATE on ${fullTable}.`);
    assert(!cls.owner_truncate, `Owner role must not have TRUNCATE on ${fullTable}.`);
  }

  // 3. Verify lesson 19.10: no reachable SECURITY DEFINER functions, unsafe views, matviews, DDL, or schema_migrations.
  const riskyObjects = await owner.query<{ kind: string; name: string }>(
    `SELECT 'security_definer_fn' AS kind, n.nspname || '.' || p.proname AS name
     FROM pg_proc p
     JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname IN ('public', 'staging')
       AND p.prosecdef = true
       AND has_function_privilege($1, p.oid, 'EXECUTE')
     UNION ALL
     SELECT 'unsafe_view' AS kind, n.nspname || '.' || c.relname AS name
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname IN ('public', 'staging')
       AND c.relkind = 'v'
       AND NOT COALESCE('security_invoker=true' = ANY(c.reloptions) OR 'security_invoker=on' = ANY(c.reloptions), false)
       AND has_table_privilege($1, c.oid, 'SELECT')
     UNION ALL
     SELECT 'materialized_view' AS kind, n.nspname || '.' || c.relname AS name
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname IN ('public', 'staging')
       AND c.relkind = 'm'
       AND has_table_privilege($1, c.oid, 'SELECT')`,
    [CONNECTOR_ROLE],
  );
  assert(
    riskyObjects.rows.length === 0,
    `Connector can reach risky DB objects: ${JSON.stringify(riskyObjects.rows)}`,
  );

  // 4. Connector cannot run DDL, read schema_migrations, or TRUNCATE.
  await connector.query("BEGIN");
  try {
    await expectPgErrorCode(
      connector,
      "CREATE TABLE public._illegal_ddl_test (id int)",
      [],
      "42501",
      "connector CREATE TABLE blocked",
    );
    await expectPgErrorCode(
      connector,
      "SELECT filename FROM public.schema_migrations LIMIT 1",
      [],
      "42501",
      "connector schema_migrations access blocked",
    );
    await expectPgErrorCode(
      connector,
      "TRUNCATE TABLE public.orders",
      [],
      "42501",
      "connector TRUNCATE blocked",
    );
  } finally {
    await connector.query("ROLLBACK");
  }

  // 5. Fail-closed check: with no app.tenant_id set, connector sees 0 rows across ALL 15 business tables and cannot insert.
  await connector.query("BEGIN");
  try {
    for (const fullTable of BUSINESS_TABLES) {
      const res = await connector.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM ${fullTable}`);
      assert(res.rows[0]?.c === 0, `Fail-closed check failed on ${fullTable}: saw ${res.rows[0]?.c} rows without app.tenant_id.`);
    }
    await expectPgErrorCode(
      connector,
      `INSERT INTO public.categories (org_id, category_id, name) VALUES ($1, 'cat_no_ctx', 'NoCtx')`,
      [ORG_ALPHA],
      "42501",
      "insert without app.tenant_id blocked by WITH CHECK",
    );
  } finally {
    await connector.query("ROLLBACK");
  }

  // 6. Data Matrix as Alpha across ALL 15 business tables + cross-tenant write/update/delete checks.
  await connector.query("BEGIN");
  try {
    await connector.query("SELECT set_config('app.tenant_id', $1, true)", [ORG_ALPHA]);

    for (const fullTable of BUSINESS_TABLES) {
      const rows = await connector.query<{ org_id: string }>(`SELECT DISTINCT org_id FROM ${fullTable}`);
      assert(
        rows.rows.length === 1 && rows.rows[0]?.org_id === ORG_ALPHA,
        `Alpha matrix SELECT on ${fullTable} returned unexpected org_ids: ${JSON.stringify(rows.rows)}`,
      );
    }

    // WITH CHECK must block Alpha from writing rows with org_id = ORG_BETA.
    await expectPgErrorCode(
      connector,
      `INSERT INTO public.categories (org_id, category_id, name) VALUES ($1, 'cat_evil', 'Evil')`,
      [ORG_BETA],
      "42501",
      "Alpha INSERT into Beta categories blocked",
    );
    await expectPgErrorCode(
      connector,
      `INSERT INTO public.customers (org_id, customer_id, name, email, city)
       VALUES ($1, 'cust_evil', 'Evil', 'evil@matrix.test', 'Quetta')`,
      [ORG_BETA],
      "42501",
      "Alpha INSERT into Beta customers blocked",
    );
    await expectPgErrorCode(
      connector,
      `INSERT INTO public.orders (org_id, order_id, customer_id, order_ref, order_date, status)
       VALUES ($1, 'ord_evil', 'cust_beta', 'ORD-EVIL-1', '2026-11-20', 'pending')`,
      [ORG_BETA],
      "42501",
      "Alpha INSERT into Beta orders blocked",
    );
    await expectPgErrorCode(
      connector,
      `INSERT INTO public.sales_reports (org_id, report_id, created_by_user_id, year, status, current_step)
       VALUES ($1, 'rpt_evil', 'matrix_attacker', 2026, 'completed', 'published')`,
      [ORG_BETA],
      "42501",
      "Alpha INSERT into Beta sales_reports blocked",
    );
    await expectPgErrorCode(
      connector,
      `INSERT INTO public.company_playbooks (
         org_id, sales_target, product_terms, sign_off_steps, updated_by
       )
       VALUES ($1, 1.00, ARRAY['evil'], ARRAY['evil'], 'matrix_attacker')`,
      [ORG_BETA],
      "42501",
      "Alpha INSERT into Beta company_playbooks blocked",
    );

    // USING must prevent Alpha from updating or deleting Beta rows.
    const updRes = await connector.query(
      "UPDATE public.customers SET city = 'Hacked' WHERE org_id = $1",
      [ORG_BETA],
    );
    assert(updRes.rowCount === 0, "Alpha UPDATE on Beta customers must affect 0 rows.");

    const delRes = await connector.query(
      "DELETE FROM public.orders WHERE org_id = $1",
      [ORG_BETA],
    );
    assert(delRes.rowCount === 0, "Alpha DELETE on Beta orders must affect 0 rows.");

    // Tool-level query check: summary query for Alpha returns only Alpha's 3000.00 PKR.
    const summaryQ = buildSalesSummaryQuery("customer", {
      orgId: ORG_ALPHA,
      includeCancelled: false,
      limit: 10,
    });
    const summaryRows = await connector.query<{ customer_id: string; total_spend_pkr: string }>(
      summaryQ.sql,
      summaryQ.params,
    );
    assert(
      summaryRows.rows.length === 1 &&
        summaryRows.rows[0]?.customer_id === "cust_alpha" &&
        summaryRows.rows[0]?.total_spend_pkr === "3000.00",
      `Alpha summary query mismatch: ${JSON.stringify(summaryRows.rows)}`,
    );

    await connector.query("COMMIT");
  } catch (error) {
    await connector.query("ROLLBACK");
    throw error;
  }

  // 7. Pooled connection reuse check on the SAME connector socket:
  //    app.tenant_id must be cleared after Alpha's COMMIT (is_local = true).
  await connector.query("BEGIN");
  try {
    const leaked = await connector.query<{ c: number }>("SELECT COUNT(*)::int AS c FROM public.orders");
    assert(leaked.rows[0]?.c === 0, "Pooled connection leaked app.tenant_id after COMMIT!");

    await connector.query("SELECT set_config('app.tenant_id', $1, true)", [ORG_BETA]);
    const betaRows = await connector.query<{ org_id: string }>("SELECT DISTINCT org_id FROM public.orders");
    assert(
      betaRows.rows.length === 1 && betaRows.rows[0]?.org_id === ORG_BETA,
      `Beta pooled reuse saw unexpected org_ids: ${JSON.stringify(betaRows.rows)}`,
    );
    await connector.query("COMMIT");
  } catch (error) {
    await connector.query("ROLLBACK");
    throw error;
  }
}

async function verifyThreePlantedBugs(owner: Client, connector: Client): Promise<void> {
  console.log("\n--- Verifying 3 planted-bug detections (lesson 19.12) ---");

  // Planted Bug 1: A query missing its WHERE org_id = $1 filter.
  // Verify RLS still blocks Beta rows when run as connector inside forTenant(Alpha),
  // AND verify an unfiltered query without RLS/forTenant would leak both tenants (caught!).
  await connector.query("BEGIN");
  try {
    await connector.query("SELECT set_config('app.tenant_id', $1, true)", [ORG_ALPHA]);
    const noWhereRows = await connector.query<{ org_id: string }>(
      "SELECT DISTINCT org_id FROM public.orders",
    );
    assert(
      noWhereRows.rows.length === 1 && noWhereRows.rows[0]?.org_id === ORG_ALPHA,
      "RLS must protect even a query missing its WHERE clause.",
    );
    await connector.query("COMMIT");
  } finally {
    await connector.query("ROLLBACK").catch(() => {});
  }
  const ownerNoWhere = await owner.query<{ org_id: string }>(
    "SELECT DISTINCT org_id FROM public.orders WHERE org_id = ANY($1::text[])",
    [[ORG_ALPHA, ORG_BETA]],
  );
  assert(
    ownerNoWhere.rows.length === 2,
    "Planted Bug 1 check: without RLS/WHERE, both tenants appear; RLS prevented the leak.",
  );
  console.log("CAUGHT Planted Bug 1: missing WHERE clause protected by RLS (0 Beta rows leaked).");

  // Planted Bug 2: A policy missing WITH CHECK on INSERT.
  // Temporarily replace tenant_isolation on public.customers with permissive INSERT WITH CHECK (true),
  // confirm the matrix catches the cross-tenant INSERT, then restore the strict policy!
  try {
    await owner.query(`
      DROP POLICY tenant_isolation ON public.customers;
      CREATE POLICY tenant_isolation_select ON public.customers
        FOR SELECT TO ${CONNECTOR_ROLE}
        USING (org_id = current_setting('app.tenant_id', true));
      CREATE POLICY tenant_isolation_insert_bug ON public.customers
        FOR INSERT TO ${CONNECTOR_ROLE}
        WITH CHECK (true);
    `);

    await connector.query("BEGIN");
    await connector.query("SELECT set_config('app.tenant_id', $1, true)", [ORG_ALPHA]);
    let bugCaught = false;
    try {
      await connector.query(
        `INSERT INTO public.customers (org_id, customer_id, name, email, city)
         VALUES ($1, 'cust_planted_bug', 'Planted Bug', 'bug@matrix.test', 'Multan')`,
        [ORG_BETA],
      );
      bugCaught = true; // Cross-tenant write succeeded -> matrix catches missing WITH CHECK!
    } finally {
      await connector.query("ROLLBACK");
    }
    assert(bugCaught, "Planted Bug 2 should have allowed cross-tenant insert for detection test.");
    console.log("CAUGHT Planted Bug 2: policy without WITH CHECK allowed Alpha to write a Beta row.");
  } finally {
    await owner.query(`
      DROP POLICY IF EXISTS tenant_isolation_select ON public.customers;
      DROP POLICY IF EXISTS tenant_isolation_insert_bug ON public.customers;
      DROP POLICY IF EXISTS tenant_isolation ON public.customers;
      CREATE POLICY tenant_isolation ON public.customers
        AS PERMISSIVE FOR ALL TO ${CONNECTOR_ROLE}
        USING (org_id = current_setting('app.tenant_id', true))
        WITH CHECK (org_id = current_setting('app.tenant_id', true));
    `);
  }

  // Planted Bug 3: A query outside forTenant (session-wide set_config(..., false) or omitted).
  await connector.query("BEGIN");
  try {
    const noForTenant = await connector.query<{ c: number }>("SELECT COUNT(*)::int AS c FROM public.orders");
    assert(noForTenant.rows[0]?.c === 0, "Query outside forTenant fails closed (0 rows).");

    // Simulate broken non-local set_config(..., false) leaking across transactions
    await connector.query("SELECT set_config('app.tenant_id', $1, false)", [ORG_ALPHA]);
    await connector.query("COMMIT");

    await connector.query("BEGIN");
    const leakedOutside = await connector.query<{ org_id: string }>(
      "SELECT DISTINCT org_id FROM public.orders",
    );
    assert(
      leakedOutside.rows.length === 1 && leakedOutside.rows[0]?.org_id === ORG_ALPHA,
      "Planted Bug 3 check: non-local set_config(..., false) leaked Alpha into next transaction.",
    );
    await connector.query("ROLLBACK");
    console.log("CAUGHT Planted Bug 3: query outside forTenant fails closed (0 rows) and non-local set_config leaks across pooled calls.");
  } finally {
    await connector.query("DISCARD ALL").catch(() => {});
  }
}

async function runMatrixForTarget(
  label: string,
  ownerUrl: string,
  connectorUrl: string,
  verifyBugs: boolean,
): Promise<void> {
  console.log(`\n=== [${label}] Owner URL:     ${maskConnectionString(ownerUrl)} ===`);
  console.log(`=== [${label}] Connector URL: ${maskConnectionString(connectorUrl)} ===`);

  const owner = new Client({ connectionString: ownerUrl });
  const connector = new Client({ connectionString: connectorUrl });
  await owner.connect();
  await connector.connect();

  try {
    await seedMatrixTenants(owner);
    await runHardeningAndMatrixChecks(owner, connector);
    console.log(
      `PASS [${label}]: Data matrix & lesson 19.10 hardening checks passed across all ${BUSINESS_TABLES.length} tables.`,
    );

    if (verifyBugs) {
      await verifyThreePlantedBugs(owner, connector);
      await runHardeningAndMatrixChecks(owner, connector);
      console.log(`PASS [${label}]: Clean matrix re-verified after removing all 3 planted bugs.`);
    }
  } finally {
    await cleanupMatrixTenants(owner).catch((err) => {
      console.error("Cleanup warning:", err instanceof Error ? err.message : err);
    });
    await connector.end().catch(() => {});
    await owner.end().catch(() => {});
  }
}

async function main(): Promise<void> {
  const verifyBugs = process.argv.includes("--verify-planted-bugs");
  const sharedOwnerUrl = requireVar(
    "DATABASE_URL",
    "Set owner DATABASE_URL in .dev.vars or env to seed/clean matrix test rows.",
  );
  const sharedConnectorUrl =
    loadVar("CONNECTOR_DATABASE_URL") ??
    requireVar(
      "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE",
      "Set CONNECTOR_DATABASE_URL (or CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE) in .dev.vars.",
    );

  await runMatrixForTarget("shared", sharedOwnerUrl, sharedConnectorUrl, verifyBugs);

  const enterpriseOwnerUrl = loadVar("ENTERPRISE_DATABASE_URL");
  if (enterpriseOwnerUrl) {
    const enterpriseConnectorUrl =
      loadVar("ENTERPRISE_CONNECTOR_DATABASE_URL") ??
      requireVar(
        "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE",
        "Set ENTERPRISE_CONNECTOR_DATABASE_URL or CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE in .dev.vars.",
      );
    await runMatrixForTarget("enterprise", enterpriseOwnerUrl, enterpriseConnectorUrl, verifyBugs);
  }
}

main().catch((error) => {
  console.error("RLS matrix test failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
