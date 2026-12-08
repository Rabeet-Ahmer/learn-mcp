import { Client } from "pg";
import { createDeterministicEmbedder, EMBEDDING_DIMENSIONS, toVectorLiteral } from "../src/retrieval/embeddings.ts";
import { splitDocumentIntoPassages } from "../src/retrieval/supplier-docs.ts";
import { requireVar } from "./env-loader.ts";

interface SeedCompanySpec {
  orgId: string;
  suppliers: Array<{ name: string; email: string; leadDays: number; terms: string; notes: string }>;
  products: Array<{
    sku: string;
    name: string;
    category: string;
    costCents: number;
    reorderPoint: number;
    reorderQty: number;
    onHand: number;
    supplierIndex: number;
  }>;
  docs: Array<{
    supplierIndex: number;
    title: string;
    docType: "terms" | "return_policy" | "catalog_spec";
    sourcePath: string;
    body: string;
  }>;
}

const COMPANIES: SeedCompanySpec[] = [
  {
    orgId: "org_stockroom_alpha",
    suppliers: [
      {
        name: "Apex Packaging Co.",
        email: "orders@apexpack.example",
        leadDays: 4,
        terms: "Net 30",
        notes: "Primary carton & cold-chain liner supplier.",
      },
      {
        name: "Delta Hardware Supply",
        email: "supply@deltahw.example",
        leadDays: 7,
        terms: "Net 45",
        notes: "Pallet wrap, tape dispensers, and barcode labels.",
      },
      {
        name: "PolarFreeze Logistics",
        email: "dispatch@polarfreeze.example",
        leadDays: 3,
        terms: "Net 15",
        notes: "Insulated gel packs and dry-ice shippers.",
      },
    ],
    products: [
      { sku: "BOX-12X12", name: "Insulated Shipping Box 12x12", category: "Packaging", costCents: 450, reorderPoint: 40, reorderQty: 100, onHand: 18, supplierIndex: 0 },
      { sku: "BOX-18X14", name: "Heavy Double-Wall Carton 18x14", category: "Packaging", costCents: 680, reorderPoint: 30, reorderQty: 75, onHand: 64, supplierIndex: 0 },
      { sku: "GEL-PACK-16", name: "Cold-Chain Gel Pack 16oz", category: "Cold Chain", costCents: 180, reorderPoint: 50, reorderQty: 200, onHand: 0, supplierIndex: 2 },
      { sku: "LINER-FOIL-24", name: "Reflective Thermal Liner 24in", category: "Cold Chain", costCents: 320, reorderPoint: 25, reorderQty: 80, onHand: 19, supplierIndex: 2 },
      { sku: "TAPE-CLR-48", name: "Heavy Duty Packing Tape 48mm", category: "Supplies", costCents: 220, reorderPoint: 30, reorderQty: 60, onHand: 85, supplierIndex: 1 },
      { sku: "WRAP-STR-18", name: "Stretch Pallet Wrap 18in Roll", category: "Supplies", costCents: 1450, reorderPoint: 12, reorderQty: 24, onHand: 28, supplierIndex: 1 },
      { sku: "LBL-THERM-4X6", name: "Thermal Shipping Labels (Roll 500)", category: "Labels", costCents: 1250, reorderPoint: 15, reorderQty: 40, onHand: 12, supplierIndex: 1 },
    ],
    docs: [
      {
        supplierIndex: 0,
        title: "Apex Packaging Master Supply Terms",
        docType: "terms",
        sourcePath: "suppliers/apex-terms.md",
        body: [
          "1. Minimum order quantity (MOQ) for insulated cartons is 50 units per SKU.",
          "2. Standard freight is prepaid on purchase orders above $500; orders under $500 incur a $35 flat shipping fee.",
          "3. Damaged or crushed cartons must be reported within 5 business days of dock receipt for full credit.",
        ].join("\n"),
      },
      {
        supplierIndex: 1,
        title: "Delta Hardware Return & Warranty Policy",
        docType: "return_policy",
        sourcePath: "suppliers/delta-returns.md",
        body: [
          "1. Unopened rolls of thermal labels and tape may be returned within 30 days with a 10% restocking fee.",
          "2. Defective tape dispensers are replaced free of charge under a 12-month warranty.",
        ].join("\n"),
      },
    ],
  },
  {
    orgId: "org_stockroom_beta",
    suppliers: [
      {
        name: "Metro Beverage Wholesale",
        email: "po@metrobev.example",
        leadDays: 3,
        terms: "Net 15",
        notes: "Same-week beverage & cup restocking.",
      },
    ],
    products: [
      { sku: "CUP-16OZ-CLR", name: "Clear Cold Cup 16oz (Case 1000)", category: "Disposables", costCents: 3800, reorderPoint: 10, reorderQty: 25, onHand: 6, supplierIndex: 0 },
      { sku: "BEAN-ESP-5LB", name: "Espresso Roast Beans 5lb Bag", category: "Beverage", costCents: 4200, reorderPoint: 8, reorderQty: 20, onHand: 22, supplierIndex: 0 },
    ],
    docs: [
      {
        supplierIndex: 0,
        title: "Metro Beverage Delivery & Return Terms",
        docType: "terms",
        sourcePath: "suppliers/metro-terms.md",
        body: [
          "1. Orders placed before 2:00 PM local time ship next business day on Metro refrigerated vans.",
          "2. Perishable roasted beans are final sale unless seal integrity is broken on arrival.",
        ].join("\n"),
      },
    ],
  },
];

async function main(): Promise<void> {
  const databaseUrl = requireVar(
    "DATABASE_URL",
    "Set DATABASE_URL in .dev.vars or environment before running db:seed.",
  );
  const orgIdx = process.argv.indexOf("--org");
  const customOrgId = orgIdx >= 0 ? process.argv[orgIdx + 1]?.trim() : undefined;
  const targets: SeedCompanySpec[] = customOrgId
    ? [{ ...COMPANIES[0], orgId: customOrgId }]
    : COMPANIES;

  const client = new Client({ connectionString: databaseUrl });
  const embedder = createDeterministicEmbedder(EMBEDDING_DIMENSIONS);
  await client.connect();

  try {
    for (const company of targets) {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [company.orgId]);

      await client.query(
        `INSERT INTO public.company_settings (org_id, currency, default_low_stock_threshold, require_manager_approval_cents)
         VALUES ($1, 'USD', 15, 50000)
         ON CONFLICT (org_id) DO NOTHING`,
        [company.orgId],
      );

      const supplierIds: number[] = [];
      for (const s of company.suppliers) {
        const res = await client.query<{ id: string }>(
          `INSERT INTO public.suppliers (org_id, name, contact_email, lead_time_days, payment_terms, notes)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (org_id, name) DO UPDATE SET
             contact_email = EXCLUDED.contact_email,
             lead_time_days = EXCLUDED.lead_time_days
           RETURNING id::text`,
          [company.orgId, s.name, s.email, s.leadDays, s.terms, s.notes],
        );
        supplierIds.push(Number(res.rows[0].id));
      }

      const productIds = new Map<string, number>();
      for (const p of company.products) {
        const supId = supplierIds[p.supplierIndex] ?? null;
        const res = await client.query<{ id: string }>(
          `INSERT INTO public.products (
             org_id, sku, name, category, unit_cost_cents, reorder_point, reorder_quantity, on_hand, preferred_supplier_id
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (org_id, sku) DO UPDATE SET
             name = EXCLUDED.name,
             unit_cost_cents = EXCLUDED.unit_cost_cents,
             on_hand = EXCLUDED.on_hand
           RETURNING id::text`,
          [company.orgId, p.sku, p.name, p.category, p.costCents, p.reorderPoint, p.reorderQty, p.onHand, supId],
        );
        productIds.set(p.sku, Number(res.rows[0].id));
      }

      for (const d of company.docs) {
        const supId = supplierIds[d.supplierIndex] ?? null;
        const docRes = await client.query<{ id: string }>(
          `INSERT INTO public.supplier_documents (org_id, supplier_id, title, doc_type, source_path)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (org_id, source_path) DO UPDATE SET title = EXCLUDED.title
           RETURNING id::text`,
          [company.orgId, supId, d.title, d.docType, d.sourcePath],
        );
        const docId = Number(docRes.rows[0].id);
        await client.query(`DELETE FROM public.supplier_passages WHERE org_id = $1 AND document_id = $2`, [
          company.orgId,
          docId,
        ]);
        const passages = splitDocumentIntoPassages(d.body);
        const vectors = await embedder.embed(passages.map((p) => p.content));
        for (let i = 0; i < passages.length; i++) {
          const p = passages[i];
          await client.query(
            `INSERT INTO public.supplier_passages (org_id, document_id, line_start, line_end, content, embedding)
             VALUES ($1, $2, $3, $4, $5, $6::vector)`,
            [company.orgId, docId, p.lineStart, p.lineEnd, p.content, toVectorLiteral(vectors[i])],
          );
        }
      }

      // Seed one sample submitted PO for the first company
      if (company.products.length > 0 && supplierIds.length > 0) {
        const poNum = `PO-SEED-${company.orgId.slice(-5).toUpperCase()}`;
        const firstSku = company.products[0];
        const firstProdId = productIds.get(firstSku.sku)!;
        const totalCents = firstSku.reorderQty * firstSku.costCents;
        const poRes = await client.query<{ id: string }>(
          `INSERT INTO public.purchase_orders (org_id, po_number, supplier_id, status, notes, total_cents, created_by_user_id)
           VALUES ($1, $2, $3, 'submitted', 'Seeded weekly restock order', $4, 'seed_manager')
           ON CONFLICT (org_id, po_number) DO UPDATE SET status = EXCLUDED.status
           RETURNING id::text`,
          [company.orgId, poNum, supplierIds[0], totalCents],
        );
        await client.query(
          `INSERT INTO public.purchase_order_items (org_id, purchase_order_id, product_id, quantity, unit_cost_cents)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (purchase_order_id, product_id) DO NOTHING`,
          [company.orgId, poRes.rows[0].id, firstProdId, firstSku.reorderQty, firstSku.costCents],
        );
      }

      await client.query("COMMIT");
      console.log(`Seeded Inventory data for ${company.orgId}`);
    }
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    await client.end().catch(() => {});
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
