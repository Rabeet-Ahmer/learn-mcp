import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import {
  formatMonthlyPrice,
  getPlanDefinition,
  PLANS,
} from "../billing/plans.js";
import { getCompanyBillingState } from "../billing/store.js";
import { getCompanyUsageState } from "../durable-objects/client.js";
import { guardToolAccess } from "../security/guard.js";
import { requireTenantContext } from "../tenant/context.js";
import { PLAN_USAGE_URI, registerPlanUsageResource } from "../widgets/resources.js";
import { toToolError } from "./errors.js";

const getMyPlanOutputSchema = z.object({
  orgId: z.string(),
  planId: z.enum(["free", "pro", "team"]),
  planName: z.string(),
  monthlyPrice: z.string(),
  status: z.enum(["active", "trialing", "past_due", "canceled"]),
  month: z.string(),
  usedUnits: z.number().int().nonnegative(),
  monthlyLimit: z.number().int().positive(),
  remainingUnits: z.number().int().nonnegative(),
  canUpgrade: z.boolean(),
  availablePlans: z.array(
    z.object({
      id: z.enum(["free", "pro", "team"]),
      name: z.string(),
      monthlyPrice: z.string(),
      monthlyLimit: z.number().int().positive(),
    }),
  ),
  message: z.string(),
});

/**
 * Registers `get_my_plan`, showing the company's current plan, monthly usage
 * from its Durable Object (`org:<orgId>`), and an external Stripe Checkout
 * upgrade option (never a checkout form inside the widget or chat).
 */
export function registerGetMyPlanTool(server: McpServer): void {
  registerPlanUsageResource(server);
  registerAppTool(
    server,
    "get_my_plan",
    {
      title: "Get My Plan",
      description:
        "Show the signed-in company's current subscription plan, monthly usage counter, remaining units, and available upgrade tiers. Never blocked by the monthly usage limit.",
      inputSchema: z.object({}),
      outputSchema: getMyPlanOutputSchema,
      annotations: {
        title: "Get My Plan",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: PLAN_USAGE_URI,
        },
      },
    },
    async () => {
      const ctx = requireTenantContext();
      try {
        const denied = await guardToolAccess(ctx, {
          tool: "get_my_plan",
          scope: "mcp:read",
          rateLimit: "none",
        });
        if (denied) {
          return denied;
        }

        const billing = await getCompanyBillingState(env.AUTH_DB, ctx.orgId);
        const plan = getPlanDefinition(billing.planId);
        const usage = await getCompanyUsageState(ctx).getMonthlyUsage(
          plan.monthlyUnitLimit,
        );

        const availablePlans = (["free", "pro", "team"] as const).map((id) => ({
          id,
          name: PLANS[id].name,
          monthlyPrice: formatMonthlyPrice(PLANS[id].monthlyPriceCents),
          monthlyLimit: PLANS[id].monthlyUnitLimit,
        }));

        const monthlyPrice = formatMonthlyPrice(plan.monthlyPriceCents);
        const canUpgrade = ctx.role === "admin" && billing.planId !== "team";
        const message = [
          `Company ${ctx.orgId} is on the ${plan.name} plan (${monthlyPrice}, status: ${billing.status}).`,
          `Monthly usage (${usage.month}): ${usage.used}/${usage.limit} units used (${usage.remaining} remaining).`,
          canUpgrade
            ? "An owner or admin can call upgrade_plan to open Stripe Checkout outside the chat."
            : billing.planId === "team"
              ? "Your company is on the highest tier (Team)."
              : "Ask a company owner or admin to upgrade the plan if more capacity is needed.",
        ].join(" ");

        return {
          content: [{ type: "text", text: message }],
          structuredContent: {
            orgId: ctx.orgId,
            planId: billing.planId,
            planName: plan.name,
            monthlyPrice,
            status: billing.status,
            month: usage.month,
            usedUnits: usage.used,
            monthlyLimit: usage.limit,
            remainingUnits: usage.remaining,
            canUpgrade,
            availablePlans,
            message,
          },
        };
      } catch (error) {
        return toToolError(error, "Could not load your company's plan and usage.");
      }
    },
  );
}
