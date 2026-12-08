import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/billing-unit.test.ts", "test/widgets.test.ts"],
    testTimeout: 15000,
  },
});
