import { describe, expect, it } from "vitest";
import prompts from "../evals/prompts.json";
import { createServer } from "../src/server.js";

const VALID_WIDGET_URIS = new Set([
  "ui://stockroom/orders-table.html",
  "ui://stockroom/sales-chart.html",
  "ui://stockroom/order-form.html",
  "ui://stockroom/task-status.html",
]);

describe("Step 17 evals/prompts.json manifest", () => {
  it("contains 30 realistic prompts with valid roles, widgets, and registered tool names", () => {
    expect(prompts).toHaveLength(30);

    const server = createServer() as unknown as {
      _registeredTools?: Record<string, unknown>;
    };
    const registeredToolNames = new Set(Object.keys(server._registeredTools ?? {}));
    expect(registeredToolNames.size).toBeGreaterThanOrEqual(29);

    const seenIds = new Set<string>();
    for (const item of prompts) {
      expect(seenIds.has(item.id)).toBe(false);
      seenIds.add(item.id);
      expect(["sales_manager", "sales_staff"]).toContain(item.role);
      expect(item.prompt.trim().length).toBeGreaterThan(10);
      expect(registeredToolNames.has(item.expectedTool)).toBe(true);
      if (item.expectedWidget !== null) {
        expect(VALID_WIDGET_URIS.has(item.expectedWidget)).toBe(true);
      }
    }
  });
});
