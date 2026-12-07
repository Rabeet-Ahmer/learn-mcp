import { forTenant } from "../db/client.js";
import type { TenantContext } from "../tenant/context.js";
import { isValidIsoCalendarDate } from "../tools/validation.js";

export interface OrderLineInput {
  sku: string;
  quantity: number;
}

export interface CreateOrderInput {
  customerId?: string;
  customerEmail?: string;
  orderRef?: string;
  orderDate?: string;
  status: "pending" | "confirmed";
  items: OrderLineInput[];
}

export interface CreatedOrderItem {
  lineNumber: number;
  productId: string;
  sku: string;
  productName: string;
  quantity: number;
  unitPricePkr: string;
  lineTotalPkr: string;
}

export interface CreatedOrder {
  orgId: string;
  orderId: string;
  orderRef: string;
  orderDate: string;
  status: "pending" | "confirmed";
  customerId: string;
  customerName: string;
  orderTotalPkr: string;
  items: CreatedOrderItem[];
}

export type CreateOrderOutcome =
  | { ok: true; order: CreatedOrder }
  | { ok: false; error: string };

interface CustomerLookupRow {
  customer_id: string;
  name: string;
  email: string;
}

interface ProductLookupRow {
  product_id: string;
  sku: string;
  name: string;
  catalog_price: string;
}

interface InsertedOrderRow {
  order_id: string;
  order_ref: string;
  order_date: string;
  status: "pending" | "confirmed";
}

interface InsertedLineRow {
  line_number: number;
  product_id: string;
  quantity: number;
  unit_price: string;
  line_total: string;
}

export function generateOrderRef(): string {
  const year = new Date().getUTCFullYear();
  const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase();
  return `ORD-${year}-${suffix}`;
}

/**
 * Creates a sales order in the caller's tenant database.
 *
 * Shared by the `create_order` tool and `submit_draft`, so both paths use the
 * same validation, customer/product scoping, catalog-price lookup, and single
 * transaction. Never accepts a company ID: the tenant comes from `ctx`.
 */
export async function createOrderForTenant(
  ctx: TenantContext,
  input: CreateOrderInput,
): Promise<CreateOrderOutcome> {
  if (!input.customerId && !input.customerEmail) {
    return {
      ok: false,
      error:
        "Provide either customerId or customerEmail to identify the customer for this order.",
    };
  }

  const effectiveDate = input.orderDate ?? new Date().toISOString().slice(0, 10);
  if (!isValidIsoCalendarDate(effectiveDate)) {
    return {
      ok: false,
      error: `Invalid orderDate "${effectiveDate}". Provide a valid YYYY-MM-DD calendar date.`,
    };
  }

  const seenSkus = new Set<string>();
  const normalizedItems: Array<{ normalizedSku: string; rawSku: string; quantity: number }> = [];
  for (const item of input.items) {
    const normalizedSku = item.sku.toUpperCase();
    if (seenSkus.has(normalizedSku)) {
      return {
        ok: false,
        error: `Duplicate SKU "${item.sku}" in items. Combine quantities for the same SKU into a single line item.`,
      };
    }
    seenSkus.add(normalizedSku);
    normalizedItems.push({ normalizedSku, rawSku: item.sku, quantity: item.quantity });
  }

  const effectiveOrderRef = input.orderRef?.trim() || generateOrderRef();
  const orderId = `ord_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;

  const outcome = await forTenant(ctx, async (tx) => {
    // 1. Resolve customer strictly within the caller's company.
    //    Error message is identical whether missing or owned by another company (lesson 19.10).
    const customerRows = input.customerId
      ? await tx.query<CustomerLookupRow>(
          `SELECT customer_id, name, email
           FROM public.customers
           WHERE org_id = $1 AND customer_id = $2
           LIMIT 1`,
          [ctx.orgId, input.customerId],
        )
      : await tx.query<CustomerLookupRow>(
          `SELECT customer_id, name, email
           FROM public.customers
           WHERE org_id = $1 AND lower(email) = lower($2)
           LIMIT 1`,
          [ctx.orgId, input.customerEmail!],
        );

    const customer = customerRows[0];
    if (
      !customer ||
      (input.customerEmail &&
        customer.email.toLowerCase() !== input.customerEmail.toLowerCase())
    ) {
      return { error: "Customer not found for this company." } as const;
    }

    // 2. Resolve all product SKUs and current catalog_price within the caller's company.
    const requestedSkus = normalizedItems.map((i) => i.normalizedSku);
    const productRows = await tx.query<ProductLookupRow>(
      `SELECT product_id, sku, name, catalog_price::text AS catalog_price
       FROM public.products
       WHERE org_id = $1 AND upper(sku) = ANY($2::text[])`,
      [ctx.orgId, requestedSkus],
    );

    const productBySku = new Map(productRows.map((p) => [p.sku.toUpperCase(), p]));
    for (const item of normalizedItems) {
      if (!productBySku.has(item.normalizedSku)) {
        return {
          error: `Product not found for SKU "${item.rawSku}" in this company.`,
        } as const;
      }
    }

    // 3. Insert order header and line items in the same transaction.
    const insertedOrders = await tx.query<InsertedOrderRow>(
      `INSERT INTO public.orders (org_id, order_id, customer_id, order_ref, order_date, status)
       VALUES ($1, $2, $3, $4, $5::date, $6)
       RETURNING order_id, order_ref, order_date::text AS order_date, status`,
      [ctx.orgId, orderId, customer.customer_id, effectiveOrderRef, effectiveDate, input.status],
    );
    const insertedOrder = insertedOrders[0];
    if (!insertedOrder) {
      throw new Error("Order insert returned no row.");
    }

    const lineNumbers = normalizedItems.map((_, index) => index + 1);
    const productIds = normalizedItems.map(
      (i) => productBySku.get(i.normalizedSku)!.product_id,
    );
    const quantities = normalizedItems.map((i) => i.quantity);
    const unitPrices = normalizedItems.map(
      (i) => productBySku.get(i.normalizedSku)!.catalog_price,
    );

    const insertedLines = await tx.query<InsertedLineRow>(
      `INSERT INTO public.order_items (
         org_id, order_id, line_number, product_id, quantity, unit_price
       )
       SELECT
         $1,
         $2,
         v.line_number,
         v.product_id,
         v.quantity,
         v.unit_price
       FROM unnest(
         $3::int[],
         $4::text[],
         $5::int[],
         $6::numeric[]
       ) AS v(line_number, product_id, quantity, unit_price)
       RETURNING
         line_number,
         product_id,
         quantity,
         unit_price::text AS unit_price,
         line_total::text AS line_total`,
      [ctx.orgId, insertedOrder.order_id, lineNumbers, productIds, quantities, unitPrices],
    );

    const totalRows = await tx.query<{ order_total_pkr: string }>(
      `SELECT COALESCE(SUM(line_total), 0)::numeric(12, 2)::text AS order_total_pkr
       FROM public.order_items
       WHERE org_id = $1 AND order_id = $2`,
      [ctx.orgId, insertedOrder.order_id],
    );

    const productById = new Map(productRows.map((p) => [p.product_id, p]));
    const createdItems = insertedLines.map((line) => {
      const prod = productById.get(line.product_id)!;
      return {
        lineNumber: line.line_number,
        productId: line.product_id,
        sku: prod.sku,
        productName: prod.name,
        quantity: line.quantity,
        unitPricePkr: line.unit_price,
        lineTotalPkr: line.line_total,
      };
    });

    return {
      error: null,
      data: {
        orgId: ctx.orgId,
        orderId: insertedOrder.order_id,
        orderRef: insertedOrder.order_ref,
        orderDate: insertedOrder.order_date,
        status: insertedOrder.status,
        customerId: customer.customer_id,
        customerName: customer.name,
        orderTotalPkr: totalRows[0]?.order_total_pkr ?? "0.00",
        items: createdItems,
      } satisfies CreatedOrder,
    } as const;
  });

  if (outcome.error !== null) {
    return { ok: false, error: outcome.error };
  }
  return { ok: true, order: outcome.data };
}

/** Formats a created order as the short text summary tools return alongside structured data. */
export function formatCreatedOrder(order: CreatedOrder): string {
  return [
    `Created order ${order.orderRef} (${order.orderId}) for ${order.customerName} on ${order.orderDate} [${order.status}] — Total: ${order.orderTotalPkr} PKR.`,
    ...order.items.map(
      (i) =>
        `- Line ${i.lineNumber}: ${i.sku} (${i.productName}) × ${i.quantity} @ ${i.unitPricePkr} PKR = ${i.lineTotalPkr} PKR`,
    ),
  ].join("\n");
}
