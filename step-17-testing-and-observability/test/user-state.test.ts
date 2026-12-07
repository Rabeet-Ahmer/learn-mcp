import { env } from "cloudflare:workers";
import { runDurableObjectAlarm } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  DRAFT_TTL_MS,
  isDraftExpired,
  MAX_DRAFT_ITEMS,
  WRITE_RATE_LIMIT,
} from "../src/durable-objects/user-state.js";
import { tenantObjectName } from "../src/tenant/helpers.js";

/** Returns the object the server would use for this verified company and user. */
function userObject(orgId: string, userId: string) {
  return env.USER_STATE.getByName(tenantObjectName({ orgId, userId }));
}

function uniqueOrg(prefix: string): string {
  return `${prefix}_${crypto.randomUUID()}`;
}

describe("UserState Durable Object", () => {
  it(
    "stores and merges a draft per user and never shares it with the same user ID in another company",
    async () => {
      const orgA = uniqueOrg("org_alpha");
      const orgB = uniqueOrg("org_beta");
      const sameUserId = "usr_shared_id";

      const objectA = userObject(orgA, sameUserId);
      const objectB = userObject(orgB, sameUserId);

      const first = await objectA.addToDraft({
        customerId: "cust_alpha",
        items: [{ sku: "GRN-001", quantity: 2 }],
      });
      expect(first.ok).toBe(true);

      // Re-adding the same SKU in another casing merges quantities, not lines.
      const merged = await objectA.addToDraft({
        items: [{ sku: "grn-001", quantity: 3 }],
      });
      expect(merged.ok).toBe(true);
      if (!merged.ok) return;
      expect(merged.draft.items).toEqual([{ sku: "GRN-001", quantity: 5 }]);
      expect(merged.draft.customerId).toBe("cust_alpha");

      // The same user ID in another company resolves to a different object with
      // different storage, proving the org segment is part of the object name.
      expect(await objectB.getDraft()).toBeNull();

      const draftA = await objectA.getDraft();
      expect(draftA?.items).toEqual([{ sku: "GRN-001", quantity: 5 }]);
      expect(draftA?.customerId).toBe("cust_alpha");
      expect(draftA?.expiresAt).toBeTruthy();
    },
    // The first Durable Object cold start on Windows can exceed the 15s default.
    30_000,
  );

  it("rejects a draft with more than the maximum distinct SKUs", async () => {
    const object = userObject(uniqueOrg("org_limit"), "usr_limit");
    const items = Array.from({ length: MAX_DRAFT_ITEMS + 1 }, (_, index) => ({
      sku: `SKU-${index}`,
      quantity: 1,
    }));

    const result = await object.addToDraft({ items });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain(String(MAX_DRAFT_ITEMS));
    expect(await object.getDraft()).toBeNull();
  });

  it("expires a draft after 24 hours untouched and never returns it again", async () => {
    const object = userObject(uniqueOrg("org_expiry"), "usr_expiry");
    // Use the real clock so the object's alarm is scheduled in the future.
    const touchedAt = Date.now();

    const added = await object.addToDraft(
      { items: [{ sku: "GRN-001", quantity: 1 }] },
      touchedAt,
    );
    expect(added.ok).toBe(true);

    expect(await object.getDraft(touchedAt + DRAFT_TTL_MS - 1)).not.toBeNull();
    expect(await object.getDraft(touchedAt + DRAFT_TTL_MS)).toBeNull();
    // The stale row was cleared, so even a later read of the old time is empty.
    expect(await object.getDraft(touchedAt)).toBeNull();
  });

  it("keeps a fresh draft when the alarm runs and removes the alarm when there is no draft", async () => {
    const object = userObject(uniqueOrg("org_alarm"), "usr_alarm");

    await object.addToDraft({ items: [{ sku: "GRN-001", quantity: 1 }] });

    // The alarm fires early: the draft is still fresh, so it survives and the
    // alarm is rescheduled rather than deleting the user's work.
    expect(await runDurableObjectAlarm(object)).toBe(true);
    expect(await object.getDraft()).not.toBeNull();

    // With no draft left, there is no alarm to run.
    await object.clearDraft();
    expect(await runDurableObjectAlarm(object)).toBe(false);
    expect(await object.getDraft()).toBeNull();
  });

  it("allows exactly 20 write-tool calls in one fixed minute and rejects the 21st", async () => {
    const object = userObject(uniqueOrg("org_rate"), "usr_rate");
    const windowStart = Date.UTC(2026, 0, 1, 12, 0, 0);

    for (let call = 1; call <= WRITE_RATE_LIMIT; call += 1) {
      const quota = await object.consumeWriteToken(windowStart + call);
      expect(quota.allowed).toBe(true);
      expect(quota.limit).toBe(WRITE_RATE_LIMIT);
      expect(quota.remaining).toBe(WRITE_RATE_LIMIT - call);
    }

    const blocked = await object.consumeWriteToken(windowStart + WRITE_RATE_LIMIT + 1);
    expect(blocked.allowed).toBe(false);
    expect(blocked.remaining).toBe(0);
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);

    // The counter resets in the next fixed window.
    const nextWindow = await object.consumeWriteToken(windowStart + 60_000);
    expect(nextWindow.allowed).toBe(true);
    expect(nextWindow.remaining).toBe(WRITE_RATE_LIMIT - 1);
  });

  it("counts parallel write attempts atomically so two calls cannot both slip past the limit", async () => {
    const object = userObject(uniqueOrg("org_race"), "usr_race");
    const now = Date.UTC(2026, 0, 1, 12, 0, 0);

    const results = await Promise.all(
      Array.from({ length: WRITE_RATE_LIMIT + 5 }, () => object.consumeWriteToken(now)),
    );

    expect(results.filter((result) => result.allowed)).toHaveLength(WRITE_RATE_LIMIT);
    expect(results.filter((result) => !result.allowed)).toHaveLength(5);
  });

  it("detects expiry at the exact 24-hour boundary", () => {
    expect(isDraftExpired(0, DRAFT_TTL_MS - 1)).toBe(false);
    expect(isDraftExpired(0, DRAFT_TTL_MS)).toBe(true);
    expect(isDraftExpired(DRAFT_TTL_MS, DRAFT_TTL_MS * 2)).toBe(true);
  });
});
