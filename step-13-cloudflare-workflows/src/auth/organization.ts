import { createAuth } from "./config.js";
import type { CompanyRole, TenantContext } from "../tenant/context.js";

export interface CompanyInvitationResult {
  invitationId: string;
  orgId: string;
  email: string;
  role: CompanyRole;
  status: string;
  expiresAt: string;
}

export interface RemoveMemberResult {
  removedUserId: string;
  removedEmail: string;
  removedRole: CompanyRole;
  orgId: string;
}

export interface RegisterCompanySsoResult {
  id: string;
  providerId: string;
  organizationId: string;
  issuer: string;
  domain: string;
}

const INVITATION_TTL_MS = 48 * 60 * 60 * 1000;

/**
 * Invites a user to the caller's verified company (`ctx.orgId`) using Better Auth's
 * organization plugin `invitation` model. If the email already belongs to a member
 * of this company, throws an actionable error.
 */
export async function inviteCompanyMember(params: {
  env: Env;
  origin: string;
  ctx: TenantContext;
  email: string;
  role: CompanyRole;
}): Promise<CompanyInvitationResult> {
  const { env, origin, ctx, role } = params;
  const normalizedEmail = params.email.trim().toLowerCase();

  const existingMember = await env.AUTH_DB.prepare(
    `SELECT m.id
     FROM member m
     INNER JOIN "user" u ON u.id = m.userId
     WHERE m.organizationId = ? AND lower(u.email) = ?
     LIMIT 1`,
  )
    .bind(ctx.orgId, normalizedEmail)
    .first<{ id: string }>();

  if (existingMember) {
    throw new Error(`User "${normalizedEmail}" is already a member of this company.`);
  }

  const auth = createAuth(env, origin);
  const baCtx = await auth.$context;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + INVITATION_TTL_MS);

  const created = await baCtx.adapter.create<{
    id: string;
    organizationId: string;
    email: string;
    role: string;
    status: string;
    expiresAt: Date | string;
    createdAt: Date | string;
    inviterId: string;
  }>({
    model: "invitation",
    data: {
      organizationId: ctx.orgId,
      email: normalizedEmail,
      role,
      status: "pending",
      expiresAt,
      createdAt: now,
      inviterId: ctx.userId,
    },
  });

  return {
    invitationId: created.id,
    orgId: created.organizationId,
    email: created.email,
    role: created.role === "admin" || created.role === "owner" ? "admin" : "member",
    status: created.status,
    expiresAt:
      created.expiresAt instanceof Date
        ? created.expiresAt.toISOString()
        : String(created.expiresAt),
  };
}

/**
 * Removes a member from the caller's verified company (`ctx.orgId`) via Better Auth's
 * organization adapter and clears their active company session + OAuth tokens for that
 * company so their very next `/mcp` call fails immediately.
 */
export async function removeCompanyMember(params: {
  env: Env;
  origin: string;
  ctx: TenantContext;
  memberUserId?: string;
  memberEmail?: string;
}): Promise<RemoveMemberResult> {
  const { env, origin, ctx, memberUserId, memberEmail } = params;

  const target = memberUserId
    ? await env.AUTH_DB.prepare(
        `SELECT m.id AS memberId, m.userId AS userId, m.role AS role, u.email AS email
         FROM member m
         INNER JOIN "user" u ON u.id = m.userId
         WHERE m.organizationId = ? AND m.userId = ?
         LIMIT 1`,
      )
        .bind(ctx.orgId, memberUserId.trim())
        .first<{ memberId: string; userId: string; role: string; email: string }>()
    : await env.AUTH_DB.prepare(
        `SELECT m.id AS memberId, m.userId AS userId, m.role AS role, u.email AS email
         FROM member m
         INNER JOIN "user" u ON u.id = m.userId
         WHERE m.organizationId = ? AND lower(u.email) = ?
         LIMIT 1`,
      )
        .bind(ctx.orgId, memberEmail!.trim().toLowerCase())
        .first<{ memberId: string; userId: string; role: string; email: string }>();

  if (!target) {
    throw new Error("Member not found in this company.");
  }

  const normalizedRole: CompanyRole =
    target.role === "owner" || target.role === "admin" ? "admin" : "member";

  if (normalizedRole === "admin") {
    const adminCountRow = await env.AUTH_DB.prepare(
      `SELECT COUNT(*) AS count
       FROM member
       WHERE organizationId = ? AND role IN ('owner', 'admin')`,
    )
      .bind(ctx.orgId)
      .first<{ count: number }>();

    if ((adminCountRow?.count ?? 0) <= 1) {
      throw new Error(
        "Cannot remove the last admin from this company. Promote another member to admin first.",
      );
    }
  }

  const auth = createAuth(env, origin);
  const baCtx = await auth.$context;

  await baCtx.adapter.delete({
    model: "member",
    where: [
      { field: "id", value: target.memberId },
      { field: "organizationId", value: ctx.orgId },
    ],
  });

  // Clear activeOrganizationId on any browser sessions for this company and revoke OAuth tokens
  // bound to this company so both session cookies and bearer tokens lose access immediately.
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare(
      "UPDATE session SET activeOrganizationId = NULL WHERE userId = ? AND activeOrganizationId = ?",
    ).bind(target.userId, ctx.orgId),
    env.AUTH_DB.prepare(
      "UPDATE oauthAccessToken SET revoked = ? WHERE userId = ? AND referenceId = ? AND revoked IS NULL",
    ).bind(new Date().toISOString(), target.userId, ctx.orgId),
    env.AUTH_DB.prepare(
      "UPDATE oauthRefreshToken SET revoked = ? WHERE userId = ? AND referenceId = ? AND revoked IS NULL",
    ).bind(new Date().toISOString(), target.userId, ctx.orgId),
  ]);

  return {
    removedUserId: target.userId,
    removedEmail: target.email,
    removedRole: normalizedRole,
    orgId: ctx.orgId,
  };
}

/**
 * Links an OIDC identity provider to the caller's verified company (`ctx.orgId`)
 * using Better Auth's `ssoProvider` model. Never returns `clientSecret`.
 */
export async function registerCompanyOidcProvider(params: {
  env: Env;
  origin: string;
  ctx: TenantContext;
  providerId: string;
  issuer: string;
  domain: string;
  clientId: string;
  clientSecret: string;
  discoveryEndpoint: string;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  userInfoEndpoint?: string;
  jwksEndpoint?: string;
}): Promise<RegisterCompanySsoResult> {
  const { env, origin, ctx } = params;
  const auth = createAuth(env, origin);
  const baCtx = await auth.$context;

  const existing = await baCtx.adapter.findOne<{ id: string }>({
    model: "ssoProvider",
    where: [{ field: "providerId", value: params.providerId }],
  });
  if (existing) {
    throw new Error(`SSO provider "${params.providerId}" already exists.`);
  }

  const oidcConfig = {
    issuer: params.issuer,
    pkce: true,
    clientId: params.clientId,
    clientSecret: params.clientSecret,
    discoveryEndpoint: params.discoveryEndpoint,
    ...(params.authorizationEndpoint
      ? { authorizationEndpoint: params.authorizationEndpoint }
      : {}),
    ...(params.tokenEndpoint ? { tokenEndpoint: params.tokenEndpoint } : {}),
    ...(params.userInfoEndpoint ? { userInfoEndpoint: params.userInfoEndpoint } : {}),
    ...(params.jwksEndpoint ? { jwksEndpoint: params.jwksEndpoint } : {}),
  };

  const created = await baCtx.adapter.create<{
    id: string;
    providerId: string;
    organizationId: string;
    issuer: string;
    domain: string;
    userId: string;
    oidcConfig: string;
  }>({
    model: "ssoProvider",
    data: {
      providerId: params.providerId,
      issuer: params.issuer,
      domain: params.domain.toLowerCase(),
      userId: ctx.userId,
      organizationId: ctx.orgId,
      oidcConfig: JSON.stringify(oidcConfig),
    },
  });

  return {
    id: created.id,
    providerId: created.providerId,
    organizationId: created.organizationId,
    issuer: created.issuer,
    domain: created.domain,
  };
}
