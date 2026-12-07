import type { TenantEnvelope } from "../tenant/helpers.js";

/**
 * Event type the Workflow waits for before publishing a report.
 * The same string is sent by `approve_report` and read by `step.waitForEvent`.
 */
export const SALES_REPORT_APPROVAL_EVENT = "sales-report-approval";

/** One Workflow step reads at most this many orders, so step results stay well below 1 MiB. */
export const REPORT_PAGE_SIZE = 200;

/**
 * Safety ceiling for a single report. A year with more than 100,000 orders should
 * be split into smaller reports (for example by quarter) instead of filling the
 * Workflow's memory and step history.
 */
export const MAX_REPORT_PAGES = 500;

/** How long a report waits for a manager before it is refused. */
export const REPORT_APPROVAL_TIMEOUT = "7 days";

/** How many ranked rows the saved report and status tool return. */
export const REPORT_TOP_PRODUCTS = 20;
export const REPORT_TOP_CUSTOMERS = 20;

/** The current year is the default because the demo data is in the current year. */
export function defaultReportYear(now = new Date()): number {
  return now.getUTCFullYear();
}

export interface SalesReportWorkflowParams {
  /** Step 7 tenant envelope: the only source of company and user identity. */
  envelope: TenantEnvelope;
  reportId: string;
  year: number;
}

/** One page of orders, already aggregated inside Postgres so the step result stays small. */
export interface ReportPageTotals {
  orderCount: number;
  unitsSold: number;
  revenueCents: number;
}

export interface ReportPageMonth {
  month: string;
  orderCount: number;
  unitsSold: number;
  revenueCents: number;
}

export interface ReportPageProduct {
  productId: string;
  sku: string;
  productName: string;
  categoryName: string;
  unitsSold: number;
  revenueCents: number;
}

export interface ReportPageCustomer {
  customerId: string;
  customerName: string;
  email: string;
  city: string;
  orderCount: number;
  unitsSold: number;
  spendCents: number;
}

/**
 * The value a single Workflow page step returns and saves. Amounts are integer
 * paisa so adding pages together never drifts the way repeated float maths can.
 */
export interface ReportPageAggregate {
  pageNumber: number;
  ordersRead: number;
  nextCursor: string | null;
  hasMore: boolean;
  totals: ReportPageTotals;
  monthly: ReportPageMonth[];
  products: ReportPageProduct[];
  customers: ReportPageCustomer[];
}

/** The stored status row `get_report_status` and the Workflow both read. */
export interface ReportStatusRecord {
  orgId: string;
  reportId: string;
  createdByUserId: string;
  year: number;
  status: SalesReportStatus;
  currentStep: string;
  progressOrdersRead: number;
  progressPagesRead: number;
  approvedByUserId: string | null;
  approvedAt: string | null;
  refusalReason: string | null;
  errorMessage: string | null;
  summary: string | null;
  report: SalesReportData | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
  publishedAt: string | null;
}

export interface SalesReportApprovalPayload {
  reportId: string;
  orgId: string;
  approvedByUserId: string;
  approvedAt: string;
}

export type SalesReportStatus =
  | "queued"
  | "running"
  | "waiting_for_approval"
  | "publishing"
  | "completed"
  | "refused"
  | "failed"
  | "cancelled";

export interface ReportTotals {
  orderCount: number;
  unitsSold: number;
  totalRevenuePkr: string;
}

export interface ReportMonth {
  month: string;
  orderCount: number;
  unitsSold: number;
  revenuePkr: string;
}

export interface ReportProduct {
  sku: string;
  productName: string;
  categoryName: string;
  unitsSold: number;
  revenuePkr: string;
}

export interface ReportCustomer {
  customerId: string;
  customerName: string;
  email: string;
  city: string;
  orderCount: number;
  unitsSold: number;
  totalSpendPkr: string;
}

/** The small, model-friendly report saved in Neon and returned by `get_report_status`. */
export interface SalesReportData {
  year: number;
  generatedAt: string;
  range: { from: string; to: string };
  totals: ReportTotals;
  monthly: ReportMonth[];
  topProducts: ReportProduct[];
  topCustomers: ReportCustomer[];
  productCount: number;
  customerCount: number;
  ordersRead: number;
  pagesRead: number;
  summary: string;
}

export type SalesReportRunResult =
  | {
      status: "completed";
      reportId: string;
      year: number;
      summary: string;
      totals: ReportTotals;
      publishedAt: string;
    }
  | {
      status: "refused";
      reportId: string;
      year: number;
      reason: string;
    };

/** Converts a Postgres numeric string to integer paisa so sums never drift. */
export function moneyToCents(value: string | number): number {
  const amount = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(amount)) {
    return 0;
  }
  return Math.round(amount * 100);
}

/** Formats integer paisa as a two-decimal PKR string. */
export function centsToMoney(cents: number): string {
  return (cents / 100).toFixed(2);
}
