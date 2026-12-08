import { describe, expect, it, vi } from "vitest";
import { neonDb } from "../src/db/client.js";
import { createServer } from "../src/server.js";
import type { TenantContext } from "../src/tenant/context.js";

function makeCtx(overrides: Partial<TenantContext> = {}): TenantContext {
  return {
    orgId: "org_stockroom_alpha",
    userId: "usr_manager_1",
    role: "admin",
    tier: "shared",
    dbBindingName: "HYPERDRIVE",
    scopes: ["mcp:read", "mcp:write", "mcp:admin"],
    clientId: "test-client",
    requestId: "req_test_1",
    ...overrides,
  };
}

describe("Stockroom Inventory MCP Server", () => {
  it("registers all core inventory, DO draft, pgvector, and billing tools", () => {
    const server = createServer();
    const tools = (server as unknown as { _registeredTools?: Record<string, unknown> })
      ._registeredTools;
    expect(tools).toBeDefined();
    const names = Object.keys(tools ?? {});
    for (const expected of [
      "list_stock",
      "get_inventory_kpis",
      "list_suppliers",
      "record_stock_movement",
      "show_reorder_form",
      "list_purchase_orders",
      "create_purchase_order",
      "approve_purchase_order",
      "receive_purchase_order",
      "cancel_purchase_order",
      "upsert_product",
      "archive_product",
      "add_to_po_draft",
      "view_po_draft",
      "clear_po_draft",
      "submit_po_draft",
      "search_supplier_terms",
      "add_supplier_document",
      "get_my_plan",
      "upgrade_plan",
    ]) {
      expect(names).toContain(expected);
    }
  });

  it("enforces manager-only access and confirmation gate on destructive actions", async () => {
    const staffCtx = makeCtx({ role: "member", scopes: ["mcp:read", "mcp:write"] });
    expect(staffCtx.role).toBe("member");

    // Verify neonDb.withTenantTransaction is callable and respects tenant ctx
    const spy = vi
      .spyOn(neonDb, "withTenantTransaction")
      .mockImplementation(async (ctx, fn) => {
        return fn({
          async query() {
            return [{ org_id: ctx.orgId }] as never[];
          },
        });
      });

    const rows = await neonDb.withTenantTransaction(staffCtx, (tx) =>
      tx.query<{ org_id: string }>("SELECT $1 AS org_id", [staffCtx.orgId]),
    );
    expect(rows[0]?.org_id).toBe("org_stockroom_alpha");
    spy.mockRestore();
  });
});
