import type { CallToolResult } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { getCompanyUsageState } from "../durable-objects/client.js";
import { auditToolCall } from "../security/audit.js";
import type { TenantContext } from "../tenant/context.js";
import { toolError } from "../tools/errors.js";
import {
  BILLING_EXEMPT_TOOLS,
  getPlanDefinition,
  getToolUnitCost,
} from "./plans.js";
import { getCompanyBillingState } from "./store.js";

export interface PlanCheckOptions {
  tool: string;
  unitCost?: number;
}

/**
 * Checks the company's current plan and atomically consumes `unitCost` monthly
 * units from the company's Durable Object (`org:<orgId>`).
 *
 * Returns `null` when allowed, or a recoverable `CallToolResult` error with
 * clear upgrade guidance when the plan is inactive or the monthly limit is
 * exhausted.
 */
export async function checkCompanyPlanAndUsage(
  ctx: TenantContext,
  options: PlanCheckOptions,
): Promise<CallToolResult | null> {
  if (BILLING_EXEMPT_TOOLS.has(options.tool)) {
    return null;
  }

  const billing = await getCompanyBillingState(env.AUTH_DB, ctx.orgId);
  const plan = getPlanDefinition(billing.planId);

  if (billing.status === "canceled" || billing.status === "past_due") {
    auditToolCall({
      ctx,
      tool: options.tool,
      outcome: "denied",
      reason: `billing_status_${billing.status}`,
    });
    return toolError(
      `Company subscription is ${billing.status} on the ${plan.name} plan. An admin can call upgrade_plan (or get_my_plan) to restore active billing outside the chat.`,
    );
  }

  const unitCost = options.unitCost ?? getToolUnitCost(options.tool);
  if (unitCost <= 0) {
    return null;
  }

  const usage = await getCompanyUsageState(ctx).consumeMonthlyUnits(
    plan.monthlyUnitLimit,
    unitCost,
  );

  if (!usage.allowed) {
    auditToolCall({
      ctx,
      tool: options.tool,
      outcome: "rate_limited",
      reason: "monthly_plan_limit_reached",
    });
    const upgradeUrlHint = env.BETTER_AUTH_URL
      ? `${env.BETTER_AUTH_URL.replace(/\/+$/, "")}/billing/upgrade`
      : "upgrade_plan";
    return toolError(
      [
        `Monthly plan limit reached on ${plan.name} (${usage.used}/${usage.limit} units used in ${usage.month}; this action requires ${unitCost} unit(s), ${usage.remaining} remaining).`,
        `An owner or admin can upgrade to Pro ($29/month, 5,000 units) or Team ($99/month, 25,000 units) by calling upgrade_plan or get_my_plan (opens Stripe Checkout outside the chat: ${upgradeUrlHint}).`,
      ].join(" "),
    );
  }

  return null;
}

/**
 * Verifies at background-job run time (Queue consumer / Workflow step) that
 * the company's subscription has not been canceled since the job was queued.
 */
export async function checkBackgroundBillingEntitlement(
  authDb: D1Database,
  orgId: string,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const billing = await getCompanyBillingState(authDb, orgId);
  if (billing.status === "canceled") {
    return {
      ok: false,
      reason:
        "The company's subscription was canceled while this job was queued; stopping work at the run-time entitlement check.",
    };
  }
  if (billing.status === "past_due") {
    return {
      ok: false,
      reason:
        "The company's subscription is past due; stopping queued work until billing is restored.",
    };
  }
  return { ok: true };
}
