import { cimd, type CimdOptions } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { sso } from "@better-auth/sso";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { jwt, organization } from "better-auth/plugins";

/**
 * Workers-compatible CIMD metadata fetch helper.
 *
 * `@better-auth/cimd/node` relies on Node raw sockets/DNS pinning, which are not
 * available in Cloudflare Workers. Combining `redirect: "manual"` with Wrangler's
 * `global_fetch_strictly_public` compatibility flag prevents redirect following
 * and blocks loopback/private-network SSRF targets.
 */
const fetchClientMetadataResource: CimdOptions["fetchClientMetadataResource"] = (
  input,
  init,
) =>
  fetch(input, {
    ...init,
    redirect: "manual",
  });

export interface AuthConfigParams {
  database: BetterAuthOptions["database"];
  secret: string;
  baseURL: string;
  /** Optional D1 database binding used by runtime hooks to inspect/seed company memberships. */
  d1?: D1Database;
}

function toCompanySlug(nameOrEmail: string): string {
  const base = nameOrEmail
    .toLowerCase()
    .replace(/@.*/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  const suffix = crypto.randomUUID().slice(0, 8);
  return `${base || "workspace"}-${suffix}`;
}

function collectTrustedSsoOrigins(
  rows: Array<{ issuer: string; oidcConfig: string | null }>,
): string[] {
  const origins = new Set<string>();
  for (const row of rows) {
    try {
      origins.add(new URL(row.issuer).origin);
    } catch {
      // Ignore malformed issuer
    }
    if (row.oidcConfig) {
      try {
        const parsed = JSON.parse(row.oidcConfig) as Record<string, unknown>;
        for (const key of [
          "discoveryEndpoint",
          "authorizationEndpoint",
          "tokenEndpoint",
          "userInfoEndpoint",
          "jwksEndpoint",
        ]) {
          const val = parsed[key];
          if (typeof val === "string") {
            origins.add(new URL(val).origin);
          }
        }
      } catch {
        // Ignore malformed oidcConfig
      }
    }
  }
  return Array.from(origins);
}

/**
 * Builds the Better Auth configuration shared by the Cloudflare Worker runtime
 * and schema migration generation.
 */
export function buildBetterAuthOptions(params: AuthConfigParams): BetterAuthOptions {
  const origin = new URL(params.baseURL).origin;
  const resourceUrl = `${origin}/mcp`;

  return {
    appName: "Stockroom Inventory MCP",
    baseURL: origin,
    basePath: "/api/auth",
    secret: params.secret,
    trustedOrigins: async (request) => {
      if (!params.d1 || !request) {
        return [origin];
      }
      const pathname = new URL(request.url).pathname;
      if (!pathname.startsWith("/api/auth/sign-in/sso") && !pathname.startsWith("/api/auth/sso/")) {
        return [origin];
      }
      const providers = await params.d1
        .prepare("SELECT issuer, oidcConfig FROM ssoProvider")
        .all<{ issuer: string; oidcConfig: string | null }>();
      return [origin, ...collectTrustedSsoOrigins(providers.results)];
    },
    database: params.database,
    emailAndPassword: {
      enabled: true,
    },
    plugins: [
      // Issues and exposes JWKS at /api/auth/jwks for stateless JWT access-token verification.
      jwt(),
      // Adds companies (organizations), memberships, invitations, and roles (`owner`, `admin`, `member`).
      organization(),
      // Links an enterprise company's OIDC identity provider to its organization so staff
      // signing in via SSO land directly in that company with the `member` role.
      sso({
        organizationProvisioning: {
          disabled: false,
          defaultRole: "member",
        },
      }),
      // OAuth 2.1 / OIDC authorization server configured for the MCP 2026-07-28 profile:
      // - Binds issued tokens to `resource` (RFC 8707 audience) and serves RFC 9728 metadata.
      // - Keeps DCR enabled only as a fallback for clients that do not support CIMD yet.
      mcp({
        loginPage: "/login",
        consentPage: "/consent",
        resource: resourceUrl,
        resourceSeedScope: "process",
        scopes: ["openid", "profile", "email", "offline_access", "mcp:read", "mcp:write", "mcp:admin"],
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultApplicationType: "infer",
        postLogin: {
          page: "/select-organization",
          shouldRedirect: async ({ session, isContinuation }) => {
            if (!params.d1) {
              return false;
            }
            const memberships = await params.d1
              .prepare("SELECT organizationId FROM member WHERE userId = ?")
              .bind(session.userId)
              .all<{ organizationId: string }>();
            const orgIds = memberships.results.map((row) => row.organizationId);
            if (orgIds.length === 0) {
              return false;
            }
            const activeId =
              typeof session.activeOrganizationId === "string" &&
              session.activeOrganizationId.length > 0
                ? session.activeOrganizationId
                : undefined;
            if (!activeId || !orgIds.includes(activeId)) {
              if (orgIds.length === 1) {
                const onlyOrgId = orgIds[0]!;
                await params.d1
                  .prepare("UPDATE session SET activeOrganizationId = ? WHERE id = ?")
                  .bind(onlyOrgId, session.id)
                  .run();
                (session as Record<string, unknown>).activeOrganizationId = onlyOrgId;
                return false;
              }
              return true;
            }
            return !isContinuation && orgIds.length > 1;
          },
          consentReferenceId: ({ session }) => {
            const activeId = session.activeOrganizationId;
            if (typeof activeId !== "string" || activeId.length === 0) {
              throw new Error("An active company must be selected before granting access.");
            }
            return activeId;
          },
        },
        customAccessTokenClaims: ({ referenceId }) =>
          referenceId ? { org_id: referenceId } : {},
      }),
      // Preferred client registration mechanism per MCP 2026-07-28: Client ID Metadata Documents.
      cimd({
        fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
      }),
    ],
    databaseHooks: params.d1
      ? {
          user: {
            create: {
              after: async (user, hookCtx) => {
                // Users provisioned via enterprise SSO callback belong to their company's
                // linked organization as `member`; skip creating a separate personal org.
                const requestPath =
                  hookCtx && "path" in hookCtx && typeof hookCtx.path === "string"
                    ? hookCtx.path
                    : "";
                if (requestPath.startsWith("/sso/")) {
                  return;
                }

                const orgId = crypto.randomUUID();
                const memberId = crypto.randomUUID();
                const now = new Date().toISOString();
                const displayName = user.name?.trim() || user.email;
                const companyName = `${displayName}'s Company`;
                const slug = toCompanySlug(displayName || user.email);

                await params.d1!.batch([
                  params.d1!
                    .prepare(
                      "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)",
                    )
                    .bind(orgId, companyName, slug, now),
                  params.d1!
                    .prepare(
                      "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)",
                    )
                    .bind(memberId, orgId, user.id, "admin", now),
                  params.d1!
                    .prepare(
                      "INSERT OR IGNORE INTO tenants (org_id, tier, db_binding_name, created_at, updated_at) VALUES (?, 'shared', 'HYPERDRIVE', ?, ?)",
                    )
                    .bind(orgId, now, now),
                ]);
              },
            },
          },
          session: {
            create: {
              before: async (session) => {
                const existingActive = (session as Record<string, unknown>).activeOrganizationId;
                if (typeof existingActive === "string" && existingActive.length > 0) {
                  return;
                }
                const firstOrg = await params.d1!
                  .prepare("SELECT organizationId FROM member WHERE userId = ? LIMIT 1")
                  .bind(session.userId)
                  .first<{ organizationId: string }>();
                if (!firstOrg) {
                  return;
                }
                return {
                  data: {
                    ...session,
                    activeOrganizationId: firstOrg.organizationId,
                  },
                };
              },
              after: async (session) => {
                const existingActive = (session as Record<string, unknown>).activeOrganizationId;
                if (typeof existingActive === "string" && existingActive.length > 0) {
                  return;
                }
                const firstOrg = await params.d1!
                  .prepare("SELECT organizationId FROM member WHERE userId = ? LIMIT 1")
                  .bind(session.userId)
                  .first<{ organizationId: string }>();
                if (!firstOrg) {
                  return;
                }
                await params.d1!
                  .prepare("UPDATE session SET activeOrganizationId = ? WHERE id = ?")
                  .bind(firstOrg.organizationId, session.id)
                  .run();
                (session as Record<string, unknown>).activeOrganizationId = firstOrg.organizationId;
              },
            },
          },
        }
      : undefined,
  };
}

/** Resolves the canonical server origin, preferring `BETTER_AUTH_URL` when configured. */
export function resolveCanonicalOrigin(env: Env, requestUrl: URL): string {
  const configured = env.BETTER_AUTH_URL?.trim();
  if (configured) {
    return new URL(configured).origin;
  }
  return requestUrl.origin;
}

/** Creates a per-request Better Auth instance bound to the Worker's `AUTH_DB` D1 database. */
export function createAuth(env: Env, origin: string) {
  if (!env.AUTH_DB) {
    throw new Error("AUTH_DB D1 binding is not configured in wrangler.jsonc.");
  }
  if (!env.BETTER_AUTH_SECRET || env.BETTER_AUTH_SECRET.trim().length < 32) {
    throw new Error(
      "BETTER_AUTH_SECRET is missing or shorter than 32 characters. Set a 32+ character secret in .dev.vars or via `wrangler secret put BETTER_AUTH_SECRET`.",
    );
  }

  return betterAuth(
    buildBetterAuthOptions({
      database: env.AUTH_DB,
      secret: env.BETTER_AUTH_SECRET,
      baseURL: origin,
      d1: env.AUTH_DB,
    }),
  );
}

export type AppAuth = ReturnType<typeof createAuth>;
