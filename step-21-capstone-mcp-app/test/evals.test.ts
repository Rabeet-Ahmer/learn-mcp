import { describe, expect, it } from "vitest";
import manifest from "../evals/prompts.json";
import { createServer } from "../src/server.js";

const VALID_SCREENS = new Set([
  "kpi-dashboard",
  "stock-table",
  "reorder-form",
  "po-card",
  "plan-usage",
]);

describe("Step 21 evals/prompts.json manifest", () => {
  it("contains 25 realistic prompts covering all 5 screens and registered tools", () => {
    expect(manifest.prompts).toHaveLength(25);

    const server = createServer() as unknown as {
      _registeredTools?: Record<string, unknown>;
    };
    const registeredToolNames = new Set(Object.keys(server._registeredTools ?? {}));
    expect(registeredToolNames.has("get_inventory_kpis")).toBe(true);

    const seenIds = new Set<number>();
    const seenScreens = new Set<string>();
    for (const item of manifest.prompts) {
      expect(seenIds.has(item.id)).toBe(false);
      seenIds.add(item.id);
      expect(["staff", "manager"]).toContain(item.role);
      expect(item.prompt.trim().length).toBeGreaterThan(10);
      expect(registeredToolNames.has(item.expectedTool)).toBe(true);
      if (item.expectedScreen !== "none") {
        expect(VALID_SCREENS.has(item.expectedScreen)).toBe(true);
        seenScreens.add(item.expectedScreen);
      }
    }

    for (const screen of VALID_SCREENS) {
      expect(seenScreens.has(screen)).toBe(true);
    }
  });
});
