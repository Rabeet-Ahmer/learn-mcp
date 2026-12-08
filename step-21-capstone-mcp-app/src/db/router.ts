import { env } from "cloudflare:workers";
import type { DbBindingName } from "../tenant/context.js";
import type { IsolationTier } from "../tenant/helpers.js";
import { SalesDatabaseError } from "./client.js";

export interface TenantDatabaseRoute {
  orgId: string;
  tier: IsolationTier;
  dbBindingName: DbBindingName;
  connectionString: string;
  viaHyperdrive: boolean;
}

export interface TenantDatabaseContext {
  orgId: string;
  tier?: IsolationTier;
  dbBindingName?: DbBindingName;
}

/**
 * Resolves the Postgres connection string for the caller's tenant via
 * `env.HYPERDRIVE` (or `env.DATABASE_URL` in local CLI scripts).
 */
export function resolveTenantDatabaseRoute(ctx: TenantDatabaseContext): TenantDatabaseRoute {
  const orgId = ctx.orgId?.trim();
  if (!orgId) {
    throw new SalesDatabaseError(
      "TENANT_CONTEXT_REQUIRED",
      "Verified company context is required before routing database access.",
    );
  }

  const sharedHyperdrive = env.HYPERDRIVE?.connectionString?.trim();
  if (sharedHyperdrive) {
    return {
      orgId,
      tier: "shared",
      dbBindingName: "HYPERDRIVE",
      connectionString: sharedHyperdrive,
      viaHyperdrive: true,
    };
  }

  const sharedDirect = (env as unknown as Record<string, string | undefined>).DATABASE_URL?.trim();
  if (sharedDirect) {
    return {
      orgId,
      tier: "shared",
      dbBindingName: "HYPERDRIVE",
      connectionString: sharedDirect,
      viaHyperdrive: false,
    };
  }

  throw new SalesDatabaseError(
    "DATABASE_UNAVAILABLE",
    "Shared Neon database connection (HYPERDRIVE) is not configured.",
  );
}
