import { Client, type QueryResultRow } from "pg";
import { withSpan } from "../observability/tracing.js";
import { resolveTenantDatabaseRoute, type TenantDatabaseContext } from "./router.js";

export type SalesDatabaseErrorCode =
  | "DATABASE_UNAVAILABLE"
  | "TENANT_CONTEXT_REQUIRED"
  | "DUPLICATE_RECORD"
  | "FOREIGN_KEY_VIOLATION"
  | "CONSTRAINT_VIOLATION"
  | "POLICY_DENIED"
  | "QUERY_ERROR";

/**
 * Typed domain error whose message is always safe and actionable for the model.
 * Never embeds raw database row values, connection strings, or Postgres DETAIL strings.
 */
export class SalesDatabaseError extends Error {
  readonly code: SalesDatabaseErrorCode;

  constructor(code: SalesDatabaseErrorCode, message: string) {
    super(message);
    this.name = "SalesDatabaseError";
    this.code = code;
  }
}

export interface QueryRunner {
  query<Row extends QueryResultRow = QueryResultRow>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<Row[]>;
}

export type TenantScope = TenantDatabaseContext;

/** Maps raw `pg` errors to sanitized, recoverable domain errors without leaking row values. */
export function mapPgError(error: unknown): SalesDatabaseError {
  if (error instanceof SalesDatabaseError) {
    return error;
  }

  const pgCode =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code ?? "")
      : "";

  switch (pgCode) {
    case "23505":
      return new SalesDatabaseError(
        "DUPLICATE_RECORD",
        "A record with that unique reference already exists for this company.",
      );
    case "23503":
      return new SalesDatabaseError(
        "FOREIGN_KEY_VIOLATION",
        "Referenced customer or product was not found for this company.",
      );
    case "23514":
    case "22P02":
      return new SalesDatabaseError(
        "CONSTRAINT_VIOLATION",
        "Input violated a database constraint or type format. Check dates, quantities, and status values.",
      );
    case "42501":
      return new SalesDatabaseError(
        "POLICY_DENIED",
        "Database role permissions or row-level security policy denied this operation.",
      );
    default:
      // Log only the non-sensitive SQLSTATE code so row payloads never reach logs.
      console.error("Neon query error", pgCode || "unknown");
      return new SalesDatabaseError(
        "QUERY_ERROR",
        "Failed to query the Neon sales database. Check database connectivity and retry.",
      );
  }
}

async function runTenantTransaction<T>(
  ctx: TenantScope,
  callback: (tx: QueryRunner) => Promise<T>,
): Promise<T> {
  const route = resolveTenantDatabaseRoute(ctx);
  const client = new Client({ connectionString: route.connectionString });

  const runner: QueryRunner = {
    async query<Row extends QueryResultRow = QueryResultRow>(
      sql: string,
      params: readonly unknown[] = [],
    ): Promise<Row[]> {
      const result = await client.query<Row>(sql, [...params]);
      return result.rows;
    },
  };

  try {
    await client.connect();
    await client.query("BEGIN");
    // Transaction-local setting (`is_local = true`) guarantees pooled Hyperdrive
    // connections never carry app.tenant_id across transactions on either tier.
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [route.orgId]);
    const outcome = await callback(runner);
    await client.query("COMMIT");
    return outcome;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw mapPgError(error);
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * Test-stubbable wrapper around tenant-scoped Neon transactions so Vitest can
 * exercise tool handlers in the Workers sandbox without external network sockets.
 */
export const neonDb = {
  withTenantTransaction<T>(
    ctx: TenantScope,
    fn: (tx: QueryRunner) => Promise<T>,
  ): Promise<T> {
    return runTenantTransaction(ctx, fn);
  },
};

/**
 * Executes `fn` inside a single PostgreSQL transaction routed to the caller's
 * tier database (shared or dedicated enterprise) with `app.tenant_id` bound
 * locally to `ctx.orgId`.
 */
export function forTenant<T>(
  ctx: TenantScope,
  fn: (tx: QueryRunner) => Promise<T>,
): Promise<T> {
  return withSpan(
    {
      name: "db.neon.transaction",
      component: "db",
      orgId: ctx.orgId,
      tier: ctx.tier,
      attributes: { dbBindingName: ctx.dbBindingName },
    },
    () => neonDb.withTenantTransaction(ctx, fn),
  );
}
