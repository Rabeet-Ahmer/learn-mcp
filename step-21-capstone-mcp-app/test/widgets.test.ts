import { describe, expect, it } from "vitest";
import {
  kpiDashboardHtml,
  planUsageHtml,
  poCardHtml,
  reorderFormHtml,
  stockTableHtml,
} from "../src/widgets/generated.js";

const widgets = [
  ["stockTable", stockTableHtml],
  ["reorderForm", reorderFormHtml],
  ["poCard", poCardHtml],
  ["kpiDashboard", kpiDashboardHtml],
  ["planUsage", planUsageHtml],
] as const;

describe("generated widget HTML", () => {
  it("loads the ext-apps bridge before the widget app", () => {
    for (const [name, html] of widgets) {
      const parts = html.split('<script type="module">');
      expect(parts, `${name} should have exactly two module scripts`).toHaveLength(3);

      const bridge = parts[1]!;
      const app = parts[2]!;

      expect(bridge, `${name} bridge should define ExtApps`).toContain("globalThis.ExtApps=");
      expect(bridge, `${name} bridge should close before the app script`).toContain("</script>");
      expect(app, `${name} app should mount React into the root element`).toContain(
        'document.getElementById("root")',
      );
      expect(app, `${name} app should call createRoot`).toContain("createRoot");
    }
  });
});
