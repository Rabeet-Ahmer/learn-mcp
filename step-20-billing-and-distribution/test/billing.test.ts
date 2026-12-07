import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { beforeAll, describe, expect, it } from "vitest";
import { checkBackgroundBillingEntitlement } from "../src/billing/guard.js";
import {
  getCompanyBillingState,
  processStripeWebhookEvent,
  recordCheckoutSession,
} from "../src/billing/store.js";
import {
  signStripeWebhookPayload,
  verifyStripeWebhookSignature,
  type StripeWebhookEvent,
} from "../src/billing/stripe.js";
import { getCompanyUsageState } from "../src/durable-objects/client.js";
import { lookupReportActor } from "../src/reports/tenant.js";
import type { TenantContext } from "../src/tenant/context.js";
import { handleUpgradePlan } from "../src/tools/upgrade-plan.js";

function uniqueId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

async function seedOrgAndUser(params: {
  orgId: string;
  userId: string;
  role: "owner" | "admin" | "member";
}) {
  const now = new Date().toISOString();
  await env.AUTH_DB.prepare(
    `INSERT OR IGNORE INTO organization (id, name, slug, createdAt)
     VALUES (?, ?, ?, ?)`,
  )
    .bind(params.orgId, `Org ${params.orgId}`, params.orgId, now)
    .run();

  await env.AUTH_DB.prepare(
    `INSERT OR IGNORE INTO tenants (org_id, tier, db_binding_name, created_at, updated_at)
     VALUES (?, 'shared', 'HYPERDRIVE', ?, ?)`,
  )
    .bind(params.orgId, now, now)
    .run();

  await env.AUTH_DB.prepare(
    `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt)
     VALUES (?, ?, ?, 1, ?, ?)`,
  )
    .bind(params.userId, `User ${params.userId}`, `${params.userId}@example.com`, now, now)
    .run();

  await env.AUTH_DB.prepare(
    `INSERT OR REPLACE INTO member (id, organizationId, userId, role, createdAt)
     VALUES (?, ?, ?, ?, ?)`,
  )
    .bind(uniqueId("mem"), params.orgId, params.userId, params.role, now)
    .run();
}

function makeTenantCtx(overrides: Partial<TenantContext>): TenantContext {
  return {
    orgId: "org_default",
    userId: "usr_default",
    role: "admin",
    tier: "shared",
    dbBindingName: "HYPERDRIVE",
    scopes: ["mcp:read", "mcp:write", "mcp:admin"],
    clientId: "test-client",
    requestId: uniqueId("req"),
    ...overrides,
  };
}

describe("Step 20 Billing & Entitlement Security Tests", () => {
  beforeAll(async () => {
    const migrations = (env as Env & { TEST_MIGRATIONS?: D1Migration[] }).TEST_MIGRATIONS ?? [];
    await applyD1Migrations(env.AUTH_DB, migrations);
  });

  it("1. refuses a non-admin member who tries to upgrade the company", async () => {
    const orgId = uniqueId("org");
    const memberId = uniqueId("usr_member");
    await seedOrgAndUser({ orgId, userId: memberId, role: "member" });

    const server = new McpServer({ name: "test", version: "0.1.0" });
    const ctx = makeTenantCtx({
      orgId,
      userId: memberId,
      role: "member",
      scopes: ["mcp:read", "mcp:write", "mcp:admin"],
    });

    const result = await handleUpgradePlan({
      server,
      ctx,
      planId: "pro",
    });

    expect(result.isError).toBe(true);
    const text = result.content.find((c) => c.type === "text")?.text ?? "";
    expect(text).toContain("Forbidden (403)");
    expect(text).toContain("Only company admins");
  });

  it("2. webhook for a Checkout session recorded against company A cannot change company B's plan, even when metadata names B", async () => {
    const orgA = uniqueId("org_a");
    const orgB = uniqueId("org_b");
    const adminA = uniqueId("usr_a");
    const adminB = uniqueId("usr_b");
    await seedOrgAndUser({ orgId: orgA, userId: adminA, role: "owner" });
    await seedOrgAndUser({ orgId: orgB, userId: adminB, role: "owner" });

    const sessionId = uniqueId("cs_test");
    await recordCheckoutSession(env.AUTH_DB, {
      sessionId,
      orgId: orgA,
      planId: "pro",
      createdByUserId: adminA,
      checkoutUrl: `https://checkout.stripe.com/c/pay/${sessionId}`,
      syncNeon: false,
    });

    // Attacker or buggy metadata claims orgB, even though the server recorded sessionId for orgA.
    const event: StripeWebhookEvent = {
      id: uniqueId("evt"),
      type: "checkout.session.completed",
      created: 1_800_000_000,
      data: {
        object: {
          id: sessionId,
          customer: uniqueId("cus"),
          subscription: uniqueId("sub"),
          client_reference_id: orgB,
          metadata: { orgId: orgB, plan_id: "team" },
        },
      },
    };

    const res = await processStripeWebhookEvent(env.AUTH_DB, event);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.orgId).toBe(orgA);
      expect(res.planId).toBe("pro");
    }

    const stateA = await getCompanyBillingState(env.AUTH_DB, orgA);
    const stateB = await getCompanyBillingState(env.AUTH_DB, orgB);
    expect(stateA.planId).toBe("pro");
    expect(stateB.planId).toBe("free");
  });

  it("3. processes the same Stripe event delivered twice only once (idempotency)", async () => {
    const orgId = uniqueId("org_dup");
    const adminId = uniqueId("usr_dup");
    await seedOrgAndUser({ orgId, userId: adminId, role: "owner" });

    const sessionId = uniqueId("cs_dup");
    await recordCheckoutSession(env.AUTH_DB, {
      sessionId,
      orgId,
      planId: "team",
      createdByUserId: adminId,
      checkoutUrl: `https://checkout.stripe.com/c/pay/${sessionId}`,
      syncNeon: false,
    });

    const event: StripeWebhookEvent = {
      id: uniqueId("evt_dup"),
      type: "checkout.session.completed",
      created: 1_800_000_100,
      data: {
        object: {
          id: sessionId,
          customer: uniqueId("cus"),
          subscription: uniqueId("sub"),
        },
      },
    };

    const first = await processStripeWebhookEvent(env.AUTH_DB, event);
    expect(first.ok).toBe(true);
    if (first.ok) expect(first.status).toBe("applied");

    const second = await processStripeWebhookEvent(env.AUTH_DB, event);
    expect(second.ok).toBe(true);
    if (second.ok) expect(second.status).toBe("duplicate");
  });

  it("4. ignores an older Stripe event arriving after a newer plan change", async () => {
    const orgId = uniqueId("org_order");
    const adminId = uniqueId("usr_order");
    await seedOrgAndUser({ orgId, userId: adminId, role: "owner" });

    const customerId = uniqueId("cus_order");
    const subId = uniqueId("sub_order");
    const sessionTeam = uniqueId("cs_team");
    await recordCheckoutSession(env.AUTH_DB, {
      sessionId: sessionTeam,
      orgId,
      planId: "team",
      createdByUserId: adminId,
      checkoutUrl: `https://checkout.stripe.com/c/pay/${sessionTeam}`,
      syncNeon: false,
    });

    // Newer event (t = 2000) upgrades company to Team.
    const newerEvent: StripeWebhookEvent = {
      id: uniqueId("evt_new"),
      type: "checkout.session.completed",
      created: 1_800_002_000,
      data: {
        object: {
          id: sessionTeam,
          customer: customerId,
          subscription: subId,
        },
      },
    };
    const newerRes = await processStripeWebhookEvent(env.AUTH_DB, newerEvent);
    expect(newerRes.ok).toBe(true);
    expect((await getCompanyBillingState(env.AUTH_DB, orgId)).planId).toBe("team");

    // Older event (t = 1000) arrives late saying subscription was canceled/downgraded.
    const olderEvent: StripeWebhookEvent = {
      id: uniqueId("evt_old"),
      type: "customer.subscription.deleted",
      created: 1_800_001_000,
      data: {
        object: {
          id: subId,
          customer: customerId,
        },
      },
    };
    const olderRes = await processStripeWebhookEvent(env.AUTH_DB, olderEvent);
    expect(olderRes.ok).toBe(true);
    if (olderRes.ok) {
      expect(olderRes.status).toBe("stale_ignored");
    }

    // Plan must still be Team!
    const finalState = await getCompanyBillingState(env.AUTH_DB, orgId);
    expect(finalState.planId).toBe("team");
    expect(finalState.status).toBe("active");
  });

  it("5. twenty concurrent tool calls cannot exceed the monthly usage limit (serialized in org:<orgId> DO) and stay isolated per company", async () => {
    const orgA = uniqueId("org_race_a");
    const orgB = uniqueId("org_race_b");
    const usageA = getCompanyUsageState({ orgId: orgA });
    const usageB = getCompanyUsageState({ orgId: orgB });

    const limit = 10;
    const monthKey = "2026-12";
    const results = await Promise.all(
      Array.from({ length: 20 }, () => usageA.consumeMonthlyUnits(limit, 1, monthKey)),
    );

    const allowedCount = results.filter((r) => r.allowed).length;
    const deniedCount = results.filter((r) => !r.allowed).length;
    expect(allowedCount).toBe(10);
    expect(deniedCount).toBe(10);

    const snapshotA = await usageA.getMonthlyUsage(limit, monthKey);
    expect(snapshotA.used).toBe(10);
    expect(snapshotA.remaining).toBe(0);

    // Company B's Durable Object must be completely untouched.
    const snapshotB = await usageB.getMonthlyUsage(limit, monthKey);
    expect(snapshotB.used).toBe(0);
    expect(snapshotB.remaining).toBe(10);
  });

  it("6. subscription cancellation while a report or import is queued stops the work at the next run-time check", async () => {
    const orgId = uniqueId("org_cancel");
    const adminId = uniqueId("usr_cancel");
    await seedOrgAndUser({ orgId, userId: adminId, role: "owner" });

    const customerId = uniqueId("cus_cancel");
    const subId = uniqueId("sub_cancel");
    const sessionId = uniqueId("cs_cancel");
    await recordCheckoutSession(env.AUTH_DB, {
      sessionId,
      orgId,
      planId: "pro",
      createdByUserId: adminId,
      checkoutUrl: `https://checkout.stripe.com/c/pay/${sessionId}`,
      syncNeon: false,
    });

    await processStripeWebhookEvent(env.AUTH_DB, {
      id: uniqueId("evt_active"),
      type: "checkout.session.completed",
      created: 1_800_003_000,
      data: { object: { id: sessionId, customer: customerId, subscription: subId } },
    });

    // While active, both the Workflow actor check and Queue check succeed.
    expect((await checkBackgroundBillingEntitlement(env.AUTH_DB, orgId)).ok).toBe(true);
    expect((await lookupReportActor(env.AUTH_DB, orgId, adminId)).ok).toBe(true);

    // Subscription is canceled mid-run.
    await processStripeWebhookEvent(env.AUTH_DB, {
      id: uniqueId("evt_cancel"),
      type: "customer.subscription.deleted",
      created: 1_800_004_000,
      data: { object: { id: subId, customer: customerId } },
    });

    // Next run-time check in Queue / Workflow refuses and stops the job.
    const queueCheck = await checkBackgroundBillingEntitlement(env.AUTH_DB, orgId);
    expect(queueCheck.ok).toBe(false);
    if (!queueCheck.ok) {
      expect(queueCheck.reason).toContain("canceled");
    }

    const workflowActorCheck = await lookupReportActor(env.AUTH_DB, orgId, adminId);
    expect(workflowActorCheck.ok).toBe(false);
    if (!workflowActorCheck.ok) {
      expect(workflowActorCheck.reason).toContain("canceled");
    }
  });

  it("7. verifies Stripe webhook HMAC-SHA256 signatures and rejects tampered or expired payloads", async () => {
    const secret = "whsec_test_secret_1234567890";
    const body = JSON.stringify({ id: "evt_1", type: "checkout.session.completed" });
    const now = 1_800_000_000;
    const validSig = await signStripeWebhookPayload(body, secret, now);

    const okRes = await verifyStripeWebhookSignature(body, validSig, secret, 300, now + 10);
    expect(okRes.ok).toBe(true);

    const tamperedRes = await verifyStripeWebhookSignature(
      `${body} `,
      validSig,
      secret,
      300,
      now + 10,
    );
    expect(tamperedRes.ok).toBe(false);

    const expiredRes = await verifyStripeWebhookSignature(
      body,
      validSig,
      secret,
      300,
      now + 600,
    );
    expect(expiredRes.ok).toBe(false);
  });
});
