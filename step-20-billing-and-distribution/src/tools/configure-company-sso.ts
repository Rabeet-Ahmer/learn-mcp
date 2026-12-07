import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { registerCompanyOidcProvider } from "../auth/organization.js";
import { checkCompanyPlanAndUsage } from "../billing/guard.js";
import { checkWriteRateLimit } from "../durable-objects/client.js";
import { auditToolCall } from "../security/audit.js";
import { checkToolScope } from "../security/scopes.js";
import { requireTenantContext } from "../tenant/context.js";
import { toolError, toToolError } from "./errors.js";
import { isSafeExternalUrl } from "./validation.js";

const configureCompanySsoInputSchema = z.object({
  providerId: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9_-]{2,48}$/, "providerId must be 3-49 lowercase letters, digits, '-' or '_'.")
    .describe("Unique slug for this OIDC SSO connection (e.g. 'retailcorp-okta')."),
  domain: z
    .string()
    .trim()
    .min(3)
    .max(120)
    .describe("Corporate email domain matched at SSO sign-in (e.g. 'retailcorp.pk')."),
  issuer: z
    .string()
    .trim()
    .url("issuer must be a valid URL.")
    .describe("OIDC issuer URL."),
  discoveryEndpoint: z
    .string()
    .trim()
    .url("discoveryEndpoint must be a valid URL.")
    .describe("OIDC discovery metadata URL (/.well-known/openid-configuration)."),
  clientId: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe("OIDC client_id issued by the company's identity provider."),
  clientSecret: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .describe("OIDC client_secret (stored only in D1; never returned by this tool)."),
  authorizationEndpoint: z.string().trim().url().optional().describe("Optional explicit OIDC authorization endpoint."),
  tokenEndpoint: z.string().trim().url().optional().describe("Optional explicit OIDC token endpoint."),
  userInfoEndpoint: z.string().trim().url().optional().describe("Optional explicit OIDC userinfo endpoint."),
  jwksEndpoint: z.string().trim().url().optional().describe("Optional explicit OIDC JWKS endpoint."),
});

const configureCompanySsoOutputSchema = z.object({
  id: z.string(),
  providerId: z.string(),
  organizationId: z.string(),
  issuer: z.string(),
  domain: z.string(),
  provisionedRole: z.literal("member"),
});

/** Registers the admin-only `configure_company_sso` tool on a per-request `McpServer`. */
export function registerConfigureCompanySsoTool(server: McpServer): void {
  server.registerTool(
    "configure_company_sso",
    {
      title: "Configure Company OIDC SSO",
      description:
        "Link an external OIDC identity provider to the signed-in admin's active company via Better Auth's SSO plugin so staff signing in through it land in this company with the 'member' role. Admin-only: returns a 403 Forbidden error for regular members.",
      inputSchema: configureCompanySsoInputSchema,
      outputSchema: configureCompanySsoOutputSchema,
      annotations: {
        title: "Configure Company OIDC SSO",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({
      providerId,
      domain,
      issuer,
      discoveryEndpoint,
      clientId,
      clientSecret,
      authorizationEndpoint,
      tokenEndpoint,
      userInfoEndpoint,
      jwksEndpoint,
    }) => {
      const ctx = requireTenantContext();
      try {
        const scopeError = checkToolScope(ctx, "mcp:admin");
        if (scopeError) {
          auditToolCall({ ctx, tool: "configure_company_sso", outcome: "denied", reason: "missing_scope" });
          return toolError(scopeError);
        }

        const limited = await checkWriteRateLimit(ctx);
        if (limited) {
          auditToolCall({ ctx, tool: "configure_company_sso", outcome: "rate_limited" });
          return toolError(limited);
        }

        if (ctx.role !== "admin") {
          auditToolCall({ ctx, tool: "configure_company_sso", outcome: "denied", reason: "not_admin" });
          return toolError(
            "Forbidden (403): Only company admins can call configure_company_sso. Your current role in this company is 'member'.",
          );
        }

        const planDenied = await checkCompanyPlanAndUsage(ctx, { tool: "configure_company_sso" });
        if (planDenied) {
          return planDenied;
        }

        for (const [label, urlValue] of [
          ["issuer", issuer],
          ["discoveryEndpoint", discoveryEndpoint],
          ["authorizationEndpoint", authorizationEndpoint],
          ["tokenEndpoint", tokenEndpoint],
          ["userInfoEndpoint", userInfoEndpoint],
          ["jwksEndpoint", jwksEndpoint],
        ] as const) {
          if (urlValue) {
            const urlCheck = isSafeExternalUrl(urlValue);
            if (!urlCheck.ok) {
              auditToolCall({ ctx, tool: "configure_company_sso", outcome: "denied", reason: "unsafe_url" });
              return toolError(`Invalid ${label}: ${urlCheck.reason}`);
            }
          }
        }

        const origin = env.BETTER_AUTH_URL?.trim() || "https://learn-mcp-step-16.workers.dev";
        const result = await registerCompanyOidcProvider({
          env,
          origin,
          ctx,
          providerId,
          domain,
          issuer,
          discoveryEndpoint,
          clientId,
          clientSecret,
          authorizationEndpoint,
          tokenEndpoint,
          userInfoEndpoint,
          jwksEndpoint,
        });

        auditToolCall({ ctx, tool: "configure_company_sso", outcome: "allowed" });

        return {
          content: [
            {
              type: "text",
              text: `Linked OIDC SSO provider "${result.providerId}" (domain=${result.domain}, issuer=${result.issuer}) to company ${result.organizationId}. Staff signing in through this provider will join with role 'member'.`,
            },
          ],
          structuredContent: {
            ...result,
            provisionedRole: "member" as const,
          },
        };
      } catch (error) {
        auditToolCall({ ctx, tool: "configure_company_sso", outcome: "error" });
        const message = error instanceof Error ? error.message : "";
        if (message.includes("already exists")) {
          return toolError(message);
        }
        return toToolError(
          error,
          "Unable to configure company SSO right now. Retry configure_company_sso.",
        );
      }
    },
  );
}
