import { loadVar, requireVar } from "./env-loader.ts";
import { migrateDatabase } from "./migrate.ts";

interface MigrationTarget {
  label: string;
  url: string;
}

function collectTenantDatabases(): MigrationTarget[] {
  const targets: MigrationTarget[] = [
    {
      label: "shared (HYPERDRIVE)",
      url: requireVar(
        "DATABASE_URL",
        "Set the owner-role shared Neon connection string (DATABASE_URL) in .dev.vars or your shell.",
      ),
    },
  ];

  const enterpriseUrl = loadVar("ENTERPRISE_DATABASE_URL");
  if (enterpriseUrl) {
    targets.push({
      label: "enterprise (HYPERDRIVE_ENTERPRISE)",
      url: enterpriseUrl,
    });
  }

  const extra = loadVar("TENANT_DATABASE_URLS");
  if (extra) {
    for (const entry of extra.split(",")) {
      const trimmed = entry.trim();
      if (!trimmed) continue;
      const eq = trimmed.indexOf("=");
      if (eq > 0) {
        targets.push({
          label: trimmed.slice(0, eq).trim(),
          url: trimmed.slice(eq + 1).trim(),
        });
      }
    }
  }

  return targets;
}

async function migrateAllTenantDatabases(): Promise<void> {
  const targets = collectTenantDatabases();
  console.log(`Applying numbered migrations across ${targets.length} tenant database(s)...`);

  for (const target of targets) {
    await migrateDatabase(target.url, target.label);
  }

  console.log(`\nAll ${targets.length} tenant database(s) are up to date.`);
}

migrateAllTenantDatabases().catch((error) => {
  console.error("Multi-tenant migration failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
