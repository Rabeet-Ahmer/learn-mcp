import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { neonDb } from "../../src/db/client.js";
import { listPurchaseOrders, listStock } from "../../src/db/inventory-queries.js";
import { createServer } from "../../src/server.js";
import type { TenantContext } from "../../src/tenant/context.js";
import { tenantObjectName } from "../../src/tenant/helpers.js";

function makeCtx(orgId: string, userId: string, role: "admin" | "member" = "admin"): TenantContext {
  return {
    orgId,
    userId,
    role,
    tier: "shared",
    dbBindingName: "HYPERDRIVE",
    scopes: ["mcp:read", "mcp:write", "mcp:admin"],
    clientId: "test-client",
    requestId: `req_${crypto.randomUUID()}`,
  };
}

describe("Step 21 Stockroom Inventory Tenant Isolation", () => {
  it("never exposes org_id or user_id parameters on any registered tool", () => {
    const server = createServer() as unknown as {
      _registeredTools?: Record<string, { inputSchema?: { shape?: Record<string, unknown> } }>;
    };
    const tools = server._registeredTools ?? {};
    expect(Object.keys(tools).length).toBeGreaterThanOrEqual(18);
    for (const [name, def] of Object.entries(tools)) {
      const keys = Object.keys(def.inputSchema?.shape ?? {});
      expect(keys, `${name} must not accept org_id`).not.toContain("org_id");
      expect(keys, `${name} must not accept orgId`).not.toContain("orgId");
      expect(keys, `${name} must not accept user_id`).not.toContain("user_id");
    }
  });

  it("isolates Durable Object PO drafts across companies even for the same userId", async () => {
    const userId = "usr_shared_person";
    const orgA = `org_alpha_${crypto.randomUUID().slice(0, 8)}`;
    const orgB = `org_beta_${crypto.randomUUID().slice(0, 8)}`;

    const doA = env.USER_STATE.getByName(tenantObjectName({ orgId: orgA, userId }));
    const doB = env.USER_STATE.getByName(tenantObjectName({ orgId: orgB, userId }));

    await doA.addToDraft({ supplierId: 1, items: [{ sku: "BOX-12X12", quantity: 50 }] });
    expect(await doB.getDraft()).toBeNull();
    const draftA = await doA.getDraft();
    expect(draftA?.items).toEqual([{ sku: "BOX-12X12", quantity: 50 }]);
  });

  it("passes only verified ctx.orgId to forTenant queries for stock and purchase orders", async () => {
    const ctxA = makeCtx("org_stockroom_alpha", "usr_a");
    const ctxB = makeCtx("org_stockroom_beta", "usr_b");
    const seenOrgs: string[] = [];

    const spy = vi.spyOn(neonDb, "withTenantTransaction").mockImplementation(async (ctx, fn) => {
      seenOrgs.push(ctx.orgId);
      return fn({
        async query(sql) {
          if (sql.includes("COUNT(*)")) return [{ total: "0" }] as never[];
          return [] as never[];
        },
      });
    });

    try {
      await listStock(ctxA, {});
      await listPurchaseOrders(ctxB, {});
      expect(seenOrgs).toEqual(["org_stockroom_alpha", "org_stockroom_beta"]);
    } finally {
      spy.mockRestore();
    }
  });
});
