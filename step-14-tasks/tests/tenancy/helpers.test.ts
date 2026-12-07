import { describe, expect, it } from "vitest";
import { resolveTenantDatabaseRoute } from "../../src/db/router.js";
import {
  normalizeDbBindingName,
  normalizeIsolationTier,
} from "../../src/tenant/context.js";
import {
  createTenantEnvelope,
  TenantScopeError,
  tenantKey,
  tenantObjectName,
  validateTenantEnvelope,
} from "../../src/tenant/helpers.js";

describe("tenant helpers & router unit tests", () => {
  it("builds tenant-scoped KV keys and rejects empty, colon, or traversal segments", () => {
    expect(tenantKey({ orgId: "org_alpha" }, "settings")).toBe("org:org_alpha:settings");
    expect(tenantKey({ orgId: "org_alpha" }, "cache", "summary-2026")).toBe(
      "org:org_alpha:cache:summary-2026",
    );

    expect(() => tenantKey({ orgId: "" }, "settings")).toThrow(TenantScopeError);
    expect(() => tenantKey({ orgId: "org_alpha:org_beta" }, "settings")).toThrow(TenantScopeError);
    expect(() => tenantKey({ orgId: "org_alpha" })).toThrow(TenantScopeError);
    expect(() => tenantKey({ orgId: "org_alpha" }, "bad:part")).toThrow(TenantScopeError);
    expect(() => tenantKey({ orgId: "org_alpha" }, "../other")).toThrow(TenantScopeError);
    expect(() => tenantKey({ orgId: "org_alpha" }, "   ")).toThrow(TenantScopeError);
  });

  it("builds tenant-scoped Durable Object names for user and company scopes", () => {
    expect(tenantObjectName({ orgId: "org_alpha", userId: "usr_1" })).toBe(
      "org:org_alpha:user:usr_1",
    );
    expect(tenantObjectName({ orgId: "org_alpha", userId: "usr_1" }, "company")).toBe(
      "org:org_alpha",
    );
    expect(tenantObjectName({ orgId: "org_alpha", userId: "usr_1" }, "user", "drafts")).toBe(
      "org:org_alpha:user:usr_1:drafts",
    );

    expect(() => tenantObjectName({ orgId: "", userId: "usr_1" })).toThrow(TenantScopeError);
    expect(() => tenantObjectName({ orgId: "org_alpha", userId: "" })).toThrow(TenantScopeError);
    expect(() => tenantObjectName({ orgId: "org_alpha", userId: "usr:1" })).toThrow(
      TenantScopeError,
    );
  });

  it("creates TenantEnvelope objects carrying orgId, userId, and requestId", () => {
    const envelope = createTenantEnvelope({
      orgId: "org_alpha",
      userId: "usr_1",
      requestId: "req_abc-123",
    });
    expect(envelope).toEqual({
      orgId: "org_alpha",
      userId: "usr_1",
      requestId: "req_abc-123",
    });

    expect(() =>
      createTenantEnvelope({ orgId: "org_alpha", userId: "usr_1", requestId: "" }),
    ).toThrow(TenantScopeError);
  });

  it("re-validates a TenantEnvelope before durable work trusts it", () => {
    expect(
      validateTenantEnvelope({
        orgId: "org_alpha",
        userId: "usr_1",
        requestId: "req_abc-123",
      }),
    ).toEqual({
      orgId: "org_alpha",
      userId: "usr_1",
      requestId: "req_abc-123",
    });

    expect(() =>
      validateTenantEnvelope({ orgId: "org_alpha:org_beta", userId: "usr_1", requestId: "req_1" }),
    ).toThrow(TenantScopeError);
    expect(() =>
      validateTenantEnvelope({ orgId: "org_alpha", userId: "", requestId: "req_1" }),
    ).toThrow(TenantScopeError);
  });

  it("normalizes tiers and routes shared vs enterprise tenants to separate bindings", () => {
    expect(normalizeIsolationTier(undefined)).toBe("shared");
    expect(normalizeIsolationTier("enterprise")).toBe("enterprise");
    expect(normalizeDbBindingName(undefined, "shared")).toBe("HYPERDRIVE");
    expect(normalizeDbBindingName(undefined, "enterprise")).toBe("HYPERDRIVE_ENTERPRISE");
    expect(normalizeDbBindingName("HYPERDRIVE", "enterprise")).toBe("HYPERDRIVE_ENTERPRISE");

    const sharedRoute = resolveTenantDatabaseRoute({
      orgId: "org_shared",
      tier: "shared",
      dbBindingName: "HYPERDRIVE",
    });
    expect(sharedRoute.tier).toBe("shared");
    expect(sharedRoute.dbBindingName).toBe("HYPERDRIVE");
    expect(sharedRoute.viaHyperdrive).toBe(true);
    expect(sharedRoute.connectionString).toContain("neondb");

    const enterpriseRoute = resolveTenantDatabaseRoute({
      orgId: "org_ent",
      tier: "enterprise",
      dbBindingName: "HYPERDRIVE_ENTERPRISE",
    });
    expect(enterpriseRoute.tier).toBe("enterprise");
    expect(enterpriseRoute.dbBindingName).toBe("HYPERDRIVE_ENTERPRISE");
    expect(enterpriseRoute.viaHyperdrive).toBe(true);
    expect(enterpriseRoute.connectionString).toContain("stockroom_enterprise");
    expect(enterpriseRoute.connectionString).not.toBe(sharedRoute.connectionString);

    expect(() =>
      resolveTenantDatabaseRoute({
        orgId: "",
        tier: "enterprise",
        dbBindingName: "HYPERDRIVE_ENTERPRISE",
      }),
    ).toThrow("Verified company context is required");
  });
});
