import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({ env: {} }));
import {
  formatMonthlyPrice,
  getPlanDefinition,
  getToolUnitCost,
  PLANS,
  requiresCostConfirmation,
  resolvePlanFromStripePriceId,
} from "../src/billing/plans.js";
import {
  signStripeWebhookPayload,
  verifyStripeWebhookSignature,
} from "../src/billing/stripe.js";
import {
  hashToolArgs,
  sealConfirmationState,
  verifyConfirmationState,
} from "../src/security/confirmation.js";

describe("Step 20 Billing Unit Suite (Node runtime)", () => {
  it("defines Free, Pro, and Team plans with increasing monthly limits", () => {
    expect(PLANS.free.monthlyUnitLimit).toBe(100);
    expect(PLANS.pro.monthlyUnitLimit).toBe(5000);
    expect(PLANS.team.monthlyUnitLimit).toBe(25000);
    expect(formatMonthlyPrice(PLANS.free.monthlyPriceCents)).toBe("$0/month");
    expect(formatMonthlyPrice(PLANS.pro.monthlyPriceCents)).toBe("$29/month");
    expect(formatMonthlyPrice(PLANS.team.monthlyPriceCents)).toBe("$99/month");
    expect(getPlanDefinition("pro").maxBulkImportRows).toBe(250);
  });

  it("charges 0 units for billing-exempt tools and flags costly year-long reports", () => {
    expect(getToolUnitCost("get_my_plan")).toBe(0);
    expect(getToolUnitCost("upgrade_plan")).toBe(0);
    expect(getToolUnitCost("list_orders")).toBe(1);

    const yearReportCost = getToolUnitCost("generate_sales_report", { spanDays: 365 });
    expect(yearReportCost).toBe(25);
    expect(requiresCostConfirmation(yearReportCost, PLANS.free.monthlyUnitLimit)).toBe(true);
    expect(requiresCostConfirmation(1, PLANS.free.monthlyUnitLimit)).toBe(false);
  });

  it("resolves Stripe price IDs to internal plan IDs", () => {
    const env = { STRIPE_PRICE_PRO: "price_pro_123", STRIPE_PRICE_TEAM: "price_team_456" };
    expect(resolvePlanFromStripePriceId("price_pro_123", env)).toBe("pro");
    expect(resolvePlanFromStripePriceId("price_team_456", env)).toBe("team");
    expect(resolvePlanFromStripePriceId("price_unknown", env)).toBeNull();
  });

  it("verifies Stripe webhook HMAC-SHA256 signatures and rejects tampered or expired payloads", async () => {
    const secret = "whsec_test_secret_1234567890";
    const body = JSON.stringify({ id: "evt_1", type: "checkout.session.completed" });
    const now = 1_800_000_000;
    const validSig = await signStripeWebhookPayload(body, secret, now);

    const ok = await verifyStripeWebhookSignature(body, validSig, secret, 300, now + 10);
    expect(ok.ok).toBe(true);

    const tampered = await verifyStripeWebhookSignature(`${body} `, validSig, secret, 300, now + 10);
    expect(tampered.ok).toBe(false);

    const wrongSecret = await verifyStripeWebhookSignature(body, validSig, "whsec_wrong", 300, now + 10);
    expect(wrongSecret.ok).toBe(false);

    const expired = await verifyStripeWebhookSignature(body, validSig, secret, 300, now + 600);
    expect(expired.ok).toBe(false);
  });

  it("seals and verifies cost-confirmation requestState bound to org, user, tool, and args", async () => {
    const secret = "test-hmac-confirmation-secret-0123456789abcdef";
    const argsHash = await hashToolArgs({ year: 2026, fromDate: "2026-01-01", toDate: "2026-12-31" });
    const now = 1_800_000_000;

    const token = await sealConfirmationState(secret, {
      orgId: "org_a",
      userId: "usr_1",
      tool: "generate_sales_report",
      argsHash,
      expectedPhrase: "CONFIRM",
      nowSeconds: now,
    });

    const valid = await verifyConfirmationState(secret, token, {
      orgId: "org_a",
      userId: "usr_1",
      tool: "generate_sales_report",
      argsHash,
      confirmationPhrase: "CONFIRM",
      nowSeconds: now + 30,
    });
    expect(valid.ok).toBe(true);

    const crossOrg = await verifyConfirmationState(secret, token, {
      orgId: "org_b",
      userId: "usr_1",
      tool: "generate_sales_report",
      argsHash,
      confirmationPhrase: "CONFIRM",
      nowSeconds: now + 30,
    });
    expect(crossOrg.ok).toBe(false);
  });
});
