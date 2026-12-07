import { Client } from "pg";
import { resolveTenantDatabaseRoute } from "../db/router.js";
import {
  isPlanId,
  resolvePlanFromStripePriceId,
  type PlanId,
  type SubscriptionStatus,
} from "./plans.js";
import type { StripeWebhookEvent } from "./stripe.js";

export interface CompanyBillingState {
  orgId: string;
  planId: PlanId;
  status: SubscriptionStatus;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  lastEventCreatedAt: number;
  updatedAt: string;
}

export interface RecordCheckoutSessionParams {
  sessionId: string;
  orgId: string;
  planId: "pro" | "team";
  createdByUserId: string;
  checkoutUrl: string;
  syncNeon?: boolean;
}

export type WebhookProcessResult =
  | {
      ok: true;
      status: "applied" | "duplicate" | "stale_ignored" | "ignored_event_type";
      orgId?: string;
      planId?: PlanId;
      planStatus?: SubscriptionStatus;
      reason: string;
    }
  | {
      ok: false;
      status: 400 | 404;
      reason: string;
    };

function normalizeSubscriptionStatus(raw: unknown): SubscriptionStatus {
  if (raw === "trialing" || raw === "past_due" || raw === "canceled" || raw === "active") {
    return raw;
  }
  return "active";
}

/**
 * Reads the company's current billing plan and subscription status from D1.
 * Defaults to `free` / `active` when no billing record has been written yet.
 */
export async function getCompanyBillingState(
  authDb: D1Database,
  orgId: string,
): Promise<CompanyBillingState> {
  const row = await authDb
    .prepare(
      `SELECT org_id, plan_id, status, stripe_customer_id, stripe_subscription_id,
              last_event_created_at, updated_at
       FROM company_billing_state
       WHERE org_id = ?
       LIMIT 1`,
    )
    .bind(orgId)
    .first<{
      org_id: string;
      plan_id: string;
      status: string;
      stripe_customer_id: string | null;
      stripe_subscription_id: string | null;
      last_event_created_at: number;
      updated_at: string;
    }>();

  if (!row) {
    return {
      orgId,
      planId: "free",
      status: "active",
      stripeCustomerId: null,
      stripeSubscriptionId: null,
      lastEventCreatedAt: 0,
      updatedAt: new Date(0).toISOString(),
    };
  }

  return {
    orgId: row.org_id,
    planId: isPlanId(row.plan_id) ? row.plan_id : "free",
    status: normalizeSubscriptionStatus(row.status),
    stripeCustomerId: row.stripe_customer_id,
    stripeSubscriptionId: row.stripe_subscription_id,
    lastEventCreatedAt: Number(row.last_event_created_at ?? 0),
    updatedAt: row.updated_at,
  };
}

/**
 * Records a newly created Stripe Checkout session against the signed-in company
 * in D1 (and in Neon under `app.tenant_id` when a Postgres route is active).
 */
export async function recordCheckoutSession(
  authDb: D1Database,
  params: RecordCheckoutSessionParams,
): Promise<void> {
  const now = new Date().toISOString();
  await authDb
    .prepare(
      `INSERT INTO stripe_session_org_index (
         session_id, org_id, plan_id, created_by_user_id, created_at
       ) VALUES (?, ?, ?, ?, ?)`,
    )
    .bind(params.sessionId, params.orgId, params.planId, params.createdByUserId, now)
    .run();

  if (params.syncNeon) {
    await withTenantBillingPg(authDb, params.orgId, async (client) => {
      await client.query(
        `INSERT INTO public.stripe_checkout_sessions (
           session_id, org_id, plan_id, created_by_user_id, status, checkout_url
         ) VALUES ($1, $2, $3, $4, 'open', $5)
         ON CONFLICT (session_id) DO NOTHING`,
        [
          params.sessionId,
          params.orgId,
          params.planId,
          params.createdByUserId,
          params.checkoutUrl,
        ],
      );
    });
  }
}

async function withTenantBillingPg(
  authDb: D1Database,
  orgId: string,
  fn: (client: Client) => Promise<void>,
): Promise<void> {
  const tenantRow = await authDb
    .prepare("SELECT tier, db_binding_name FROM tenants WHERE org_id = ? LIMIT 1")
    .bind(orgId)
    .first<{ tier: string | null; db_binding_name: string | null }>();

  const tier = tenantRow?.tier === "enterprise" ? "enterprise" : "shared";
  const dbBindingName =
    tenantRow?.db_binding_name === "HYPERDRIVE_ENTERPRISE" && tier === "enterprise"
      ? "HYPERDRIVE_ENTERPRISE"
      : "HYPERDRIVE";

  const route = resolveTenantDatabaseRoute({ orgId, tier, dbBindingName });
  const client = new Client({ connectionString: route.connectionString });
  try {
    await client.connect();
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    await fn(client);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end().catch(() => {});
  }
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function extractSubscriptionPriceId(obj: Record<string, unknown>): string | null {
  const items = obj.items as { data?: Array<{ price?: { id?: string } }> } | undefined;
  const priceId = items?.data?.[0]?.price?.id;
  return asString(priceId);
}

/**
 * Processes a verified Stripe webhook event:
 * 1. Deduplicates by `event.id` (process each Stripe event at most once).
 * 2. Resolves `orgId` exclusively from server-recorded session/customer rows,
 *    NEVER from Stripe `metadata` or `client_reference_id`.
 * 3. Ignores events older than `lastEventCreatedAt` so out-of-order delivery
 *    cannot undo a newer plan change.
 * 4. Updates D1 (`company_billing_state`) and optionally Neon (`company_subscriptions`).
 */
export async function processStripeWebhookEvent(
  authDb: D1Database,
  event: StripeWebhookEvent,
  options?: {
    priceEnv?: { STRIPE_PRICE_PRO?: string; STRIPE_PRICE_TEAM?: string };
    syncNeon?: boolean;
  },
): Promise<WebhookProcessResult> {
  const eventId = asString(event.id);
  const eventType = asString(event.type);
  const eventCreated = typeof event.created === "number" ? Math.floor(event.created) : 0;

  if (!eventId || !eventType) {
    return { ok: false, status: 400, reason: "Stripe event is missing id or type." };
  }

  // 1. Idempotency check: process each Stripe event once.
  const existingEvent = await authDb
    .prepare("SELECT org_id FROM stripe_processed_events WHERE event_id = ? LIMIT 1")
    .bind(eventId)
    .first<{ org_id: string }>();

  if (existingEvent) {
    return {
      ok: true,
      status: "duplicate",
      orgId: existingEvent.org_id,
      reason: `Stripe event ${eventId} was already processed.`,
    };
  }

  const obj = event.data?.object ?? {};
  const nowIso = new Date().toISOString();
  let orgId: string | null = null;
  let targetPlanId: PlanId | null = null;
  let targetStatus: SubscriptionStatus | null = null;
  let stripeCustomerId: string | null = null;
  let stripeSubscriptionId: string | null = null;
  let completedSessionId: string | null = null;

  if (eventType === "checkout.session.completed") {
    const sessionId = asString(obj.id);
    if (!sessionId) {
      return { ok: false, status: 400, reason: "checkout.session.completed missing session id." };
    }

    // Authoritative lookup: ONLY from our server-recorded session table, never metadata.
    const sessionRow = await authDb
      .prepare(
        "SELECT org_id, plan_id FROM stripe_session_org_index WHERE session_id = ? LIMIT 1",
      )
      .bind(sessionId)
      .first<{ org_id: string; plan_id: string }>();

    if (!sessionRow) {
      return {
        ok: false,
        status: 404,
        reason: `Checkout session ${sessionId} is not registered to any company on this server.`,
      };
    }

    orgId = sessionRow.org_id;
    targetPlanId = isPlanId(sessionRow.plan_id) ? sessionRow.plan_id : "free";
    targetStatus = "active";
    stripeCustomerId = asString(obj.customer);
    stripeSubscriptionId = asString(obj.subscription);
    completedSessionId = sessionId;
  } else if (
    eventType === "customer.subscription.updated" ||
    eventType === "customer.subscription.deleted"
  ) {
    const subId = asString(obj.id);
    const custId = asString(obj.customer);

    const customerRow = custId
      ? await authDb
          .prepare(
            "SELECT org_id, stripe_subscription_id FROM stripe_customer_org_index WHERE stripe_customer_id = ? LIMIT 1",
          )
          .bind(custId)
          .first<{ org_id: string; stripe_subscription_id: string | null }>()
      : null;

    const subRow =
      !customerRow && subId
        ? await authDb
            .prepare(
              "SELECT org_id, stripe_customer_id FROM company_billing_state WHERE stripe_subscription_id = ? LIMIT 1",
            )
            .bind(subId)
            .first<{ org_id: string; stripe_customer_id: string | null }>()
        : null;

    orgId = customerRow?.org_id ?? subRow?.org_id ?? null;
    if (!orgId) {
      return {
        ok: false,
        status: 404,
        reason: "Stripe subscription event does not match any known company.",
      };
    }

    stripeCustomerId = custId ?? subRow?.stripe_customer_id ?? null;
    stripeSubscriptionId = subId ?? customerRow?.stripe_subscription_id ?? null;

    if (eventType === "customer.subscription.deleted") {
      targetPlanId = "free";
      targetStatus = "canceled";
    } else {
      const priceId = extractSubscriptionPriceId(obj);
      const mappedPlan = options?.priceEnv
        ? resolvePlanFromStripePriceId(priceId, options.priceEnv)
        : null;
      const stripeStatus = asString(obj.status);
      targetStatus =
        stripeStatus === "canceled" || stripeStatus === "unpaid"
          ? "canceled"
          : stripeStatus === "past_due"
            ? "past_due"
            : stripeStatus === "trialing"
              ? "trialing"
              : "active";
      targetPlanId = targetStatus === "canceled" ? "free" : mappedPlan;
    }
  } else if (eventType === "invoice.payment_failed" || eventType === "invoice.paid") {
    const custId = asString(obj.customer);
    const subId = asString(obj.subscription);
    const customerRow = custId
      ? await authDb
          .prepare(
            "SELECT org_id FROM stripe_customer_org_index WHERE stripe_customer_id = ? LIMIT 1",
          )
          .bind(custId)
          .first<{ org_id: string }>()
      : null;

    orgId = customerRow?.org_id ?? null;
    if (!orgId && subId) {
      const subRow = await authDb
        .prepare(
          "SELECT org_id FROM company_billing_state WHERE stripe_subscription_id = ? LIMIT 1",
        )
        .bind(subId)
        .first<{ org_id: string }>();
      orgId = subRow?.org_id ?? null;
    }

    if (!orgId) {
      return {
        ok: false,
        status: 404,
        reason: "Stripe invoice event does not match any known company.",
      };
    }

    stripeCustomerId = custId;
    stripeSubscriptionId = subId;
    targetStatus = eventType === "invoice.payment_failed" ? "past_due" : "active";
  } else {
    return {
      ok: true,
      status: "ignored_event_type",
      reason: `Event type ${eventType} does not alter billing state.`,
    };
  }

  const current = await getCompanyBillingState(authDb, orgId);

  // 2. Out-of-order / stale event protection.
  if (eventCreated > 0 && eventCreated < current.lastEventCreatedAt) {
    await authDb
      .prepare(
        `INSERT OR IGNORE INTO stripe_processed_events (
           event_id, org_id, event_type, stripe_created_at, processed_at
         ) VALUES (?, ?, ?, ?, ?)`,
      )
      .bind(eventId, orgId, eventType, eventCreated, nowIso)
      .run();

    return {
      ok: true,
      status: "stale_ignored",
      orgId,
      planId: current.planId,
      planStatus: current.status,
      reason: `Ignored stale Stripe event (${eventCreated} < ${current.lastEventCreatedAt}).`,
    };
  }

  const nextPlanId = targetPlanId ?? current.planId;
  const nextStatus = targetStatus ?? current.status;
  const nextCustomerId = stripeCustomerId ?? current.stripeCustomerId;
  const nextSubscriptionId = stripeSubscriptionId ?? current.stripeSubscriptionId;
  const nextLastEventCreatedAt = Math.max(current.lastEventCreatedAt, eventCreated);

  await authDb
    .prepare(
      `INSERT INTO company_billing_state (
         org_id, plan_id, status, stripe_customer_id, stripe_subscription_id,
         last_event_created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (org_id) DO UPDATE SET
         plan_id = excluded.plan_id,
         status = excluded.status,
         stripe_customer_id = COALESCE(excluded.stripe_customer_id, company_billing_state.stripe_customer_id),
         stripe_subscription_id = COALESCE(excluded.stripe_subscription_id, company_billing_state.stripe_subscription_id),
         last_event_created_at = excluded.last_event_created_at,
         updated_at = excluded.updated_at`,
    )
    .bind(
      orgId,
      nextPlanId,
      nextStatus,
      nextCustomerId,
      nextSubscriptionId,
      nextLastEventCreatedAt,
      nowIso,
    )
    .run();

  if (nextCustomerId) {
    await authDb
      .prepare(
        `INSERT INTO stripe_customer_org_index (
           stripe_customer_id, org_id, stripe_subscription_id, updated_at
         ) VALUES (?, ?, ?, ?)
         ON CONFLICT (stripe_customer_id) DO UPDATE SET
           org_id = excluded.org_id,
           stripe_subscription_id = COALESCE(excluded.stripe_subscription_id, stripe_customer_org_index.stripe_subscription_id),
           updated_at = excluded.updated_at`,
      )
      .bind(nextCustomerId, orgId, nextSubscriptionId, nowIso)
      .run();
  }

  await authDb
    .prepare(
      `INSERT OR IGNORE INTO stripe_processed_events (
         event_id, org_id, event_type, stripe_created_at, processed_at
       ) VALUES (?, ?, ?, ?, ?)`,
    )
    .bind(eventId, orgId, eventType, eventCreated, nowIso)
    .run();

  if (options?.syncNeon) {
    await withTenantBillingPg(authDb, orgId, async (client) => {
      await client.query(
        `INSERT INTO public.company_subscriptions (
           org_id, plan_id, status, stripe_customer_id, stripe_subscription_id,
           last_event_created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, now())
         ON CONFLICT (org_id) DO UPDATE SET
           plan_id = EXCLUDED.plan_id,
           status = EXCLUDED.status,
           stripe_customer_id = COALESCE(EXCLUDED.stripe_customer_id, public.company_subscriptions.stripe_customer_id),
           stripe_subscription_id = COALESCE(EXCLUDED.stripe_subscription_id, public.company_subscriptions.stripe_subscription_id),
           last_event_created_at = EXCLUDED.last_event_created_at,
           updated_at = now()`,
        [
          orgId,
          nextPlanId,
          nextStatus,
          nextCustomerId,
          nextSubscriptionId,
          nextLastEventCreatedAt,
        ],
      );

      if (completedSessionId) {
        await client.query(
          `UPDATE public.stripe_checkout_sessions
           SET status = 'complete', completed_at = now()
           WHERE session_id = $1 AND org_id = $2`,
          [completedSessionId, orgId],
        );
      }

      await client.query(
        `INSERT INTO public.stripe_webhook_events (
           event_id, org_id, event_type, stripe_created_at
         ) VALUES ($1, $2, $3, $4)
         ON CONFLICT (event_id) DO NOTHING`,
        [eventId, orgId, eventType, eventCreated],
      );
    });
  }

  return {
    ok: true,
    status: "applied",
    orgId,
    planId: nextPlanId,
    planStatus: nextStatus,
    reason: `Updated company ${orgId} to plan=${nextPlanId} (${nextStatus}).`,
  };
}
