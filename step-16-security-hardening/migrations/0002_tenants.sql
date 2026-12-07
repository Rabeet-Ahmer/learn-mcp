-- D1 control-plane tenant registry: maps each organization to its isolation tier
-- (`shared` or `enterprise`) and its Hyperdrive binding name (`HYPERDRIVE` or `HYPERDRIVE_ENTERPRISE`).

CREATE TABLE IF NOT EXISTS "tenants" (
  "org_id" text NOT NULL PRIMARY KEY REFERENCES "organization" ("id") ON DELETE CASCADE,
  "tier" text NOT NULL DEFAULT 'shared' CHECK ("tier" IN ('shared', 'enterprise')),
  "db_binding_name" text NOT NULL DEFAULT 'HYPERDRIVE',
  "created_at" text NOT NULL,
  "updated_at" text NOT NULL
);

CREATE INDEX IF NOT EXISTS "tenants_tier_idx" ON "tenants" ("tier");

-- Backfill any existing organizations in AUTH_DB to the default shared tier.
INSERT OR IGNORE INTO "tenants" ("org_id", "tier", "db_binding_name", "created_at", "updated_at")
SELECT
  "id",
  'shared',
  'HYPERDRIVE',
  COALESCE("createdAt", datetime('now')),
  COALESCE("createdAt", datetime('now'))
FROM "organization";
