export type PlanId = "free" | "pro" | "team";
export type SubscriptionStatus = "active" | "trialing" | "past_due" | "canceled";

export interface PlanDefinition {
  id: PlanId;
  name: string;
  description: string;
  monthlyPriceCents: number;
  monthlyUnitLimit: number;
  maxBulkImportRows: number;
  allowYearReports: boolean;
  features: string[];
}

export const PLANS: Record<PlanId, PlanDefinition> = {
  free: {
    id: "free",
    name: "Free",
    description: "Starter tier for small Stockroom teams evaluating MCP sales workflows.",
    monthlyPriceCents: 0,
    monthlyUnitLimit: 100,
    maxBulkImportRows: 50,
    allowYearReports: true,
    features: [
      "100 monthly tool units",
      "Up to 50 rows per bulk CSV import",
      "Standard sales KPIs, orders & draft orders",
      "Community support",
    ],
  },
  pro: {
    id: "pro",
    name: "Pro",
    description: "Production tier for growing distributors running daily analytics and imports.",
    monthlyPriceCents: 2900,
    monthlyUnitLimit: 5000,
    maxBulkImportRows: 250,
    allowYearReports: true,
    features: [
      "5,000 monthly tool units",
      "Up to 250 rows per bulk CSV import",
      "Full sales dashboard & durable reports",
      "Email support",
    ],
  },
  team: {
    id: "team",
    name: "Team",
    description: "High-volume tier for multi-user sales teams, bulk imports, and enterprise SSO.",
    monthlyPriceCents: 9900,
    monthlyUnitLimit: 25000,
    maxBulkImportRows: 500,
    allowYearReports: true,
    features: [
      "25,000 monthly tool units",
      "Up to 500 rows per bulk CSV import",
      "Priority durable workflows & event webhooks",
      "Dedicated onboarding",
    ],
  },
};

export function isPlanId(value: unknown): value is PlanId {
  return value === "free" || value === "pro" || value === "team";
}

export function getPlanDefinition(planId: PlanId): PlanDefinition {
  return PLANS[planId];
}

export function formatMonthlyPrice(cents: number): string {
  if (cents <= 0) return "$0/month";
  const dollars = (cents / 100).toFixed(cents % 100 === 0 ? 0 : 2);
  return `$${dollars}/month`;
}

/**
 * Tools that never consume monthly units and are never blocked when a company
 * hits its monthly usage limit, so users can always inspect their plan or
 * start an upgrade.
 */
export const BILLING_EXEMPT_TOOLS = new Set(["get_my_plan", "upgrade_plan"]);

/**
 * Computes the monthly unit cost for a tool invocation.
 * Standard tools cost 1 unit; heavy background jobs cost more proportionally
 * to their Cloudflare Workflow / Queue / Neon compute footprint.
 */
export function getToolUnitCost(
  toolName: string,
  options?: { spanDays?: number; importRows?: number },
): number {
  if (BILLING_EXEMPT_TOOLS.has(toolName)) {
    return 0;
  }
  if (toolName === "generate_sales_report" || toolName === "start_sales_report") {
    const spanDays = options?.spanDays ?? 30;
    if (spanDays >= 360) {
      return 25;
    }
    return 10;
  }
  if (toolName === "bulk_import_orders") {
    const rows = options?.importRows ?? 10;
    return Math.max(5, Math.ceil(rows / 10));
  }
  return 1;
}

/**
 * Returns true when an action consumes a large share of the company's monthly
 * plan limit (>= 10% of the monthly limit or >= 20 units), requiring explicit
 * form-mode cost confirmation before execution.
 */
export function requiresCostConfirmation(unitCost: number, monthlyLimit: number): boolean {
  if (unitCost <= 0) return false;
  if (unitCost >= 20) return true;
  return unitCost / Math.max(1, monthlyLimit) >= 0.1;
}

export function resolveStripePriceId(
  planId: "pro" | "team",
  env: { STRIPE_PRICE_PRO?: string; STRIPE_PRICE_TEAM?: string },
): string | null {
  const raw = planId === "pro" ? env.STRIPE_PRICE_PRO : env.STRIPE_PRICE_TEAM;
  const trimmed = raw?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

export function resolvePlanFromStripePriceId(
  priceId: string | null | undefined,
  env: { STRIPE_PRICE_PRO?: string; STRIPE_PRICE_TEAM?: string },
): PlanId | null {
  if (!priceId) return null;
  if (env.STRIPE_PRICE_PRO && priceId === env.STRIPE_PRICE_PRO.trim()) return "pro";
  if (env.STRIPE_PRICE_TEAM && priceId === env.STRIPE_PRICE_TEAM.trim()) return "team";
  return null;
}
