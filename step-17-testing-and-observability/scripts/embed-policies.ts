import { Client } from "pg";
import { EMBEDDING_DIMENSIONS, toVectorLiteral } from "../src/retrieval/embeddings.ts";
import { POLICY_COMPANIES, PRODUCT_CATALOG, toDemoId } from "../src/retrieval/policy-fixtures.ts";
import { splitPolicyIntoPassages, upsertPolicyDocument } from "../src/retrieval/policy.ts";
import { loadVar, maskConnectionString, requireVar } from "./env-loader.ts";
import { getCliEmbedder } from "./workers-ai-embedder.ts";

interface CompanyTarget {
  key: "shared" | "enterprise";
  orgId: string;
  databaseUrl: string;
  label: string;
}

function getTargets(): CompanyTarget[] {
  const sharedUrl = requireVar(
    "DATABASE_URL",
    "Set DATABASE_URL in .dev.vars or your shell (owner-role shared Neon branch).",
  );
  const enterpriseUrl = loadVar("ENTERPRISE_DATABASE_URL");
  const sharedOrgId = loadVar("POLICY_ORG_SHARED") ?? POLICY_COMPANIES[0]!.defaultOrgId;
  const enterpriseOrgId = loadVar("POLICY_ORG_ENTERPRISE") ?? POLICY_COMPANIES[1]!.defaultOrgId;

  const targets: CompanyTarget[] = [
    { key: "shared", orgId: sharedOrgId, databaseUrl: sharedUrl, label: "shared (HYPERDRIVE)" },
  ];
  if (enterpriseUrl) {
    targets.push({
      key: "enterprise",
      orgId: enterpriseOrgId,
      databaseUrl: enterpriseUrl,
      label: "enterprise (HYPERDRIVE_ENTERPRISE)",
    });
  }
  return targets;
}

async function seedProductCatalog(
  client: Client,
  companyKey: "shared" | "enterprise",
  orgId: string,
): Promise<void> {
  const products = PRODUCT_CATALOG[companyKey];
  for (const product of products) {
    const categoryId = `cat_${toDemoId(product.categoryName)}`;
    const productId = `prod_${toDemoId(product.sku)}`;
    await client.query(
      `INSERT INTO public.categories (org_id, category_id, name)
       VALUES ($1, $2, $3)
       ON CONFLICT (org_id, category_id) DO NOTHING`,
      [orgId, categoryId, product.categoryName],
    );
    await client.query(
      `INSERT INTO public.products (
         org_id, product_id, category_id, sku, name, catalog_price, description
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (org_id, product_id) DO UPDATE
       SET category_id = EXCLUDED.category_id,
           sku = EXCLUDED.sku,
           name = EXCLUDED.name,
           catalog_price = EXCLUDED.catalog_price,
           description = EXCLUDED.description`,
      [
        orgId,
        productId,
        categoryId,
        product.sku,
        product.name,
        product.catalogPrice,
        product.description,
      ],
    );
  }
}

async function embedCompany(target: CompanyTarget, embedder: ReturnType<typeof getCliEmbedder>): Promise<void> {
  const fixture = POLICY_COMPANIES.find((company) => company.key === target.key)!;
  console.log(`\n=== [${target.label}] ${maskConnectionString(target.databaseUrl)} ===`);
  console.log(`Org: ${target.orgId} (${fixture.label})`);
  console.log(`Embedder: ${embedder.model} (${embedder.mode}, ${EMBEDDING_DIMENSIONS} dims)`);

  const client = new Client({ connectionString: target.databaseUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [target.orgId]);

    for (const doc of fixture.documents) {
      const passages = splitPolicyIntoPassages(doc.text);
      const embeddings = await embedder.embed(passages.map((passage) => passage.content));
      const tx = {
        async query<Row extends Record<string, unknown> = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) {
          const result = await client.query<Row>(sql, [...params]);
          return result.rows;
        },
      };
      const { documentId, passageCount } = await upsertPolicyDocument({
        tx,
        orgId: target.orgId,
        title: doc.title,
        source: doc.documentId,
        passages,
        embeddings,
      });
      console.log(`  loaded ${passageCount} passage(s) into ${documentId} (${doc.title})`);
    }

    await seedProductCatalog(client, fixture.key, target.orgId);
    const productRows = await client.query<{ product_id: string; description: string }>(
      "SELECT product_id, description FROM public.products WHERE org_id = $1 AND description <> '' ORDER BY sku ASC",
      [target.orgId],
    );
    if (productRows.rows.length > 0) {
      const embeddings = await embedder.embed(productRows.rows.map((row) => row.description));
      for (let i = 0; i < productRows.rows.length; i += 1) {
        await client.query(
          "UPDATE public.products SET description_embedding = $3::vector WHERE org_id = $1 AND product_id = $2",
          [target.orgId, productRows.rows[i]!.product_id, toVectorLiteral(embeddings[i]!)],
        );
      }
      console.log(`  embedded ${productRows.rows.length} product description(s)`);
    }

    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

async function main(): Promise<void> {
  const embedder = getCliEmbedder(process.argv);
  const targets = getTargets();
  for (const target of targets) {
    await embedCompany(target, embedder);
  }
  console.log("\nPassages embedded. Run `npm run eval:retrieval` to measure retrieval.");
}

main().catch((error) => {
  console.error("Embedding failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
