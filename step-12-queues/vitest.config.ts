import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest(async () => {
      // Provide placeholder local connection strings so Miniflare can bind Hyperdrive
      // in sandboxed/CI Vitest runs without embedding real credentials in wrangler.jsonc.
      process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??=
        "postgresql://stockroom_connector:vitest-placeholder@127.0.0.1:5432/neondb";
      process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE ??=
        "postgresql://stockroom_connector:vitest-placeholder@127.0.0.1:5432/stockroom_enterprise";
      const migrationsPath = path.join(import.meta.dirname, "migrations");
      const migrations = await readD1Migrations(migrationsPath);
      return {
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            BETTER_AUTH_SECRET: "test-secret-0123456789abcdef0123456789abcdef",
            TEST_MIGRATIONS: migrations,
            // No network in CI: use the deterministic stand-in for embeddings and
            // lower the acceptance threshold to match its lower score range.
            EMBEDDING_MODE: "deterministic",
            RETRIEVAL_ABSTAIN_THRESHOLD: "0.4",
          },
        },
      };
    }),
  ],
  test: {
    // First-test workerd/module cold start on Windows can exceed the 5s default.
    testTimeout: 15000,
    hookTimeout: 20000,
  },
});
