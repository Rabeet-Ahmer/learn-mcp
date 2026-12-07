import { Client } from "pg";
import { loadVar, maskConnectionString, requireVar } from "./env-loader.ts";

const CONNECTOR_ROLE = "stockroom_connector";

function escapePgLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function resolveConnectorPassword(): string {
  const explicit = loadVar("CONNECTOR_PASSWORD");
  if (explicit) {
    return explicit;
  }

  const connectorUrl =
    loadVar("CONNECTOR_DATABASE_URL") ??
    loadVar("CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE");
  if (connectorUrl) {
    const parsed = new URL(connectorUrl);
    if (parsed.password) {
      return decodeURIComponent(parsed.password);
    }
  }

  throw new Error(
    "Set CONNECTOR_PASSWORD or CONNECTOR_DATABASE_URL in .dev.vars or your environment before running db:setup-role.",
  );
}

async function setupConnectorRoleOn(ownerUrl: string, label: string, password: string): Promise<void> {
  console.log(`[${label}] Configuring role "${CONNECTOR_ROLE}" via ${maskConnectionString(ownerUrl)}`);
  const client = new Client({ connectionString: ownerUrl });
  await client.connect();

  try {
    const existing = await client.query<{ rolname: string }>(
      "SELECT rolname FROM pg_roles WHERE rolname = $1",
      [CONNECTOR_ROLE],
    );

    const pwdLiteral = escapePgLiteral(password);
    if (existing.rows.length === 0) {
      await client.query(
        `CREATE ROLE ${CONNECTOR_ROLE} WITH LOGIN PASSWORD ${pwdLiteral} NOCREATEDB NOCREATEROLE`,
      );
    } else {
      await client.query(
        `ALTER ROLE ${CONNECTOR_ROLE} WITH LOGIN PASSWORD ${pwdLiteral} NOCREATEDB NOCREATEROLE`,
      );
    }

    const check = await client.query<{
      rolname: string;
      rolcanlogin: boolean;
      rolsuper: boolean;
      rolcreatedb: boolean;
      rolcreaterole: boolean;
      rolbypassrls: boolean;
    }>(
      `SELECT rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolbypassrls
       FROM pg_roles WHERE rolname = $1`,
      [CONNECTOR_ROLE],
    );

    const row = check.rows[0];
    console.log(`[${label}] Role flags verified:`, row);
    if (!row || !row.rolcanlogin || row.rolsuper || row.rolcreatedb || row.rolcreaterole || row.rolbypassrls) {
      throw new Error(
        `[${label}] Connector role flags do not satisfy least-privilege + NOBYPASSRLS requirements.`,
      );
    }
  } finally {
    await client.end();
  }
}

async function main(): Promise<void> {
  const ownerUrl = requireVar(
    "DATABASE_URL",
    "Set the owner-role Neon connection string in .dev.vars or your environment.",
  );
  const password = resolveConnectorPassword();
  await setupConnectorRoleOn(ownerUrl, "shared", password);

  const enterpriseUrl = loadVar("ENTERPRISE_DATABASE_URL");
  if (enterpriseUrl) {
    await setupConnectorRoleOn(enterpriseUrl, "enterprise", password);
  }
}

main().catch((error) => {
  console.error("Failed to setup connector role:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
