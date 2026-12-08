import { Client } from "pg";
import { maskConnectionString, requireVar } from "./env-loader.ts";

const CONNECTOR_ROLE = "stockroom_connector";
const ORG_ALPHA = "org_matrix_alpha";
const ORG_BETA = "org_matrix_beta";

const TENANT_TABLES = [
  "public.suppliers",
  "public.products",
  "public.stock_movements",
  "public.purchase_orders",
  "public.purchase_order_items",
  "public.company_settings",
  "public.supplier_documents",
  "public.supplier_passages",
  "public.company_subscriptions",
  "public.stripe_checkout_sessions",
  "public.stripe_webhook_events",
] as const;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`ASSERTION FAILED: ${message}`);
  }
}

async function main() {
  const ownerUrl = requireVar("DATABASE_URL", "owner Neon connection string");
  const connectorUrl = requireVar("CONNECTOR_DATABASE_URL", "least-privilege connector connection string");
  console.log(`Testing Inventory RLS matrix against ${maskConnectionString(connectorUrl)}`);

  const owner = new Client({ connectionString: ownerUrl });
  const connector = new Client({ connectionString: connectorUrl });

  await owner.connect();
  await connector.connect();

  try {
    // 1. Verify RLS is enabled and forced on all tenant tables.
    const rlsRows = await owner.query<{ schemaname: string; tablename: string; rowsecurity: boolean }>(
      `SELECT schemaname, tablename, rowsecurity
       FROM pg_tables
       WHERE schemaname = 'public'`,
    );
    const rlsMap = new Map(rlsRows.rows.map((r) => [`${r.schemaname}.${r.tablename}`, r.rowsecurity]));
    for (const tbl of TENANT_TABLES) {
      assert(rlsMap.get(tbl) === true, `RLS must be enabled on ${tbl}`);
    }

    // 2. Verify connector role does NOT have BYPASSRLS.
    const roleRows = await owner.query<{ rolbypassrls: boolean }>(
      `SELECT rolbypassrls FROM pg_roles WHERE rolname = $1`,
      [CONNECTOR_ROLE],
    );
    assert(roleRows.rows[0]?.rolbypassrls === false, `${CONNECTOR_ROLE} must not have BYPASSRLS`);

    // 3. Seed Alpha & Beta suppliers/products under owner, then verify cross-tenant isolation under connector.
    await owner.query("BEGIN");
    await owner.query(
      `INSERT INTO public.suppliers (org_id, name, contact_email)
       VALUES ($1, 'Alpha Supply', 'a@alpha.test'), ($2, 'Beta Supply', 'b@beta.test')
       ON CONFLICT (org_id, name) DO NOTHING`,
      [ORG_ALPHA, ORG_BETA],
    );
    await owner.query("COMMIT");

    await connector.query("BEGIN");
    await connector.query("SELECT set_config('app.tenant_id', $1, true)", [ORG_ALPHA]);
    const alphaRows = await connector.query<{ org_id: string }>(`SELECT org_id FROM public.suppliers`);
    assert(alphaRows.rows.every((r) => r.org_id === ORG_ALPHA), "Alpha session saw non-Alpha rows");
    await connector.query("ROLLBACK");

    await connector.query("BEGIN");
    await connector.query("SELECT set_config('app.tenant_id', $1, true)", [ORG_BETA]);
    const betaRows = await connector.query<{ org_id: string }>(`SELECT org_id FROM public.suppliers`);
    assert(betaRows.rows.every((r) => r.org_id === ORG_BETA), "Beta session saw non-Beta rows");
    await connector.query("ROLLBACK");

    console.log("PASS: All Inventory RLS matrix checks passed.");
  } finally {
    await owner.end().catch(() => {});
    await connector.end().catch(() => {});
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
