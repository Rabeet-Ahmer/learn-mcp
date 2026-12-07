import { checkBackgroundBillingEntitlement } from "../billing/guard.js";
import {
  type CompanyRole,
  type DbBindingName,
  normalizeCompanyRole,
  normalizeDbBindingName,
  normalizeIsolationTier,
} from "../tenant/context.js";
import type { IsolationTier } from "../tenant/helpers.js";

/** The isolation route a Workflow needs before it can talk to Neon's database for a company. */
export interface ReportTenantRoute {
  orgId: string;
  tier: IsolationTier;
  dbBindingName: DbBindingName;
}

/** A verified person acting for a company, re-read from D1 rather than trusted from the token. */
export interface ReportActor extends ReportTenantRoute {
  userId: string;
  role: CompanyRole;
}

export type ReportActorLookup =
  | { ok: true; actor: ReportActor }
  | { ok: false; reason: string };

export type PublishAuthority =
  | { ok: true; approverRole: CompanyRole }
  | { ok: false; reason: string };

interface TenantRouteRow {
  tier: string | null;
  dbBindingName: string | null;
}

interface ActorRow extends TenantRouteRow {
  role: string;
}

interface MemberRoleRow {
  userId: string;
  role: string;
}

/**
 * Reads a company's isolation tier and Hyperdrive binding from the D1 tenant
 * registry. The route is needed even after the starter has been removed, so a
 * Workflow can still record a refusal in that company's database.
 */
export async function lookupReportTenantRoute(
  authDb: D1Database,
  orgId: string,
): Promise<ReportTenantRoute> {
  const row = await authDb
    .prepare(
      `SELECT t.tier AS tier, t.db_binding_name AS dbBindingName
       FROM tenants t
       WHERE t.org_id = ?
       LIMIT 1`,
    )
    .bind(orgId)
    .first<TenantRouteRow>();

  const tier = normalizeIsolationTier(row?.tier);
  return {
    orgId,
    tier,
    dbBindingName: normalizeDbBindingName(row?.dbBindingName, tier),
  };
}

/**
 * Re-checks live membership and the current role in D1. A Workflow runs long
 * after the request that started it, so the token's role is never trusted.
 */
export async function lookupReportActor(
  authDb: D1Database,
  orgId: string,
  userId: string,
): Promise<ReportActorLookup> {
  const row = await authDb
    .prepare(
      `SELECT m.role AS role, t.tier AS tier, t.db_binding_name AS dbBindingName
       FROM member m
       LEFT JOIN tenants t ON t.org_id = m.organizationId
       WHERE m.organizationId = ? AND m.userId = ?
       LIMIT 1`,
    )
    .bind(orgId, userId)
    .first<ActorRow>();

  if (!row) {
    return {
      ok: false,
      reason: "The user who started this report is no longer a member of this company.",
    };
  }

  const billing = await checkBackgroundBillingEntitlement(authDb, orgId);
  if (!billing.ok) {
    return {
      ok: false,
      reason: billing.reason,
    };
  }

  const tier = normalizeIsolationTier(row.tier);
  return {
    ok: true,
    actor: {
      orgId,
      userId,
      role: normalizeCompanyRole(row.role),
      tier,
      dbBindingName: normalizeDbBindingName(row.dbBindingName, tier),
    },
  };
}

/**
 * The last authority check before a report becomes visible. Both rights must
 * still hold at publish time:
 * - the approver is still an admin of the company, and
 * - the person who started the run is still a member.
 *
 * If either right was lost, the caller refuses the report with a reason safe to
 * show the model. This is what the step 13 checklist calls "authority at run time".
 */
export async function evaluatePublishAuthority(
  authDb: D1Database,
  orgId: string,
  approverUserId: string,
  starterUserId: string,
): Promise<PublishAuthority> {
  const rows = await authDb
    .prepare(
      `SELECT userId, role
       FROM member
       WHERE organizationId = ? AND userId IN (?, ?)`,
    )
    .bind(orgId, approverUserId, starterUserId)
    .all<MemberRoleRow>();

  const roles = new Map(rows.results.map((row) => [row.userId, row.role]));
  const approverRoleRaw = roles.get(approverUserId);
  if (approverRoleRaw === undefined) {
    return {
      ok: false,
      reason:
        "The approver is no longer a member of this company, so the report was not published.",
    };
  }

  const approverRole = normalizeCompanyRole(approverRoleRaw);
  if (approverRole !== "admin") {
    return {
      ok: false,
      reason:
        "The approver is no longer an admin of this company, so the report was not published.",
    };
  }

  if (!roles.has(starterUserId)) {
    return {
      ok: false,
      reason:
        "The user who started the report is no longer a member of this company, so the report was not published.",
    };
  }

  return { ok: true, approverRole };
}
