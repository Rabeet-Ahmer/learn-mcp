import type { TenantEnvelope } from "../tenant/helpers.js";

/**
 * Event type the Workflow waits for before publishing a report.
 * The same string is sent by `approve_report` and read by `step.waitForEvent`.
 */
export const SALES_REPORT_APPROVAL_EVENT = "sales-report-approval";

/**
 * Event type the Workflow waits for when a report covers more than a year of
 * orders. Sent by `tasks/update` and read by `step.waitForEvent`.
 */
export const SALES_REPORT_CONFIRMATION_EVENT = "sales-report-confirmation";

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

/** How long a multi-year report waits for user confirmation before it is cancelled. */
export const REPORT_CONFIRMATION_TIMEOUT = "7 days";

/** Reports spanning more than one calendar year (366 days) require confirmation. */
export const LARGE_REPORT_MAX_DAYS = 366;

/** Default task retention TTL in milliseconds (7 days). */
export const TASK_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Default client polling interval hint in milliseconds. */
export const TASK_POLL_INTERVAL_MS = 2000;

/** How many ranked rows the saved report and status tool return. */
export const REPORT_TOP_PRODUCTS = 20;
export const REPORT_TOP_CUSTOMERS = 20;

/** The current year is the default because the demo data is in the current year. */
export function defaultReportYear(now = new Date()): number {
  return now.getUTCFullYear();
}

export interface ResolvedReportRange {
  year: number;
  fromDate: string;
  toDate: string;
  toExclusive: string;
  spanDays: number;
  requiresConfirmation: boolean;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseUtcDate(value: string, label: string): Date {
  if (!ISO_DATE_RE.test(value)) {
    throw new Error(`${label} must be an ISO date in YYYY-MM-DD format.`);
  }
  const date = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new Error(`${label} ("${value}") is not a valid calendar date.`);
  }
  return date;
}

/**
 * Resolves either an explicit `fromDate`/`toDate` range or a calendar `year`
 * into an inclusive `[fromDate, toDate]` window, an exclusive upper bound
 * `toExclusive`, and whether the span exceeds one year (`> 366` days).
 */
export function resolveReportRange(
  input: { year?: number; fromDate?: string; toDate?: string },
  now = new Date(),
): ResolvedReportRange {
  if (input.fromDate || input.toDate) {
    const yearFallback = input.year ?? defaultReportYear(now);
    const fromDate = input.fromDate ?? `${yearFallback.toString().padStart(4, "0")}-01-01`;
    const toDate = input.toDate ?? `${yearFallback.toString().padStart(4, "0")}-12-31`;
    const start = parseUtcDate(fromDate, "fromDate");
    const end = parseUtcDate(toDate, "toDate");
    if (end.getTime() < start.getTime()) {
      throw new Error("toDate must be on or after fromDate.");
    }
    const spanDays = Math.floor((end.getTime() - start.getTime()) / 86_400_000) + 1;
    const nextDay = new Date(end.getTime() + 86_400_000);
    return {
      year: start.getUTCFullYear(),
      fromDate,
      toDate,
      toExclusive: nextDay.toISOString().slice(0, 10),
      spanDays,
      requiresConfirmation: spanDays > LARGE_REPORT_MAX_DAYS,
    };
  }

  const year = input.year ?? defaultReportYear(now);
  const fromDate = `${year.toString().padStart(4, "0")}-01-01`;
  const toDate = `${year.toString().padStart(4, "0")}-12-31`;
  const toExclusive = `${(year + 1).toString().padStart(4, "0")}-01-01`;
  const start = parseUtcDate(fromDate, "fromDate");
  const end = parseUtcDate(toDate, "toDate");
  const spanDays = Math.floor((end.getTime() - start.getTime()) / 86_400_000) + 1;

  return {
    year,
    fromDate,
    toDate,
    toExclusive,
    spanDays,
    requiresConfirmation: false,
  };
}

export interface SalesReportWorkflowParams {
  /** Step 7 tenant envelope: the only source of company and user identity. */
  envelope: TenantEnvelope;
  reportId: string;
  year: number;
  fromDate?: string;
  toDate?: string;
  spanDays?: number;
  /**
   * Step 13 fallback tools require a separate admin `approve_report` call;
   * step 14 `generate_sales_report` MCP tasks auto-publish after completion
   * (still re-checking the starter's membership right before publishing).
   */
  requireApproval?: boolean;
}

export type TaskInputRequests = Record<
  string,
  {
    method: "elicitation/create";
    params: {
      mode: "form";
      message: string;
      requestedSchema: {
        type: "object";
        properties: {
          confirm: {
            type: "boolean";
            title: string;
            description: string;
          };
        };
        required: ["confirm"];
      };
    };
  }
>;

export interface SalesReportConfirmationPayload {
  reportId: string;
  orgId: string;
  respondedByUserId: string;
  action: "accept" | "decline" | "cancel";
  confirm: boolean;
  respondedAt: string;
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

/** The stored status row `get_report_status`, `tasks/get`, and the Workflow all read. */
export interface ReportStatusRecord {
  orgId: string;
  reportId: string;
  createdByUserId: string;
  year: number;
  fromDate: string | null;
  toDate: string | null;
  spanDays: number | null;
  estimatedOrders: number | null;
  inputRequests: TaskInputRequests | null;
  status: SalesReportStatus;
  currentStep: string;
  progressOrdersRead: number;
  progressPagesRead: number;
  approvedByUserId: string | null;
  approvedAt: string | null;
  refusalReason: string | null;
  errorMessage: string | null;
  cancelledByUserId: string | null;
  cancelledAt: string | null;
  cancellationReason: string | null;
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
  | "input_required"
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

/** The small, model-friendly report saved in Neon and returned by `get_report_status` and `tasks/get`. */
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
    }
  | {
      status: "cancelled";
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
