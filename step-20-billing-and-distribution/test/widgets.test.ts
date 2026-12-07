import { describe, expect, it } from "vitest";
import {
  kpiCardHtml,
  orderFormHtml,
  ordersTableHtml,
  planUsageHtml,
  salesChartHtml,
  taskStatusHtml,
} from "../src/widgets/generated.js";

const widgets = [
  ["kpiCard", kpiCardHtml],
  ["ordersTable", ordersTableHtml],
  ["salesChart", salesChartHtml],
  ["orderForm", orderFormHtml],
  ["taskStatus", taskStatusHtml],
  ["planUsage", planUsageHtml],
] as const;

describe("generated widget HTML", () => {
  it("loads the ext-apps bridge before the widget app", () => {
    for (const [name, html] of widgets) {
      // Both scripts must use type="module". Classic scripts run during parsing
      // while module scripts are deferred, so mixing the two would boot the app
      // before globalThis.ExtApps exists. (This is exactly the bug that produced
      // blank widgets in the host, so keep the regression test.)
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
