import type { QueryRunner } from "../db/client.js";
import {
  centsToMoney,
  moneyToCents,
  type ReportCustomer,
  type ReportMonth,
  type ReportPageAggregate,
  type ReportPageCustomer,
  type ReportPageMonth,
  type ReportPageProduct,
  type ReportProduct,
  type SalesReportData,
} from "./types.js";
import {
  REPORT_PAGE_SIZE,
  REPORT_TOP_CUSTOMERS,
  REPORT_TOP_PRODUCTS,
} from "./types.js";

interface OrderIdRow {
  order_id: string;
}

interface TotalsRow {
  order_count: number;
  units_sold: number;
  revenue_pkr: string;
}

interface MonthRow {
  month: string;
  order_count: number;
  units_sold: number;
  revenue_pkr: string;
}

interface ProductRow {
  product_id: string;
  sku: string;
  product_name: string;
  category_name: string;
  units_sold: number;
  revenue_pkr: string;
}

interface CustomerRow {
  customer_id: string;
  customer_name: string;
  email: string;
  city: string;
  order_count: number;
  units_sold: number;
  total_spend_pkr: string;
}

/** Inclusive first day and exclusive first day of the next year, in UTC. */
export function reportDateRange(year: number): { from: string; toExclusive: string } {
  return {
    from: `${year.toString().padStart(4, "0")}-01-01`,
    toExclusive: `${(year + 1).toString().padStart(4, "0")}-01-01`,
  };
}

function nextUtcDay(dateStr: string): string {
  const date = new Date(`${dateStr}T00:00:00.000Z`);
  return new Date(date.getTime() + 86_400_000).toISOString().slice(0, 10);
}

/** Counts non-cancelled orders in `[fromDate, toExclusive)` so large-range prompts can state the size. */
export async function countReportOrders(
  tx: QueryRunner,
  options: { orgId: string; fromDate: string; toDate: string },
): Promise<number> {
  const toExclusive = nextUtcDay(options.toDate);
  const rows = await tx.query<{ order_count: number }>(
    `SELECT COUNT(*)::int AS order_count
     FROM public.orders AS o
     WHERE o.org_id = $1
       AND o.order_date >= $2::date
       AND o.order_date < $3::date
       AND o.status <> 'cancelled'`,
    [options.orgId, options.fromDate, toExclusive],
  );
  return rows[0]?.order_count ?? 0;
}

/**
 * Reads one page of orders and aggregates it inside Postgres. Paging by
 * `order_id` keeps the cursor small and stable, and every query filters on the
 * verified `org_id` in addition to row-level security.
 */
export async function readReportPage(
  tx: QueryRunner,
  options: {
    orgId: string;
    year: number;
    fromDate?: string;
    toDate?: string;
    cursor: string | null;
    pageNumber: number;
    pageSize?: number;
  },
): Promise<ReportPageAggregate> {
  const pageSize = options.pageSize ?? REPORT_PAGE_SIZE;
  const fallback = reportDateRange(options.year);
  const from = options.fromDate ?? fallback.from;
  const toExclusive = options.toDate ? nextUtcDay(options.toDate) : fallback.toExclusive;

  const orderRows = await tx.query<OrderIdRow>(
    `SELECT o.order_id
     FROM public.orders AS o
     WHERE o.org_id = $1
       AND o.order_date >= $2::date
       AND o.order_date < $3::date
       AND o.status <> 'cancelled'
       AND ($4::text IS NULL OR o.order_id > $4)
     ORDER BY o.order_id ASC
     LIMIT $5`,
    [options.orgId, from, toExclusive, options.cursor, pageSize + 1],
  );

  const hasMore = orderRows.length > pageSize;
  const orderIds = orderRows.slice(0, pageSize).map((row) => row.order_id);
  const nextCursor = hasMore ? orderIds[orderIds.length - 1] ?? null : null;

  if (orderIds.length === 0) {
    return {
      pageNumber: options.pageNumber,
      ordersRead: 0,
      nextCursor: null,
      hasMore: false,
      totals: { orderCount: 0, unitsSold: 0, revenueCents: 0 },
      monthly: [],
      products: [],
      customers: [],
    };
  }

  const totalsRows = await tx.query<TotalsRow>(
    `SELECT
       COUNT(DISTINCT o.order_id)::int AS order_count,
       COALESCE(SUM(oi.quantity), 0)::int AS units_sold,
       COALESCE(SUM(oi.line_total), 0)::numeric(14, 2)::text AS revenue_pkr
     FROM public.orders AS o
     JOIN public.order_items AS oi
       ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE o.org_id = $1 AND o.order_id = ANY($2::text[])`,
    [options.orgId, orderIds],
  );

  const monthRows = await tx.query<MonthRow>(
    `SELECT
       to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
       COUNT(DISTINCT o.order_id)::int AS order_count,
       COALESCE(SUM(oi.quantity), 0)::int AS units_sold,
       COALESCE(SUM(oi.line_total), 0)::numeric(14, 2)::text AS revenue_pkr
     FROM public.orders AS o
     JOIN public.order_items AS oi
       ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE o.org_id = $1 AND o.order_id = ANY($2::text[])
     GROUP BY date_trunc('month', o.order_date)
     ORDER BY month ASC`,
    [options.orgId, orderIds],
  );

  const productRows = await tx.query<ProductRow>(
    `SELECT
       p.product_id,
       p.sku,
       p.name AS product_name,
       c.name AS category_name,
       COALESCE(SUM(oi.quantity), 0)::int AS units_sold,
       COALESCE(SUM(oi.line_total), 0)::numeric(14, 2)::text AS revenue_pkr
     FROM public.order_items AS oi
     JOIN public.products AS p
       ON p.org_id = oi.org_id AND p.product_id = oi.product_id
     JOIN public.categories AS c
       ON c.org_id = p.org_id AND c.category_id = p.category_id
     WHERE oi.org_id = $1 AND oi.order_id = ANY($2::text[])
     GROUP BY p.product_id, p.sku, p.name, c.name`,
    [options.orgId, orderIds],
  );

  const customerRows = await tx.query<CustomerRow>(
    `SELECT
       cu.customer_id,
       cu.name AS customer_name,
       cu.email,
       cu.city,
       COUNT(DISTINCT o.order_id)::int AS order_count,
       COALESCE(SUM(oi.quantity), 0)::int AS units_sold,
       COALESCE(SUM(oi.line_total), 0)::numeric(14, 2)::text AS total_spend_pkr
     FROM public.orders AS o
     JOIN public.customers AS cu
       ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
     JOIN public.order_items AS oi
       ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE o.org_id = $1 AND o.order_id = ANY($2::text[])
     GROUP BY cu.customer_id, cu.name, cu.email, cu.city`,
    [options.orgId, orderIds],
  );

  const totals = totalsRows[0];
  return {
    pageNumber: options.pageNumber,
    ordersRead: orderIds.length,
    nextCursor,
    hasMore,
    totals: {
      orderCount: totals?.order_count ?? 0,
      unitsSold: totals?.units_sold ?? 0,
      revenueCents: moneyToCents(totals?.revenue_pkr ?? "0.00"),
    },
    monthly: monthRows.map(
      (row): ReportPageMonth => ({
        month: row.month,
        orderCount: row.order_count,
        unitsSold: row.units_sold,
        revenueCents: moneyToCents(row.revenue_pkr),
      }),
    ),
    products: productRows.map(
      (row): ReportPageProduct => ({
        productId: row.product_id,
        sku: row.sku,
        productName: row.product_name,
        categoryName: row.category_name,
        unitsSold: row.units_sold,
        revenueCents: moneyToCents(row.revenue_pkr),
      }),
    ),
    customers: customerRows.map(
      (row): ReportPageCustomer => ({
        customerId: row.customer_id,
        customerName: row.customer_name,
        email: row.email,
        city: row.city,
        orderCount: row.order_count,
        unitsSold: row.units_sold,
        spendCents: moneyToCents(row.total_spend_pkr),
      }),
    ),
  };
}

interface MonthAccumulator {
  orderCount: number;
  unitsSold: number;
  revenueCents: number;
}

interface ProductAccumulator extends ProductRowCents {}

interface ProductRowCents {
  sku: string;
  productName: string;
  categoryName: string;
  unitsSold: number;
  revenueCents: number;
}

interface CustomerAccumulator {
  customerName: string;
  email: string;
  city: string;
  orderCount: number;
  unitsSold: number;
  spendCents: number;
}

function addMonth(
  months: Map<string, MonthAccumulator>,
  month: string,
  orderCount: number,
  unitsSold: number,
  revenueCents: number,
): void {
  const current = months.get(month) ?? { orderCount: 0, unitsSold: 0, revenueCents: 0 };
  current.orderCount += orderCount;
  current.unitsSold += unitsSold;
  current.revenueCents += revenueCents;
  months.set(month, current);
}

function addProduct(
  products: Map<string, ProductAccumulator>,
  product: ReportPageProduct,
): void {
  const current = products.get(product.productId) ?? {
    sku: product.sku,
    productName: product.productName,
    categoryName: product.categoryName,
    unitsSold: 0,
    revenueCents: 0,
  };
  current.unitsSold += product.unitsSold;
  current.revenueCents += product.revenueCents;
  products.set(product.productId, current);
}

function addCustomer(
  customers: Map<string, CustomerAccumulator>,
  customer: ReportPageCustomer,
): void {
  const current = customers.get(customer.customerId) ?? {
    customerName: customer.customerName,
    email: customer.email,
    city: customer.city,
    orderCount: 0,
    unitsSold: 0,
    spendCents: 0,
  };
  current.orderCount += customer.orderCount;
  current.unitsSold += customer.unitsSold;
  current.spendCents += customer.spendCents;
  customers.set(customer.customerId, current);
}

/**
 * Merges page aggregates into the small report stored in Neon and returned to
 * the model. Pages are disjoint (keyset pagination), so summing is exact.
 * Running this twice over the same pages returns the same report.
 */
export function combineReportPages(
  year: number,
  pages: readonly ReportPageAggregate[],
  generatedAt: string,
  range?: { from: string; to: string },
): SalesReportData {
  const months = new Map<string, MonthAccumulator>();
  const products = new Map<string, ProductAccumulator>();
  const customers = new Map<string, CustomerAccumulator>();
  let orderCount = 0;
  let unitsSold = 0;
  let revenueCents = 0;
  let ordersRead = 0;

  for (const page of pages) {
    orderCount += page.totals.orderCount;
    unitsSold += page.totals.unitsSold;
    revenueCents += page.totals.revenueCents;
    ordersRead += page.ordersRead;

    for (const month of page.monthly) {
      addMonth(months, month.month, month.orderCount, month.unitsSold, month.revenueCents);
    }
    for (const product of page.products) {
      addProduct(products, product);
    }
    for (const customer of page.customers) {
      addCustomer(customers, customer);
    }
  }

  const monthly: ReportMonth[] = Array.from(months.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, value]) => ({
      month,
      orderCount: value.orderCount,
      unitsSold: value.unitsSold,
      revenuePkr: centsToMoney(value.revenueCents),
    }));

  const topProducts: ReportProduct[] = Array.from(products.values())
    .sort(
      (a, b) =>
        b.revenueCents - a.revenueCents ||
        b.unitsSold - a.unitsSold ||
        a.sku.localeCompare(b.sku),
    )
    .slice(0, REPORT_TOP_PRODUCTS)
    .map((product) => ({
      sku: product.sku,
      productName: product.productName,
      categoryName: product.categoryName,
      unitsSold: product.unitsSold,
      revenuePkr: centsToMoney(product.revenueCents),
    }));

  const topCustomers: ReportCustomer[] = Array.from(customers.entries())
    .sort(
      ([aId, a], [bId, b]) =>
        b.spendCents - a.spendCents ||
        b.orderCount - a.orderCount ||
        aId.localeCompare(bId),
    )
    .slice(0, REPORT_TOP_CUSTOMERS)
    .map(([customerId, customer]) => ({
      customerId,
      customerName: customer.customerName,
      email: customer.email,
      city: customer.city,
      orderCount: customer.orderCount,
      unitsSold: customer.unitsSold,
      totalSpendPkr: centsToMoney(customer.spendCents),
    }));

  const totals = {
    orderCount,
    unitsSold,
    totalRevenuePkr: centsToMoney(revenueCents),
  };

  const bestProduct = topProducts[0];
  const bestCustomer = topCustomers[0];
  const resolvedRange = range ?? {
    from: reportDateRange(year).from,
    to: `${year.toString().padStart(4, "0")}-12-31`,
  };
  const rangeLabel =
    range && (range.from !== `${year.toString().padStart(4, "0")}-01-01` || range.to !== `${year.toString().padStart(4, "0")}-12-31`)
      ? `${resolvedRange.from} to ${resolvedRange.to}`
      : `${year}`;
  const summaryParts = [
    `${rangeLabel} sales report: ${orderCount} orders, ${unitsSold} units, ${totals.totalRevenuePkr} PKR revenue.`,
  ];
  if (bestProduct) {
    summaryParts.push(
      `Top product: ${bestProduct.productName} (${bestProduct.sku}) at ${bestProduct.revenuePkr} PKR.`,
    );
  }
  if (bestCustomer) {
    summaryParts.push(
      `Top customer: ${bestCustomer.customerName} at ${bestCustomer.totalSpendPkr} PKR.`,
    );
  }
  summaryParts.push(`${ordersRead} orders read in ${pages.length} page(s).`);

  return {
    year,
    generatedAt,
    range: resolvedRange,
    totals,
    monthly,
    topProducts,
    topCustomers,
    productCount: products.size,
    customerCount: customers.size,
    ordersRead,
    pagesRead: pages.length,
    summary: summaryParts.join(" "),
  };
}
