import { env } from "cloudflare:workers";
import { forTenant } from "../db/client.js";
import { getCompanyEventState, getUserState } from "../durable-objects/client.js";
import type { CreatedOrder } from "../orders/service.js";
import { getCompanySettings } from "../settings/store.js";
import { currentTenantEnvelope, type TenantContext } from "../tenant/context.js";
import { withSpan } from "../observability/tracing.js";
import { logTenantEvent } from "../tenant/logger.js";
import type {
  DomainEventOccurrence,
  DomainEventQueueMessage,
  OrderCreatedPayload,
  SalesThresholdReachedPayload,
} from "./types.js";

/** Builds an `order.created` event with minimal, non-PII payload. */
export function buildOrderCreatedEvent(order: CreatedOrder): DomainEventOccurrence<
  "order.created",
  OrderCreatedPayload
> {
  return {
    eventId: `evt_${crypto.randomUUID().replace(/-/g, "")}`,
    name: "order.created",
    timestamp: new Date().toISOString(),
    orgId: order.orgId,
    data: {
      orderId: order.orderId,
      orderRef: order.orderRef,
      orderDate: order.orderDate,
      status: order.status,
      orderTotalPkr: order.orderTotalPkr,
      customerName: order.customerName,
      itemCount: order.items.length,
    },
  };
}

/** Builds a `sales.threshold_reached` event. */
export function buildSalesThresholdReachedEvent(params: {
  orgId: string;
  month: string;
  monthlyTotalPkr: string;
  thresholdPkr: string;
  currency: string;
  triggeringOrderId: string;
  triggeringOrderRef: string;
}): DomainEventOccurrence<"sales.threshold_reached", SalesThresholdReachedPayload> {
  return {
    eventId: `evt_${crypto.randomUUID().replace(/-/g, "")}`,
    name: "sales.threshold_reached",
    timestamp: new Date().toISOString(),
    orgId: params.orgId,
    data: {
      month: params.month,
      monthlyTotalPkr: params.monthlyTotalPkr,
      thresholdPkr: params.thresholdPkr,
      currency: params.currency,
      triggeringOrderId: params.triggeringOrderId,
      triggeringOrderRef: params.triggeringOrderRef,
    },
  };
}

async function queryMonthlySalesTotal(ctx: TenantContext, month: string): Promise<string> {
  const rows = await forTenant(ctx, (tx) =>
    tx.query<{ monthly_total_pkr: string }>(
      `SELECT COALESCE(SUM(oi.line_total), 0)::numeric(12, 2)::text AS monthly_total_pkr
       FROM public.orders o
       JOIN public.order_items oi
         ON oi.org_id = o.org_id AND oi.order_id = o.order_id
       WHERE o.org_id = $1
         AND to_char(o.order_date, 'YYYY-MM') = $2`,
      [ctx.orgId, month],
    ),
  );
  return rows[0]?.monthly_total_pkr ?? "0.00";
}

async function publishEventToQueue(
  ctx: TenantContext,
  event: DomainEventOccurrence,
): Promise<void> {
  const queue = env.EVENTS_QUEUE;
  if (!queue) {
    logTenantEvent("warn", "events_queue_not_bound", {
      requestId: ctx.requestId,
      orgId: ctx.orgId,
      userId: ctx.userId,
      eventName: event.name,
      eventId: event.eventId,
    });
    return;
  }

  const message: DomainEventQueueMessage = {
    kind: "domain_event",
    envelope: currentTenantEnvelope(),
    event,
  };
  await withSpan(
    {
      name: "queue.events.send",
      component: "queue",
      orgId: ctx.orgId,
      userId: ctx.userId,
      requestId: ctx.requestId,
      tier: ctx.tier,
      attributes: { eventName: event.name, eventId: event.eventId },
    },
    () => queue.send(message),
  );
}

/**
 * Emits `order.created` asynchronously via `EVENTS_QUEUE` and checks whether
 * cumulative monthly sales have crossed the company's configured `salesThreshold`.
 *
 * Never blocks the caller on slow webhook or client delivery.
 */
export async function emitOrderEvents(
  ctx: TenantContext,
  order: CreatedOrder,
): Promise<{ emittedOrderEventId: string; emittedThresholdEventId: string | null }> {
  const orderEvent = buildOrderCreatedEvent(order);
  await publishEventToQueue(ctx, orderEvent);

  let emittedThresholdEventId: string | null = null;
  try {
    const month = order.orderDate.slice(0, 7);
    const [settings, monthlyTotalPkr] = await Promise.all([
      getCompanySettings(ctx),
      queryMonthlySalesTotal(ctx, month),
    ]);

    const companyState = getCompanyEventState(ctx);
    const userState = getUserState(ctx);

    const crossed = await companyState.checkAndMarkThresholdNotified(
      month,
      monthlyTotalPkr,
      settings.salesThreshold,
    );

    if (crossed) {
      // Mirror threshold state into the actor's UserState DO as well.
      await userState.checkAndMarkThresholdNotified(
        month,
        monthlyTotalPkr,
        settings.salesThreshold,
      );

      const thresholdEvent = buildSalesThresholdReachedEvent({
        orgId: ctx.orgId,
        month,
        monthlyTotalPkr,
        thresholdPkr: settings.salesThreshold,
        currency: settings.currency,
        triggeringOrderId: order.orderId,
        triggeringOrderRef: order.orderRef,
      });
      await publishEventToQueue(ctx, thresholdEvent);
      emittedThresholdEventId = thresholdEvent.eventId;
    }
  } catch (error) {
    logTenantEvent("warn", "threshold_check_failed", {
      requestId: ctx.requestId,
      orgId: ctx.orgId,
      userId: ctx.userId,
      orderId: order.orderId,
      error: error instanceof Error ? error.message : "unknown",
    });
  }

  return {
    emittedOrderEventId: orderEvent.eventId,
    emittedThresholdEventId,
  };
}
