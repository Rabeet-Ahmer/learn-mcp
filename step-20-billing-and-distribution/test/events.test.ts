import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { getCompanyEventState, getUserState } from "../src/durable-objects/client.js";
import {
  buildOrderCreatedEvent,
  buildSalesThresholdReachedEvent,
} from "../src/events/emitter.js";
import { buildEventReactionFlow } from "../src/events/flows.js";
import {
  EVENT_DEFINITIONS,
  EVENTS_EXTENSION_ID,
  matchesEventFilters,
} from "../src/events/types.js";
import { processDomainEventMessage, signWebhookPayload } from "../src/queues/events.js";

describe("MCP Events extension (`io.modelcontextprotocol/events`)", () => {
  beforeAll(async () => {
    const migrations = (env as unknown as { TEST_MIGRATIONS?: D1Migration[] }).TEST_MIGRATIONS;
    if (migrations) {
      await applyD1Migrations(env.AUTH_DB, migrations);
    }
  });

  it("advertises order.created and sales.threshold_reached without PII in order.created", () => {
    expect(EVENTS_EXTENSION_ID).toBe("io.modelcontextprotocol/events");
    expect(EVENT_DEFINITIONS.map((e) => e.name)).toEqual([
      "order.created",
      "sales.threshold_reached",
    ]);

    const orderDef = EVENT_DEFINITIONS.find((e) => e.name === "order.created")!;
    expect(orderDef.delivery).toEqual(["poll", "push", "webhook"]);
    const props = Object.keys(
      (orderDef.payloadSchema as { properties: Record<string, unknown> }).properties,
    );
    expect(props).not.toContain("customerEmail");
    expect(props).not.toContain("email");
    expect(props).toContain("customerName");
    expect(props).toContain("orderId");
    expect(props).toContain("orderTotalPkr");
  });

  it("deduplicates delivered events by eventId and supports cursor polling", async () => {
    const userState = getUserState({ orgId: "org_dedup", userId: "usr_1" });
    const event = buildOrderCreatedEvent({
      orgId: "org_dedup",
      orderId: "ord_101",
      orderRef: "ORD-2026-101",
      orderDate: "2026-12-05",
      status: "confirmed",
      customerId: "cust_1",
      customerName: "Karachi Foods",
      orderTotalPkr: "12500.00",
      items: [],
    });

    const first = await userState.recordDeliveredEvent({
      eventId: event.eventId,
      name: event.name,
      orgId: event.orgId,
      timestamp: event.timestamp,
      data: event.data,
      subscriptionId: "sub_test",
    });
    expect(first.inserted).toBe(true);

    // Duplicate delivery with the same eventId must be ignored.
    const duplicate = await userState.recordDeliveredEvent({
      eventId: event.eventId,
      name: event.name,
      orgId: event.orgId,
      timestamp: event.timestamp,
      data: event.data,
      subscriptionId: "sub_test",
    });
    expect(duplicate.inserted).toBe(false);
    expect(duplicate.seq).toBe(first.seq);

    const polled = await userState.pollEvents(null, 10);
    expect(polled.events).toHaveLength(1);
    expect(polled.events[0]!.eventId).toBe(event.eventId);

    const nextPage = await userState.pollEvents(polled.nextCursor, 10);
    expect(nextPage.events).toHaveLength(0);
  });

  it("tracks threshold notifications per month and only re-fires when threshold rises", async () => {
    const userState = getUserState({ orgId: "org_thresh", userId: "usr_1" });

    // Below threshold -> false
    expect(
      await userState.checkAndMarkThresholdNotified("2026-12", "40000.00", "50000.00"),
    ).toBe(false);

    // Crosses threshold -> true
    expect(
      await userState.checkAndMarkThresholdNotified("2026-12", "55000.00", "50000.00"),
    ).toBe(true);

    // Subsequent order in same month at same threshold -> false
    expect(
      await userState.checkAndMarkThresholdNotified("2026-12", "70000.00", "50000.00"),
    ).toBe(false);

    // Admin raises threshold to 100000 and sales cross it -> true
    expect(
      await userState.checkAndMarkThresholdNotified("2026-12", "105000.00", "100000.00"),
    ).toBe(true);
  });

  it("isolates events and subscriptions across companies and drops removed members", async () => {
    // Seed two companies and members in D1
    await env.AUTH_DB.prepare(
      `INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES
       ('org_alpha', 'Alpha Co', 'alpha-co', '2026-12-01T00:00:00Z'),
       ('org_beta', 'Beta Co', 'beta-co', '2026-12-01T00:00:00Z')`,
    ).run();
    await env.AUTH_DB.prepare(
      `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES
       ('usr_alpha', 'Alice', 'alice@alpha.test', 1, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z'),
       ('usr_beta', 'Bob', 'bob@beta.test', 1, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')`,
    ).run();
    await env.AUTH_DB.prepare(
      `INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES
       ('mem_alpha', 'org_alpha', 'usr_alpha', 'admin', '2026-12-01T00:00:00Z'),
       ('mem_beta', 'org_beta', 'usr_beta', 'admin', '2026-12-01T00:00:00Z')`,
    ).run();

    const alphaUserState = getUserState({ orgId: "org_alpha", userId: "usr_alpha" });
    const betaUserState = getUserState({ orgId: "org_beta", userId: "usr_beta" });

    await alphaUserState.subscribeEvent({ eventName: "order.created", deliveryType: "poll" });
    await betaUserState.subscribeEvent({ eventName: "order.created", deliveryType: "poll" });
    await getCompanyEventState({ orgId: "org_alpha" }).registerCompanySubscriber("usr_alpha");
    await getCompanyEventState({ orgId: "org_beta" }).registerCompanySubscriber("usr_beta");

    const alphaEvent = buildOrderCreatedEvent({
      orgId: "org_alpha",
      orderId: "ord_alpha_1",
      orderRef: "ORD-A-1",
      orderDate: "2026-12-05",
      status: "confirmed",
      customerId: "cust_a",
      customerName: "Alpha Customer",
      orderTotalPkr: "9900.00",
      items: [],
    });

    const result = await processDomainEventMessage(
      {
        kind: "domain_event",
        envelope: { orgId: "org_alpha", userId: "usr_alpha", requestId: "req_1" },
        event: alphaEvent,
      },
      env,
    );
    expect(result.deliveredUsers).toBe(1);
    expect(result.duplicateIgnored).toBe(false);

    // Alpha received it; Beta did NOT.
    const alphaPolled = await alphaUserState.pollEvents(null, 10);
    const betaPolled = await betaUserState.pollEvents(null, 10);
    expect(alphaPolled.events.some((e) => e.eventId === alphaEvent.eventId)).toBe(true);
    expect(betaPolled.events.some((e) => e.eventId === alphaEvent.eventId)).toBe(false);

    // Duplicate delivery via Queue is ignored.
    const dupResult = await processDomainEventMessage(
      {
        kind: "domain_event",
        envelope: { orgId: "org_alpha", userId: "usr_alpha", requestId: "req_1" },
        event: alphaEvent,
      },
      env,
    );
    expect(dupResult.duplicateIgnored).toBe(true);
    expect(dupResult.deliveredUsers).toBe(0);

    // Mismatched orgId in envelope vs event is dropped.
    const mismatch = await processDomainEventMessage(
      {
        kind: "domain_event",
        envelope: { orgId: "org_beta", userId: "usr_beta", requestId: "req_2" },
        event: alphaEvent,
      },
      env,
    );
    expect(mismatch.deliveredUsers).toBe(0);

    // Remove usr_alpha from D1 member -> future events must NOT be delivered to usr_alpha.
    await env.AUTH_DB.prepare("DELETE FROM member WHERE userId = 'usr_alpha'").run();
    const afterRemovalEvent = buildOrderCreatedEvent({
      orgId: "org_alpha",
      orderId: "ord_alpha_2",
      orderRef: "ORD-A-2",
      orderDate: "2026-12-05",
      status: "pending",
      customerId: "cust_a",
      customerName: "Alpha Customer",
      orderTotalPkr: "1500.00",
      items: [],
    });
    const afterRemoval = await processDomainEventMessage(
      {
        kind: "domain_event",
        envelope: { orgId: "org_alpha", userId: "usr_alpha", requestId: "req_3" },
        event: afterRemovalEvent,
      },
      env,
    );
    expect(afterRemoval.deliveredUsers).toBe(0);
  });

  it("maps events to recommended task/widget flows and signs webhooks", async () => {
    const thresholdEvent = buildSalesThresholdReachedEvent({
      orgId: "org_flow",
      month: "2026-12",
      monthlyTotalPkr: "60000.00",
      thresholdPkr: "50000.00",
      currency: "PKR",
      triggeringOrderId: "ord_9",
      triggeringOrderRef: "ORD-2026-009",
    });

    const flow = buildEventReactionFlow({
      seq: 1,
      eventId: thresholdEvent.eventId,
      name: thresholdEvent.name,
      timestamp: thresholdEvent.timestamp,
      orgId: thresholdEvent.orgId,
      data: thresholdEvent.data,
      deliveredAt: thresholdEvent.timestamp,
      subscriptionId: null,
    });
    expect(flow.recommendedAction.tool).toBe("generate_sales_report");

    expect(matchesEventFilters(thresholdEvent, { month: "2026-12" })).toBe(true);
    expect(matchesEventFilters(thresholdEvent, { month: "2026-11" })).toBe(false);

    const sig = await signWebhookPayload(
      "super-secret-signing-key",
      thresholdEvent.timestamp,
      JSON.stringify(thresholdEvent),
    );
    expect(sig).toMatch(/^v1=[0-9a-f]{64}$/);
  });

  it("protects /mcp/events/stream behind OAuth", async () => {
    const res = await exports.default.fetch("http://localhost/mcp/events/stream", {
      headers: { Host: "localhost" },
    });
    expect(res.status).toBe(401);
  });
});
