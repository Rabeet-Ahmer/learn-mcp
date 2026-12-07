import { getMcpAuthContext } from "agents/mcp/server";
import type { JWTPayload } from "jose";
import {
  type CompanyRole,
  createTenantEnvelope,
  type IsolationTier,
  type TenantEnvelope,
} from "./helpers.js";
export type { CompanyRole, IsolationTier, TenantEnvelope };
export { createTenantEnvelope };

export const ALLOWED_DB_BINDINGS = ["HYPERDRIVE", "HYPERDRIVE_ENTERPRISE"] as const;
export type DbBindingName = (typeof ALLOWED_DB_BINDINGS)[number];

export interface TenantContext {
  orgId: string;
  userId: string;
  role: CompanyRole;
  tier: IsolationTier;
  dbBindingName: DbBindingName;
  scopes: string[];
  clientId: string;
  requestId: string;
  origin?: string;
}

export type ResolveTenantResult =
  | { ok: true; context: TenantContext }
  | { ok: false; status: 401 | 403; error: string };

export interface CompanyMemberRecord {
  userId: string;
  name: string;
  email: string;
  role: CompanyRole;
  joinedAt: string;
}

export interface UserCompanyMembership {
  orgId: string;
  name: string;
  slug: string;
  role: CompanyRole;
  tier: IsolationTier;
  isActiveTokenCompany: boolean;
}

/** Normalizes Better Auth organization roles (`owner`, `admin`, `member`) to `admin` or `member`. */
export function normalizeCompanyRole(rawRole: string): CompanyRole {
  return rawRole === "owner" || rawRole === "admin" ? "admin" : "member";
}

/** Validates isolation tier from D1, defaulting safely to `shared`. */
export function normalizeIsolationTier(rawTier: string | null | undefined): IsolationTier {
  return rawTier === "enterprise" ? "enterprise" : "shared";
}

/** Validates database binding name against the static allowlist in `wrangler.jsonc`. */
export function normalizeDbBindingName(
  rawBinding: string | null | undefined,
  tier: IsolationTier,
): DbBindingName {
  if (rawBinding === "HYPERDRIVE_ENTERPRISE" && tier === "enterprise") {
    return "HYPERDRIVE_ENTERPRISE";
  }
  if (rawBinding === "HYPERDRIVE" && tier === "shared") {
    return "HYPERDRIVE";
  }
  return tier === "enterprise" ? "HYPERDRIVE_ENTERPRISE" : "HYPERDRIVE";
}

/**
 * Resolves the single authoritative `TenantContext` for an incoming `/mcp` request:
 * 1. Reads `sub` (userId) and `org_id` (company) exclusively from the verified JWT.
 * 2. Re-checks live membership and current role in D1 (`member`), so removed or
 *    demoted users lose access on the very next request.
 * 3. Reads the company's isolation tier and Hyperdrive binding from `tenants`.
 */
export async function resolveTenantContext(
  db: D1Database,
  claims: JWTPayload,
  requestId: string = crypto.randomUUID(),
  origin?: string,
): Promise<ResolveTenantResult> {
  const userId = typeof claims.sub === "string" ? claims.sub.trim() : "";
  const orgId = typeof claims.org_id === "string" ? claims.org_id.trim() : "";
  const clientId =
    typeof claims.azp === "string"
      ? claims.azp
      : typeof claims.client_id === "string"
        ? claims.client_id
        : "";

  if (!userId || !orgId) {
    return {
      ok: false,
      status: 401,
      error:
        "Access token is missing required user or company claims. Re-authenticate and select a company.",
    };
  }

  const row = await db
    .prepare(
      `SELECT m.role AS role, t.tier AS tier, t.db_binding_name AS dbBindingName
       FROM member m
       LEFT JOIN tenants t ON t.org_id = m.organizationId
       WHERE m.organizationId = ? AND m.userId = ?
       LIMIT 1`,
    )
    .bind(orgId, userId)
    .first<{ role: string; tier: string | null; dbBindingName: string | null }>();

  if (!row) {
    return {
      ok: false,
      status: 403,
      error: "You are no longer a member of the company bound to this token.",
    };
  }

  const tier = normalizeIsolationTier(row.tier);
  const dbBindingName = normalizeDbBindingName(row.dbBindingName, tier);

  const scopeClaim = typeof claims.scope === "string" ? claims.scope : "";
  const scopes = scopeClaim
    .split(/\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  return {
    ok: true,
    context: {
      orgId,
      userId,
      role: normalizeCompanyRole(row.role),
      tier,
      dbBindingName,
      scopes,
      clientId,
      requestId,
      ...(origin ? { origin } : {}),
    },
  };
}

/**
 * Reads the verified `TenantContext` for the current MCP tool, resource, or prompt
 * handler from `AsyncLocalStorage` populated by `createMcpHandler`.
 */
export function requireTenantContext(): TenantContext {
  const props = getMcpAuthContext()?.props;
  if (
    !props ||
    typeof props.userId !== "string" ||
    props.userId.length === 0 ||
    typeof props.orgId !== "string" ||
    props.orgId.length === 0 ||
    (props.role !== "admin" && props.role !== "member") ||
    (props.tier !== "shared" && props.tier !== "enterprise") ||
    (props.dbBindingName !== "HYPERDRIVE" && props.dbBindingName !== "HYPERDRIVE_ENTERPRISE") ||
    typeof props.requestId !== "string" ||
    props.requestId.length === 0
  ) {
    throw new Error("Authenticated tenant context is required for this operation.");
  }

  return {
    orgId: props.orgId,
    userId: props.userId,
    role: props.role,
    tier: props.tier,
    dbBindingName: props.dbBindingName,
    scopes: Array.isArray(props.scopes) ? (props.scopes as string[]) : [],
    clientId: typeof props.clientId === "string" ? props.clientId : "",
    requestId: props.requestId,
    ...(typeof props.origin === "string" && props.origin.length > 0
      ? { origin: props.origin }
      : {}),
  };
}

/** Builds a `TenantEnvelope` from the active request's `TenantContext`. */
export function currentTenantEnvelope(): TenantEnvelope {
  return createTenantEnvelope(requireTenantContext());
}

/** Lists all members belonging to the caller's verified company from D1. */
export async function listCompanyMembers(
  db: D1Database,
  orgId: string,
): Promise<CompanyMemberRecord[]> {
  const result = await db
    .prepare(
      `SELECT m.userId as userId, u.name as name, u.email as email, m.role as role, m.createdAt as joinedAt
       FROM member m
       INNER JOIN "user" u ON u.id = m.userId
       WHERE m.organizationId = ?
       ORDER BY m.createdAt ASC`,
    )
    .bind(orgId)
    .all<{
      userId: string;
      name: string;
      email: string;
      role: string;
      joinedAt: string;
    }>();

  return result.results.map((row) => ({
    userId: row.userId,
    name: row.name,
    email: row.email,
    role: normalizeCompanyRole(row.role),
    joinedAt: String(row.joinedAt),
  }));
}

/** Lists all companies the verified user belongs to in D1, marking the token's active company. */
export async function listUserCompanies(
  db: D1Database,
  userId: string,
  activeOrgId: string,
): Promise<UserCompanyMembership[]> {
  const result = await db
    .prepare(
      `SELECT
         o.id AS orgId,
         o.name AS name,
         o.slug AS slug,
         m.role AS role,
         t.tier AS tier
       FROM member m
       INNER JOIN organization o ON o.id = m.organizationId
       LEFT JOIN tenants t ON t.org_id = o.id
       WHERE m.userId = ?
       ORDER BY m.createdAt ASC`,
    )
    .bind(userId)
    .all<{
      orgId: string;
      name: string;
      slug: string;
      role: string;
      tier: string | null;
    }>();

  return result.results.map((row) => ({
    orgId: row.orgId,
    name: row.name,
    slug: row.slug,
    role: normalizeCompanyRole(row.role),
    tier: normalizeIsolationTier(row.tier),
    isActiveTokenCompany: row.orgId === activeOrgId,
  }));
}
