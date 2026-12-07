import { getCompanyEventState, getUserState } from "../durable-objects/client.js";
import {
  type DomainEventOccurrence,
  type DomainEventQueueMessage,
  type EventSubscriptionRecord,
  matchesEventFilters,
} from "../events/types.js";
import { validateTenantEnvelope } from "../tenant/helpers.js";
import { assertNoTokenPassthrough } from "../security/token.js";
import { withSpan } from "../observability/tracing.js";
import { logTenantEvent } from "../tenant/logger.js";

/** Signs a webhook payload body using HMAC-SHA256. */
export async function signWebhookPayload(
  secret: string,
  timestamp: string,
  body: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signatureBytes = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${timestamp}.${body}`),
  );
  const hex = Array.from(new Uint8Array(signatureBytes))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `v1=${hex}`;
}

async function isActiveCompanyMember(
  authDb: D1Database,
  orgId: string,
  userId: string,
): Promise<boolean> {
  const row = await authDb
    .prepare(
      `SELECT 1 AS ok
       FROM member
       WHERE organizationId = ? AND userId = ?
       LIMIT 1`,
    )
    .bind(orgId, userId)
    .first<{ ok: number }>();
  return Boolean(row);
}

async function deliverWebhook(
  subscription: EventSubscriptionRecord,
  event: DomainEventOccurrence,
): Promise<void> {
  if (!subscription.webhookUrl) {
    return;
  }

  const body = JSON.stringify(event);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-MCP-Event-Id": event.eventId,
    "X-MCP-Event-Name": event.name,
    "X-MCP-Event-Timestamp": event.timestamp,
  };

  if (subscription.webhookSecret) {
    headers["X-MCP-Event-Signature"] = await signWebhookPayload(
      subscription.webhookSecret,
      event.timestamp,
      body,
    );
  }

  assertNoTokenPassthrough(headers);

  const response = await fetch(subscription.webhookUrl, {
    method: "POST",
    headers,
    body,
  });

  if (!response.ok) {
    throw new Error(
      `Webhook delivery to ${subscription.webhookUrl} failed with status ${response.status}.`,
    );
  }
}

/**
 * Processes one `DomainEventQueueMessage`:
 * 1. Validates the `TenantEnvelope` and verifies `event.orgId === envelope.orgId`.
 * 2. Re-checks actor membership in D1 (`member`) before touching tenant state.
 * 3. Records the event idempotently in the company event DO (`org:<orgId>:events`).
 * 4. Fans out to subscribed members in the SAME company only, re-checking each
 *    subscriber's live D1 membership and deduplicating by `eventId` in their
 *    `UserState` Durable Object.
 */
export async function processDomainEventMessage(
  message: DomainEventQueueMessage,
  env: Env,
): Promise<{ deliveredUsers: number; duplicateIgnored: boolean }> {
  const envelope = validateTenantEnvelope(message.envelope);
  const event = message.event;

  if (event.orgId !== envelope.orgId) {
    logTenantEvent("error", "event_org_mismatch_dropped", {
      requestId: envelope.requestId,
      orgId: envelope.orgId,
      userId: envelope.userId,
      eventOrgId: event.orgId,
      eventId: event.eventId,
    });
    return { deliveredUsers: 0, duplicateIgnored: false };
  }

  // Authority at run time: ensure the actor who triggered the event is still a member.
  const actorActive = await isActiveCompanyMember(
    env.AUTH_DB,
    envelope.orgId,
    envelope.userId,
  );
  if (!actorActive) {
    logTenantEvent("warn", "event_actor_no_longer_member", {
      requestId: envelope.requestId,
      orgId: envelope.orgId,
      userId: envelope.userId,
      eventId: event.eventId,
    });
    return { deliveredUsers: 0, duplicateIgnored: false };
  }

  const companyState = getCompanyEventState({ orgId: envelope.orgId });
  const companyRecord = await companyState.recordDeliveredEvent({
    eventId: event.eventId,
    name: event.name,
    orgId: envelope.orgId,
    timestamp: event.timestamp,
    data: event.data,
  });

  const subscribers = await companyState.listCompanySubscribers();
  let deliveredUsers = 0;

  for (const subscriberUserId of subscribers) {
    const memberActive = await isActiveCompanyMember(
      env.AUTH_DB,
      envelope.orgId,
      subscriberUserId,
    );
    if (!memberActive) {
      await companyState.unregisterCompanySubscriber(subscriberUserId);
      continue;
    }

    const userState = getUserState({
      orgId: envelope.orgId,
      userId: subscriberUserId,
    });
    const subscriptions = await userState.listEventSubscriptions();
    const matching = subscriptions.filter(
      (sub) => sub.eventName === event.name && matchesEventFilters(event, sub.filters),
    );
    if (matching.length === 0) {
      continue;
    }

    const firstSub = matching[0]!;
    const userRecord = await userState.recordDeliveredEvent({
      eventId: event.eventId,
      name: event.name,
      orgId: envelope.orgId,
      timestamp: event.timestamp,
      data: event.data,
      subscriptionId: firstSub.subscriptionId,
    });

    // If this user already received this exact eventId, skip duplicate webhook pushes.
    if (!userRecord.inserted) {
      continue;
    }

    for (const sub of matching) {
      if (sub.deliveryType === "webhook") {
        await deliverWebhook(sub, event);
      }
    }

    deliveredUsers += 1;
  }

  logTenantEvent("info", "domain_event_processed", {
    requestId: envelope.requestId,
    orgId: envelope.orgId,
    userId: envelope.userId,
    eventId: event.eventId,
    eventName: event.name,
    deliveredUsers,
    duplicateIgnored: !companyRecord.inserted,
  });

  return {
    deliveredUsers,
    duplicateIgnored: !companyRecord.inserted,
  };
}

/** Cloudflare Queue consumer for `events-step-18`. */
export async function handleEventsQueue(
  batch: MessageBatch<DomainEventQueueMessage>,
  env: Env,
): Promise<void> {
  for (const msg of batch.messages) {
    const envelope = msg.body?.envelope;
    try {
      await withSpan(
        {
          name: "queue.events.consume",
          component: "queue",
          orgId: envelope?.orgId,
          userId: envelope?.userId,
          requestId: envelope?.requestId,
          attributes: {
            eventId: msg.body?.event?.eventId,
            eventName: msg.body?.event?.name,
          },
        },
        () => processDomainEventMessage(msg.body, env),
      );
      msg.ack();
    } catch (error) {
      logTenantEvent("error", "domain_event_delivery_failed", {
        requestId: msg.body?.envelope?.requestId ?? "queue",
        eventId: msg.body?.event?.eventId,
        orgId: msg.body?.envelope?.orgId,
        error: error instanceof Error ? error.message : "unknown",
      });
      msg.retry();
    }
  }
}
