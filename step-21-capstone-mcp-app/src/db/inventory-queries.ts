import { forTenant, SalesDatabaseError } from "./client.js";
import type { TenantContext } from "../tenant/context.js";

export interface StockProductRow {
  id: number;
  sku: string;
  name: string;
  category: string;
  unitCostCents: number;
  reorderPoint: number;
  reorderQuantity: number;
  onHand: number;
  isLowStock: boolean;
  preferredSupplierId: number | null;
  preferredSupplierName: string | null;
  archived: boolean;
}

export interface InventoryKpis {
  totalSkus: number;
  lowStockCount: number;
  outOfStockCount: number;
  totalOnHandUnits: number;
  totalInventoryValueCents: number;
  openPoCount: number;
  openPoValueCents: number;
  byCategory: Array<{
    category: string;
    skuCount: number;
    totalUnits: number;
    valueCents: number;
    lowStockCount: number;
  }>;
}

export interface SupplierRecord {
  id: number;
  name: string;
  contactEmail: string;
  leadTimeDays: number;
  paymentTerms: string;
  notes: string;
}

export interface PurchaseOrderItemRecord {
  productId: number;
  sku: string;
  productName: string;
  quantity: number;
  unitCostCents: number;
  lineTotalCents: number;
}

export interface PurchaseOrderRecord {
  id: number;
  poNumber: string;
  supplierId: number;
  supplierName: string;
  status: "draft" | "submitted" | "approved" | "received" | "cancelled";
  notes: string;
  totalCents: number;
  createdByUserId: string;
  approvedByUserId: string | null;
  createdAt: string;
  updatedAt: string;
  items: PurchaseOrderItemRecord[];
}

export async function listStock(
  ctx: TenantContext,
  opts: {
    category?: string;
    lowStockOnly?: boolean;
    search?: string;
    limit?: number;
    offset?: number;
  } = {},
): Promise<{ items: StockProductRow[]; total: number }> {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const offset = Math.max(opts.offset ?? 0, 0);

  return forTenant(ctx, async (tx) => {
    const conditions: string[] = ["p.org_id = $1", "p.archived = false"];
    const params: unknown[] = [ctx.orgId];
    let idx = 2;

    if (opts.category?.trim()) {
      conditions.push(`LOWER(p.category) = LOWER($${idx++})`);
      params.push(opts.category.trim());
    }
    if (opts.lowStockOnly) {
      conditions.push("p.on_hand <= p.reorder_point");
    }
    if (opts.search?.trim()) {
      conditions.push(`(p.sku ILIKE $${idx} OR p.name ILIKE $${idx} OR p.category ILIKE $${idx})`);
      params.push(`%${opts.search.trim()}%`);
      idx++;
    }

    const whereSql = conditions.join(" AND ");

    const countRows = await tx.query<{ total: string }>(
      `SELECT COUNT(*)::text AS total FROM public.products p WHERE ${whereSql}`,
      params,
    );
    const total = Number(countRows[0]?.total ?? 0);

    const rows = await tx.query<{
      id: string;
      sku: string;
      name: string;
      category: string;
      unit_cost_cents: number;
      reorder_point: number;
      reorder_quantity: number;
      on_hand: number;
      preferred_supplier_id: string | null;
      preferred_supplier_name: string | null;
      archived: boolean;
    }>(
      `SELECT
         p.id::text,
         p.sku,
         p.name,
         p.category,
         p.unit_cost_cents,
         p.reorder_point,
         p.reorder_quantity,
         p.on_hand,
         p.preferred_supplier_id::text,
         s.name AS preferred_supplier_name,
         p.archived
       FROM public.products p
       LEFT JOIN public.suppliers s ON s.id = p.preferred_supplier_id AND s.org_id = p.org_id
       WHERE ${whereSql}
       ORDER BY (p.on_hand <= p.reorder_point) DESC, p.on_hand ASC, p.sku ASC
       LIMIT $${idx++} OFFSET $${idx++}`,
      [...params, limit, offset],
    );

    return {
      total,
      items: rows.map((r) => ({
        id: Number(r.id),
        sku: r.sku,
        name: r.name,
        category: r.category,
        unitCostCents: Number(r.unit_cost_cents),
        reorderPoint: Number(r.reorder_point),
        reorderQuantity: Number(r.reorder_quantity),
        onHand: Number(r.on_hand),
        isLowStock: Number(r.on_hand) <= Number(r.reorder_point),
        preferredSupplierId: r.preferred_supplier_id ? Number(r.preferred_supplier_id) : null,
        preferredSupplierName: r.preferred_supplier_name,
        archived: r.archived,
      })),
    };
  });
}

export async function getInventoryKpis(ctx: TenantContext): Promise<InventoryKpis> {
  return forTenant(ctx, async (tx) => {
    const summaryRows = await tx.query<{
      total_skus: string;
      low_stock_count: string;
      out_of_stock_count: string;
      total_units: string;
      total_value_cents: string;
    }>(
      `SELECT
         COUNT(*)::text AS total_skus,
         COUNT(*) FILTER (WHERE on_hand <= reorder_point)::text AS low_stock_count,
         COUNT(*) FILTER (WHERE on_hand = 0)::text AS out_of_stock_count,
         COALESCE(SUM(on_hand), 0)::text AS total_units,
         COALESCE(SUM(on_hand::bigint * unit_cost_cents::bigint), 0)::text AS total_value_cents
       FROM public.products
       WHERE org_id = $1 AND archived = false`,
      [ctx.orgId],
    );

    const poRows = await tx.query<{ open_po_count: string; open_po_value_cents: string }>(
      `SELECT
         COUNT(*)::text AS open_po_count,
         COALESCE(SUM(total_cents), 0)::text AS open_po_value_cents
       FROM public.purchase_orders
       WHERE org_id = $1 AND status IN ('draft', 'submitted', 'approved')`,
      [ctx.orgId],
    );

    const categoryRows = await tx.query<{
      category: string;
      sku_count: string;
      total_units: string;
      value_cents: string;
      low_stock_count: string;
    }>(
      `SELECT
         category,
         COUNT(*)::text AS sku_count,
         COALESCE(SUM(on_hand), 0)::text AS total_units,
         COALESCE(SUM(on_hand::bigint * unit_cost_cents::bigint), 0)::text AS value_cents,
         COUNT(*) FILTER (WHERE on_hand <= reorder_point)::text AS low_stock_count
       FROM public.products
       WHERE org_id = $1 AND archived = false
       GROUP BY category
       ORDER BY COALESCE(SUM(on_hand::bigint * unit_cost_cents::bigint), 0) DESC`,
      [ctx.orgId],
    );

    const s = summaryRows[0];
    const p = poRows[0];
    return {
      totalSkus: Number(s?.total_skus ?? 0),
      lowStockCount: Number(s?.low_stock_count ?? 0),
      outOfStockCount: Number(s?.out_of_stock_count ?? 0),
      totalOnHandUnits: Number(s?.total_units ?? 0),
      totalInventoryValueCents: Number(s?.total_value_cents ?? 0),
      openPoCount: Number(p?.open_po_count ?? 0),
      openPoValueCents: Number(p?.open_po_value_cents ?? 0),
      byCategory: categoryRows.map((c) => ({
        category: c.category,
        skuCount: Number(c.sku_count),
        totalUnits: Number(c.total_units),
        valueCents: Number(c.value_cents),
        lowStockCount: Number(c.low_stock_count),
      })),
    };
  });
}

export async function listSuppliers(ctx: TenantContext): Promise<SupplierRecord[]> {
  return forTenant(ctx, async (tx) => {
    const rows = await tx.query<{
      id: string;
      name: string;
      contact_email: string;
      lead_time_days: number;
      payment_terms: string;
      notes: string;
    }>(
      `SELECT id::text, name, contact_email, lead_time_days, payment_terms, notes
       FROM public.suppliers
       WHERE org_id = $1
       ORDER BY name ASC`,
      [ctx.orgId],
    );
    return rows.map((r) => ({
      id: Number(r.id),
      name: r.name,
      contactEmail: r.contact_email,
      leadTimeDays: Number(r.lead_time_days),
      paymentTerms: r.payment_terms,
      notes: r.notes,
    }));
  });
}

export async function recordStockMovement(
  ctx: TenantContext,
  input: {
    sku: string;
    delta: number;
    reason: "receive" | "sale" | "adjustment" | "return";
    referenceNote?: string;
  },
): Promise<{
  sku: string;
  productName: string;
  previousOnHand: number;
  delta: number;
  newOnHand: number;
  reason: string;
}> {
  if (input.delta === 0) {
    throw new SalesDatabaseError("CONSTRAINT_VIOLATION", "Stock delta must be non-zero.");
  }

  return forTenant(ctx, async (tx) => {
    const prodRows = await tx.query<{ id: string; name: string; on_hand: number }>(
      `SELECT id::text, name, on_hand
       FROM public.products
       WHERE org_id = $1 AND sku = $2 AND archived = false
       FOR UPDATE`,
      [ctx.orgId, input.sku.trim()],
    );
    const prod = prodRows[0];
    if (!prod) {
      throw new SalesDatabaseError(
        "FOREIGN_KEY_VIOLATION",
        `Product SKU '${input.sku}' was not found for this company.`,
      );
    }

    const previousOnHand = Number(prod.on_hand);
    const newOnHand = previousOnHand + input.delta;
    if (newOnHand < 0) {
      throw new SalesDatabaseError(
        "CONSTRAINT_VIOLATION",
        `Cannot reduce '${input.sku}' by ${Math.abs(input.delta)}: only ${previousOnHand} units on hand.`,
      );
    }

    await tx.query(
      `UPDATE public.products
       SET on_hand = $3, updated_at = now()
       WHERE org_id = $1 AND id = $2`,
      [ctx.orgId, prod.id, newOnHand],
    );

    await tx.query(
      `INSERT INTO public.stock_movements (org_id, product_id, delta, reason, reference_note, recorded_by_user_id)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        ctx.orgId,
        prod.id,
        input.delta,
        input.reason,
        (input.referenceNote ?? "").slice(0, 500),
        ctx.userId,
      ],
    );

    return {
      sku: input.sku.trim(),
      productName: prod.name,
      previousOnHand,
      delta: input.delta,
      newOnHand,
      reason: input.reason,
    };
  });
}

export async function listPurchaseOrders(
  ctx: TenantContext,
  opts: {
    status?: "draft" | "submitted" | "approved" | "received" | "cancelled";
    poNumber?: string;
    limit?: number;
  } = {},
): Promise<PurchaseOrderRecord[]> {
  const limit = Math.min(Math.max(opts.limit ?? 25, 1), 100);

  return forTenant(ctx, async (tx) => {
    const conditions: string[] = ["po.org_id = $1"];
    const params: unknown[] = [ctx.orgId];
    let idx = 2;

    if (opts.status) {
      conditions.push(`po.status = $${idx++}`);
      params.push(opts.status);
    }
    if (opts.poNumber?.trim()) {
      conditions.push(`po.po_number = $${idx++}`);
      params.push(opts.poNumber.trim());
    }

    const poRows = await tx.query<{
      id: string;
      po_number: string;
      supplier_id: string;
      supplier_name: string;
      status: PurchaseOrderRecord["status"];
      notes: string;
      total_cents: number;
      created_by_user_id: string;
      approved_by_user_id: string | null;
      created_at: string;
      updated_at: string;
    }>(
      `SELECT
         po.id::text,
         po.po_number,
         po.supplier_id::text,
         s.name AS supplier_name,
         po.status,
         po.notes,
         po.total_cents,
         po.created_by_user_id,
         po.approved_by_user_id,
         po.created_at::text,
         po.updated_at::text
       FROM public.purchase_orders po
       JOIN public.suppliers s ON s.id = po.supplier_id AND s.org_id = po.org_id
       WHERE ${conditions.join(" AND ")}
       ORDER BY po.created_at DESC
       LIMIT $${idx}`,
      [...params, limit],
    );

    if (poRows.length === 0) return [];

    const poIds = poRows.map((r) => Number(r.id));
    const itemRows = await tx.query<{
      purchase_order_id: string;
      product_id: string;
      sku: string;
      product_name: string;
      quantity: number;
      unit_cost_cents: number;
    }>(
      `SELECT
         i.purchase_order_id::text,
         i.product_id::text,
         p.sku,
         p.name AS product_name,
         i.quantity,
         i.unit_cost_cents
       FROM public.purchase_order_items i
       JOIN public.products p ON p.id = i.product_id AND p.org_id = i.org_id
       WHERE i.org_id = $1 AND i.purchase_order_id = ANY($2::bigint[])
       ORDER BY p.sku ASC`,
      [ctx.orgId, poIds],
    );

    const itemsByPo = new Map<number, PurchaseOrderItemRecord[]>();
    for (const row of itemRows) {
      const poId = Number(row.purchase_order_id);
      const list = itemsByPo.get(poId) ?? [];
      list.push({
        productId: Number(row.product_id),
        sku: row.sku,
        productName: row.product_name,
        quantity: Number(row.quantity),
        unitCostCents: Number(row.unit_cost_cents),
        lineTotalCents: Number(row.quantity) * Number(row.unit_cost_cents),
      });
      itemsByPo.set(poId, list);
    }

    return poRows.map((po) => {
      const id = Number(po.id);
      return {
        id,
        poNumber: po.po_number,
        supplierId: Number(po.supplier_id),
        supplierName: po.supplier_name,
        status: po.status,
        notes: po.notes,
        totalCents: Number(po.total_cents),
        createdByUserId: po.created_by_user_id,
        approvedByUserId: po.approved_by_user_id,
        createdAt: po.created_at,
        updatedAt: po.updated_at,
        items: itemsByPo.get(id) ?? [],
      };
    });
  });
}

export async function createPurchaseOrder(
  ctx: TenantContext,
  input: {
    supplierId: number;
    items: Array<{ sku: string; quantity: number }>;
    notes?: string;
    status?: "draft" | "submitted";
  },
): Promise<PurchaseOrderRecord> {
  if (input.items.length === 0) {
    throw new SalesDatabaseError(
      "CONSTRAINT_VIOLATION",
      "A purchase order must contain at least one SKU line item.",
    );
  }

  return forTenant(ctx, async (tx) => {
    const supRows = await tx.query<{ id: string; name: string }>(
      `SELECT id::text, name FROM public.suppliers WHERE org_id = $1 AND id = $2 LIMIT 1`,
      [ctx.orgId, input.supplierId],
    );
    const supplier = supRows[0];
    if (!supplier) {
      throw new SalesDatabaseError(
        "FOREIGN_KEY_VIOLATION",
        `Supplier #${input.supplierId} was not found for this company.`,
      );
    }

    const skus = input.items.map((i) => i.sku.trim());
    const prodRows = await tx.query<{
      id: string;
      sku: string;
      name: string;
      unit_cost_cents: number;
    }>(
      `SELECT id::text, sku, name, unit_cost_cents
       FROM public.products
       WHERE org_id = $1 AND sku = ANY($2::text[]) AND archived = false`,
      [ctx.orgId, skus],
    );
    const prodBySku = new Map(prodRows.map((p) => [p.sku, p]));

    let totalCents = 0;
    const resolvedItems: PurchaseOrderItemRecord[] = [];
    for (const reqItem of input.items) {
      const sku = reqItem.sku.trim();
      const prod = prodBySku.get(sku);
      if (!prod) {
        throw new SalesDatabaseError(
          "FOREIGN_KEY_VIOLATION",
          `Product SKU '${sku}' was not found for this company.`,
        );
      }
      const lineTotal = reqItem.quantity * Number(prod.unit_cost_cents);
      totalCents += lineTotal;
      resolvedItems.push({
        productId: Number(prod.id),
        sku: prod.sku,
        productName: prod.name,
        quantity: reqItem.quantity,
        unitCostCents: Number(prod.unit_cost_cents),
        lineTotalCents: lineTotal,
      });
    }

    const poNumber = `PO-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${crypto.randomUUID().slice(0, 6).toUpperCase()}`;
    const status = input.status ?? "submitted";

    const poRows = await tx.query<{
      id: string;
      created_at: string;
      updated_at: string;
    }>(
      `INSERT INTO public.purchase_orders (
         org_id, po_number, supplier_id, status, notes, total_cents, created_by_user_id
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id::text, created_at::text, updated_at::text`,
      [
        ctx.orgId,
        poNumber,
        input.supplierId,
        status,
        (input.notes ?? "").slice(0, 500),
        totalCents,
        ctx.userId,
      ],
    );
    const po = poRows[0];

    for (const item of resolvedItems) {
      await tx.query(
        `INSERT INTO public.purchase_order_items (
           org_id, purchase_order_id, product_id, quantity, unit_cost_cents
         )
         VALUES ($1, $2, $3, $4, $5)`,
        [ctx.orgId, po.id, item.productId, item.quantity, item.unitCostCents],
      );
    }

    return {
      id: Number(po.id),
      poNumber,
      supplierId: Number(supplier.id),
      supplierName: supplier.name,
      status,
      notes: (input.notes ?? "").slice(0, 500),
      totalCents,
      createdByUserId: ctx.userId,
      approvedByUserId: null,
      createdAt: po.created_at,
      updatedAt: po.updated_at,
      items: resolvedItems,
    };
  });
}

export async function transitionPurchaseOrder(
  ctx: TenantContext,
  poNumber: string,
  action: "approve" | "receive" | "cancel",
): Promise<PurchaseOrderRecord> {
  return forTenant(ctx, async (tx) => {
    const poRows = await tx.query<{
      id: string;
      supplier_id: string;
      status: PurchaseOrderRecord["status"];
    }>(
      `SELECT id::text, supplier_id::text, status
       FROM public.purchase_orders
       WHERE org_id = $1 AND po_number = $2
       FOR UPDATE`,
      [ctx.orgId, poNumber.trim()],
    );
    const po = poRows[0];
    if (!po) {
      throw new SalesDatabaseError(
        "FOREIGN_KEY_VIOLATION",
        `Purchase order '${poNumber}' was not found for this company.`,
      );
    }

    if (action === "approve") {
      if (po.status !== "submitted" && po.status !== "draft") {
        throw new SalesDatabaseError(
          "CONSTRAINT_VIOLATION",
          `Cannot approve '${poNumber}' from status '${po.status}'.`,
        );
      }
      await tx.query(
        `UPDATE public.purchase_orders
         SET status = 'approved', approved_by_user_id = $3, updated_at = now()
         WHERE org_id = $1 AND id = $2`,
        [ctx.orgId, po.id, ctx.userId],
      );
    } else if (action === "cancel") {
      if (po.status === "received" || po.status === "cancelled") {
        throw new SalesDatabaseError(
          "CONSTRAINT_VIOLATION",
          `Cannot cancel '${poNumber}' because it is already '${po.status}'.`,
        );
      }
      await tx.query(
        `UPDATE public.purchase_orders
         SET status = 'cancelled', updated_at = now()
         WHERE org_id = $1 AND id = $2`,
        [ctx.orgId, po.id],
      );
    } else if (action === "receive") {
      if (po.status !== "approved" && po.status !== "submitted") {
        throw new SalesDatabaseError(
          "CONSTRAINT_VIOLATION",
          `Cannot receive '${poNumber}' from status '${po.status}'. Approve or submit it first.`,
        );
      }

      const items = await tx.query<{ product_id: string; quantity: number }>(
        `SELECT product_id::text, quantity
         FROM public.purchase_order_items
         WHERE org_id = $1 AND purchase_order_id = $2`,
        [ctx.orgId, po.id],
      );

      for (const item of items) {
        await tx.query(
          `UPDATE public.products
           SET on_hand = on_hand + $3, updated_at = now()
           WHERE org_id = $1 AND id = $2`,
          [ctx.orgId, item.product_id, item.quantity],
        );
        await tx.query(
          `INSERT INTO public.stock_movements (org_id, product_id, delta, reason, reference_note, recorded_by_user_id)
           VALUES ($1, $2, $3, 'receive', $4, $5)`,
          [ctx.orgId, item.product_id, item.quantity, `Received ${poNumber}`, ctx.userId],
        );
      }

      await tx.query(
        `UPDATE public.purchase_orders
         SET status = 'received', updated_at = now()
         WHERE org_id = $1 AND id = $2`,
        [ctx.orgId, po.id],
      );
    }

    const updated = await listPurchaseOrders(ctx, { poNumber: poNumber.trim(), limit: 1 });
    return updated[0];
  });
}

export async function upsertProduct(
  ctx: TenantContext,
  input: {
    sku: string;
    name: string;
    category: string;
    unitCostCents: number;
    reorderPoint: number;
    reorderQuantity: number;
    preferredSupplierId?: number | null;
  },
): Promise<StockProductRow> {
  return forTenant(ctx, async (tx) => {
    if (input.preferredSupplierId != null) {
      const sup = await tx.query<{ id: string }>(
        `SELECT id::text FROM public.suppliers WHERE org_id = $1 AND id = $2 LIMIT 1`,
        [ctx.orgId, input.preferredSupplierId],
      );
      if (sup.length === 0) {
        throw new SalesDatabaseError(
          "FOREIGN_KEY_VIOLATION",
          `Supplier #${input.preferredSupplierId} was not found for this company.`,
        );
      }
    }

    await tx.query(
      `INSERT INTO public.products (
         org_id, sku, name, category, unit_cost_cents, reorder_point, reorder_quantity, preferred_supplier_id, archived
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, false)
       ON CONFLICT (org_id, sku) DO UPDATE SET
         name = EXCLUDED.name,
         category = EXCLUDED.category,
         unit_cost_cents = EXCLUDED.unit_cost_cents,
         reorder_point = EXCLUDED.reorder_point,
         reorder_quantity = EXCLUDED.reorder_quantity,
         preferred_supplier_id = EXCLUDED.preferred_supplier_id,
         archived = false,
         updated_at = now()`,
      [
        ctx.orgId,
        input.sku.trim(),
        input.name.trim(),
        input.category.trim(),
        input.unitCostCents,
        input.reorderPoint,
        input.reorderQuantity,
        input.preferredSupplierId ?? null,
      ],
    );

    const res = await listStock(ctx, { search: input.sku.trim(), limit: 5 });
    const match = res.items.find((i) => i.sku === input.sku.trim());
    if (!match) {
      throw new SalesDatabaseError("QUERY_ERROR", "Product upserted but could not be reloaded.");
    }
    return match;
  });
}

export async function archiveProduct(ctx: TenantContext, sku: string): Promise<{ sku: string; archived: true }> {
  return forTenant(ctx, async (tx) => {
    const rows = await tx.query<{ id: string }>(
      `UPDATE public.products
       SET archived = true, updated_at = now()
       WHERE org_id = $1 AND sku = $2 AND archived = false
       RETURNING id::text`,
      [ctx.orgId, sku.trim()],
    );
    if (rows.length === 0) {
      throw new SalesDatabaseError(
        "FOREIGN_KEY_VIOLATION",
        `Active product SKU '${sku}' was not found for this company.`,
      );
    }
    return { sku: sku.trim(), archived: true };
  });
}
