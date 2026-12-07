import { describe, expect, it } from "vitest";
import prompts from "../evals/prompts.json";
import { createServer } from "../src/server.js";

const VALID_WIDGET_URIS = new Set([
  "ui://stockroom/kpi-card.html",
  "ui://stockroom/orders-table.html",
  "ui://stockroom/sales-chart.html",
  "ui://stockroom/order-form.html",
  "ui://stockroom/task-status.html",
]);

describe("Step 19 evals/prompts.json manifest", () => {
  it("contains 20 realistic dashboard prompts covering all 5 widgets and registered tools", () => {
    expect(prompts).toHaveLength(20);

    const server = createServer() as unknown as {
      _registeredTools?: Record<string, unknown>;
    };
    const registeredToolNames = new Set(Object.keys(server._registeredTools ?? {}));
    expect(registeredToolNames.size).toBeGreaterThanOrEqual(30);
    expect(registeredToolNames.has("get_sales_kpis")).toBe(true);

    const seenIds = new Set<string>();
    const seenWidgets = new Set<string>();
    for (const item of prompts) {
      expect(seenIds.has(item.id)).toBe(false);
      seenIds.add(item.id);
      expect(["sales_manager", "sales_staff"]).toContain(item.role);
      expect(item.prompt.trim().length).toBeGreaterThan(10);
      expect(registeredToolNames.has(item.expectedTool)).toBe(true);
      if (item.expectedWidget !== null) {
        expect(VALID_WIDGET_URIS.has(item.expectedWidget)).toBe(true);
        seenWidgets.add(item.expectedWidget);
      }
    }

    for (const uri of VALID_WIDGET_URIS) {
      expect(seenWidgets.has(uri)).toBe(true);
    }
  });
});
