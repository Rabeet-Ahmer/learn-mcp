import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "pg";
import { maskConnectionString, requireVar } from "./env-loader.ts";

interface MigrationRecord {
  filename: string;
  checksum: string;
}

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

/** Runs all numbered `.sql` migrations in `db/migrations/` against a single Postgres database. */
export async function migrateDatabase(databaseUrl: string, label = "shared"): Promise<void> {
  console.log(`\n=== [${label}] Connecting as owner role to: ${maskConnectionString(databaseUrl)} ===`);

  const migrationsDir = path.resolve(import.meta.dirname, "..", "db", "migrations");
  const entries = await readdir(migrationsDir, { withFileTypes: true });
  const sqlFiles = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  if (sqlFiles.length === 0) {
    console.log(`[${label}] No SQL migration files found in db/migrations/.`);
    return;
  }

  const client = new Client({ connectionString: databaseUrl });
  await client.connect();

  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        filename TEXT PRIMARY KEY,
        checksum TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    const appliedResult = await client.query<MigrationRecord>(
      "SELECT filename, checksum FROM public.schema_migrations ORDER BY filename ASC",
    );
    const appliedByFile = new Map(
      appliedResult.rows.map((row) => [row.filename, row.checksum]),
    );

    let appliedCount = 0;

    for (const filename of sqlFiles) {
      const fullPath = path.join(migrationsDir, filename);
      const sql = await readFile(fullPath, "utf8");
      const checksum = sha256(sql);

      const existingChecksum = appliedByFile.get(filename);
      if (existingChecksum !== undefined) {
        if (existingChecksum !== checksum) {
          throw new Error(
            `[${label}] Migration "${filename}" was modified after being applied (expected checksum ${existingChecksum}, got ${checksum}). Create a new numbered migration instead of editing an applied one.`,
          );
        }
        console.log(`[${label}] SKIP  ${filename} (already applied)`);
        continue;
      }

      console.log(`[${label}] APPLY ${filename} ...`);
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query(
          "INSERT INTO public.schema_migrations (filename, checksum) VALUES ($1, $2)",
          [filename, checksum],
        );
        await client.query("COMMIT");
        appliedCount += 1;
        console.log(`[${label}] DONE  ${filename}`);
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }

    const totalResult = await client.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM public.schema_migrations",
    );
    console.log(
      `[${label}] Migrations complete: ${appliedCount} applied now, ${totalResult.rows[0]?.count ?? "0"} total recorded in public.schema_migrations.`,
    );
  } finally {
    await client.end();
  }
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  const databaseUrl = requireVar(
    "DATABASE_URL",
    "Set the owner-role Neon connection string in .dev.vars or export DATABASE_URL in your shell.",
  );
  migrateDatabase(databaseUrl, "shared").catch((error) => {
    console.error("Migration failed:", error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
