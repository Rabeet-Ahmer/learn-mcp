import type { CallToolResult, McpServer, ServerContext } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import {
  formatMonthlyPrice,
  getPlanDefinition,
  resolveStripePriceId,
} from "../billing/plans.js";
import { recordCheckoutSession } from "../billing/store.js";
import { createStripeCheckoutSession } from "../billing/stripe.js";
import { auditToolCall } from "../security/audit.js";
import {
  clientSupportsElicitation,
  hashToolArgs,
  resolveConfirmationHmacSecret,
  sealConfirmationState,
} from "../security/confirmation.js";
import { guardToolAccess } from "../security/guard.js";
import { requireTenantContext, type TenantContext } from "../tenant/context.js";
import { toolError, toToolError } from "./errors.js";

const upgradePlanInputSchema = z.object({
  planId: z
    .enum(["pro", "team"])
    .describe("Target paid plan to upgrade to: 'pro' ($29/month) or 'team' ($99/month)."),
});

const upgradePlanOutputSchema = z.object({
  status: z.enum(["input_required", "checkout_link_ready"]),
  orgId: z.string(),
  planId: z.enum(["pro", "team"]),
  sessionId: z.string(),
  upgradeUrl: z.string().url(),
  requestState: z.string().optional(),
  message: z.string(),
});

export interface UpgradePlanDeps {
  fetchImpl?: typeof fetch;
  origin?: string;
}

/**
 * Core handler for `upgrade_plan`, exported for direct unit/attack testing as
 * well as MCP tool registration.
 *
 * Security invariants:
 * - Only company owners/admins (`role === "admin"`, `mcp:admin`) may upgrade.
 * - Creates the Stripe Checkout session on the server for `ctx.orgId` and
 *   records `sessionId -> orgId` in D1 & Neon so webhooks never rely on metadata.
 * - Returns `input_required` with URL-mode elicitation (never a card form),
 *   or a plain external checkout link fallback when elicitation is unavailable.
 */
export async function handleUpgradePlan(params: {
  server: McpServer;
  extra?: ServerContext;
  ctx: TenantContext;
  planId: "pro" | "team";
  deps?: UpgradePlanDeps;
}): Promise<CallToolResult> {
  const { server, extra, ctx, planId, deps } = params;

  const denied = await guardToolAccess(ctx, {
    tool: "upgrade_plan",
    scope: "mcp:admin",
    adminOnly: true,
    rateLimit: "write",
  });
  if (denied) {
    return denied;
  }

  const secretKey = env.STRIPE_SECRET_KEY?.trim() ?? "";
  if (!secretKey) {
    return toolError(
      "Stripe test mode is not configured (STRIPE_SECRET_KEY is missing). Set it via `wrangler secret put STRIPE_SECRET_KEY` or `.dev.vars`.",
    );
  }

  const priceId = resolveStripePriceId(planId, env);
  if (!priceId) {
    return toolError(
      `Stripe price ID for plan '${planId}' is not configured (STRIPE_PRICE_${planId.toUpperCase()}).`,
    );
  }

  const baseOrigin = (
    deps?.origin ??
    ctx.origin ??
    env.BETTER_AUTH_URL ??
    "https://learn-mcp-step-20.rabeetdev.workers.dev"
  ).replace(/\/+$/, "");

  const session = await createStripeCheckoutSession({
    secretKey,
    priceId,
    orgId: ctx.orgId,
    planId,
    successUrl: `${baseOrigin}/billing/success?session_id={CHECKOUT_SESSION_ID}`,
    cancelUrl: `${baseOrigin}/billing/cancel`,
    fetchImpl: deps?.fetchImpl,
  });

  const hasNeon = Boolean(
    env.HYPERDRIVE?.connectionString?.trim() || env.DATABASE_URL?.trim(),
  );
  await recordCheckoutSession(env.AUTH_DB, {
    sessionId: session.id,
    orgId: ctx.orgId,
    planId,
    createdByUserId: ctx.userId,
    checkoutUrl: session.url,
    syncNeon: hasNeon,
  });

  const plan = getPlanDefinition(planId);
  const priceLabel = formatMonthlyPrice(plan.monthlyPriceCents);
  const requestState = await sealConfirmationState(resolveConfirmationHmacSecret(), {
    orgId: ctx.orgId,
    userId: ctx.userId,
    tool: "upgrade_plan",
    argsHash: await hashToolArgs({ planId, sessionId: session.id }),
    expectedPhrase: "STRIPE_CHECKOUT",
  });

  auditToolCall({
    ctx,
    tool: "upgrade_plan",
    outcome: "allowed",
    reason: `checkout_session_created:${planId}`,
  });

  const promptMessage = `Open Stripe Checkout to upgrade company ${ctx.orgId} to ${plan.name} (${priceLabel}). Your plan only changes after Stripe's verified webhook confirms payment.`;

  if (clientSupportsElicitation(server, extra)) {
    return {
      isError: false,
      content: [
        {
          type: "text",
          text: `${promptMessage}\nCheckout URL: ${session.url}`,
        },
      ],
      _meta: {
        "io.modelcontextprotocol/input_required": {
          mode: "url",
          url: session.url,
          elicitationId: session.id,
          message: promptMessage,
          requestState,
        },
      },
      structuredContent: {
        status: "input_required",
        orgId: ctx.orgId,
        planId,
        sessionId: session.id,
        upgradeUrl: session.url,
        requestState,
        message: promptMessage,
      },
    };
  }

  return {
    isError: false,
    content: [
      {
        type: "text",
        text: `${promptMessage}\n\nOpen this Stripe Checkout link in your browser:\n${session.url}`,
      },
    ],
    structuredContent: {
      status: "checkout_link_ready",
      orgId: ctx.orgId,
      planId,
      sessionId: session.id,
      upgradeUrl: session.url,
      message: promptMessage,
    },
  };
}

/** Registers the admin-only `upgrade_plan` tool. */
export function registerUpgradePlanTool(server: McpServer): void {
  server.registerTool(
    "upgrade_plan",
    {
      title: "Upgrade Plan",
      description:
        "Start a Stripe Checkout session (test mode) to upgrade the signed-in company to Pro or Team. Only company owners or admins may call this tool. Opens Stripe Checkout via URL-mode elicitation (or returns the external link fallback); never collects card details in chat.",
      inputSchema: upgradePlanInputSchema,
      outputSchema: upgradePlanOutputSchema,
      annotations: {
        title: "Upgrade Plan",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ planId }, extra) => {
      const ctx = requireTenantContext();
      try {
        return await handleUpgradePlan({ server, extra, ctx, planId });
      } catch (error) {
        return toToolError(error, "Could not create a Stripe Checkout session.");
      }
    },
  );
}
