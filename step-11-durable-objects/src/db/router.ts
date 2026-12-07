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
 * Resolves the Postgres connection string for the caller's isolation tier:
 * - `"shared"` -> `env.HYPERDRIVE` (or `env.DATABASE_URL` in local scripts/dev)
 * - `"enterprise"` -> `env.HYPERDRIVE_ENTERPRISE` (or `env.ENTERPRISE_DATABASE_URL`)
 *
 * Fails closed when an enterprise tenant's dedicated binding is unconfigured—never
 * falls back from an enterprise tenant to the shared database.
 */
export function resolveTenantDatabaseRoute(ctx: TenantDatabaseContext): TenantDatabaseRoute {
  const orgId = ctx.orgId?.trim();
  if (!orgId) {
    throw new SalesDatabaseError(
      "TENANT_CONTEXT_REQUIRED",
      "Verified company context is required before routing database access.",
    );
  }

  const tier: IsolationTier = ctx.tier === "enterprise" ? "enterprise" : "shared";
  const dbBindingName: DbBindingName =
    ctx.dbBindingName === "HYPERDRIVE_ENTERPRISE" || tier === "enterprise"
      ? "HYPERDRIVE_ENTERPRISE"
      : "HYPERDRIVE";

  if (dbBindingName === "HYPERDRIVE_ENTERPRISE") {
    const enterpriseHyperdrive = env.HYPERDRIVE_ENTERPRISE?.connectionString?.trim();
    if (enterpriseHyperdrive) {
      return {
        orgId,
        tier: "enterprise",
        dbBindingName,
        connectionString: enterpriseHyperdrive,
        viaHyperdrive: true,
      };
    }

    const enterpriseDirect = env.ENTERPRISE_DATABASE_URL?.trim();
    if (enterpriseDirect) {
      return {
        orgId,
        tier: "enterprise",
        dbBindingName,
        connectionString: enterpriseDirect,
        viaHyperdrive: false,
      };
    }

    throw new SalesDatabaseError(
      "DATABASE_UNAVAILABLE",
      "Dedicated enterprise database binding (HYPERDRIVE_ENTERPRISE) is not configured for this company.",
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

  const sharedDirect = env.DATABASE_URL?.trim();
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
