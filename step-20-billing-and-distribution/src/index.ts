import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { createAuth, resolveCanonicalOrigin } from "./auth/config.js";
import { handleAuthUiRoute } from "./auth/ui.js";
import { handleBillingAndPublicRoutes } from "./billing/routes.js";
import { handleEventsStreamRequest } from "./events/extension.js";
import { EVENTS_QUEUE_NAME, type DomainEventQueueMessage } from "./events/types.js";
import { handleEventsQueue } from "./queues/events.js";
import { handleOrderImportsQueue, type OrderImportQueueMessage } from "./queues/imports.js";
import { createServer } from "./server.js";
import { resolveTenantContext, type TenantContext } from "./tenant/context.js";
import { verifyTokenClaims } from "./security/token.js";
import { logTenantEvent } from "./tenant/logger.js";

// Durable Object classes must be exported from the Worker's main module so the
// runtime can construct them for the `USER_STATE` binding in wrangler.jsonc.
export { UserState } from "./durable-objects/user-state.js";

// Workflow classes must also be exported from the main module so the
// `SALES_REPORT_WORKFLOW` binding can construct them.
export { GenerateSalesReportWorkflow } from "./workflows/generate-sales-report.js";

// Created once when the Worker isolate starts; calls the factory per request.
export const mcpHandler = createMcpHandler(() => createServer(), {
  route: "/mcp",
});

const PUBLIC_OAUTH_CORS_PATHS = new Set([
  "/api/auth/jwks",
  "/api/auth/oauth2/token",
  "/api/auth/oauth2/register",
  "/api/auth/oauth2/userinfo",
  "/api/auth/oauth2/introspect",
  "/api/auth/oauth2/revoke",
]);

function isPublicOAuthCorsPath(pathname: string): boolean {
  return pathname.startsWith("/.well-known/") || PUBLIC_OAUTH_CORS_PATHS.has(pathname);
}

function withPublicCorsHeaders(
  response: Response,
  allowedMethods: string,
  allowedHeaders: string,
  exposeHeaders?: string,
): Response {
  const headers = new Headers(response.headers);
  // Never pair wildcard origin with credentials.
  headers.delete("Access-Control-Allow-Credentials");
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Access-Control-Allow-Methods", allowedMethods);
  headers.set("Access-Control-Allow-Headers", allowedHeaders);
  if (exposeHeaders) {
    headers.set("Access-Control-Expose-Headers", exposeHeaders);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function withMcpCorsHeaders(response: Response): Response {
  return withPublicCorsHeaders(
    response,
    "GET, POST, DELETE, OPTIONS",
    "Content-Type, Accept, Authorization, mcp-session-id, MCP-Protocol-Version, Mcp-Method, Mcp-Name",
    "WWW-Authenticate, mcp-session-id",
  );
}

function withOAuthCorsHeaders(response: Response): Response {
  return withPublicCorsHeaders(
    response,
    "GET, POST, HEAD, OPTIONS",
    "Content-Type, Accept, Authorization, DPoP",
  );
}

function withVerifiedProps(ctx: ExecutionContext, props: TenantContext): ExecutionContext {
  return {
    waitUntil: ctx.waitUntil.bind(ctx),
    passThroughOnException: ctx.passThroughOnException.bind(ctx),
    props,
  } as ExecutionContext;
}

function jsonRpcAuthError(status: 401 | 403, message: string, resourceMetadataUrl?: string): Response {
  const headers = new Headers({ "Content-Type": "application/json" });
  if (status === 401 && resourceMetadataUrl) {
    headers.set(
      "WWW-Authenticate",
      `Bearer resource_metadata="${resourceMetadataUrl}"`,
    );
  }
  return withMcpCorsHeaders(
    new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        error: { code: -32000, message },
        id: null,
      }),
      { status, headers },
    ),
  );
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const requestId = crypto.randomUUID();
    try {
      const url = new URL(request.url);
      const origin = resolveCanonicalOrigin(env, url);

      if (url.pathname === "/mcp") {
        if (request.method === "OPTIONS") {
          return mcpHandler(request, env, ctx);
        }

        const auth = createAuth(env, origin);
        const resourceUrl = `${origin}/mcp`;
        const resourceMetadataUrl = `${origin}/.well-known/oauth-protected-resource/mcp`;

        const protectedHandler = requireMcpAuth(
          auth,
          async (authedRequest, claims) => {
            const tokenCheck = verifyTokenClaims(claims, origin, resourceUrl);
            if (!tokenCheck.ok) {
              logTenantEvent("warn", "mcp_token_rejected", {
                requestId,
                status: tokenCheck.status,
              });
              return jsonRpcAuthError(
                tokenCheck.status,
                tokenCheck.error,
                resourceMetadataUrl,
              );
            }

            const resolved = await resolveTenantContext(env.AUTH_DB, claims, requestId, origin);
            if (!resolved.ok) {
              logTenantEvent("warn", "mcp_auth_denied", {
                requestId,
                status: resolved.status,
              });
              return jsonRpcAuthError(
                resolved.status,
                resolved.error,
                resolved.status === 401 ? resourceMetadataUrl : undefined,
              );
            }

            logTenantEvent("info", "mcp_request_authorized", {
              requestId,
              orgId: resolved.context.orgId,
              userId: resolved.context.userId,
              tier: resolved.context.tier,
              role: resolved.context.role,
              dbBindingName: resolved.context.dbBindingName,
            });

            return mcpHandler(authedRequest, env, withVerifiedProps(ctx, resolved.context));
          },
          { resource: resourceUrl },
        );

        const response = await protectedHandler(request);
        return withMcpCorsHeaders(response);
      }

      if (url.pathname === "/mcp/events/stream") {
        if (request.method === "OPTIONS") {
          return withMcpCorsHeaders(new Response(null, { status: 204 }));
        }
        if (request.method !== "GET") {
          return withMcpCorsHeaders(new Response("Method Not Allowed", { status: 405 }));
        }

        const auth = createAuth(env, origin);
        const resourceUrl = `${origin}/mcp`;
        const resourceMetadataUrl = `${origin}/.well-known/oauth-protected-resource/mcp`;

        const protectedHandler = requireMcpAuth(
          auth,
          async (authedRequest, claims) => {
            const tokenCheck = verifyTokenClaims(claims, origin, resourceUrl);
            if (!tokenCheck.ok) {
              logTenantEvent("warn", "events_stream_token_rejected", {
                requestId,
                status: tokenCheck.status,
              });
              return jsonRpcAuthError(
                tokenCheck.status,
                tokenCheck.error,
                resourceMetadataUrl,
              );
            }

            const resolved = await resolveTenantContext(env.AUTH_DB, claims, requestId, origin);
            if (!resolved.ok) {
              return jsonRpcAuthError(
                resolved.status,
                resolved.error,
                resolved.status === 401 ? resourceMetadataUrl : undefined,
              );
            }
            return handleEventsStreamRequest(authedRequest, resolved.context);
          },
          { resource: resourceUrl },
        );

        return withMcpCorsHeaders(await protectedHandler(request));
      }

      const billingOrPublicResponse = await handleBillingAndPublicRoutes(
        request,
        env,
        requestId,
      );
      if (billingOrPublicResponse) {
        return billingOrPublicResponse;
      }

      const uiResponse = await handleAuthUiRoute(request, env, () => createAuth(env, origin), origin);
      if (uiResponse) {
        return uiResponse;
      }

      if (isPublicOAuthCorsPath(url.pathname)) {
        if (request.method === "OPTIONS") {
          return withOAuthCorsHeaders(new Response(null, { status: 204 }));
        }

        const auth = createAuth(env, origin);
        // Rewrite root /.well-known/oauth-authorization-server to the issuer-path metadata endpoint
        // for clients that probe the root path without /api/auth.
        if (url.pathname === "/.well-known/oauth-authorization-server") {
          const rewrittenUrl = new URL(request.url);
          rewrittenUrl.pathname = "/.well-known/oauth-authorization-server/api/auth";
          return withOAuthCorsHeaders(
            await auth.handler(new Request(rewrittenUrl.toString(), request)),
          );
        }

        return withOAuthCorsHeaders(await auth.handler(request));
      }

      // Cookie-based Better Auth endpoints (/api/auth/sign-in/*, /api/auth/oauth2/consent, etc.)
      // are strictly same-origin and never receive wildcard CORS headers.
      if (url.pathname.startsWith("/api/auth")) {
        const auth = createAuth(env, origin);
        return auth.handler(request);
      }

      return new Response("Not Found", { status: 404 });
    } catch (error) {
      logTenantEvent("error", "unhandled_request_error", {
        requestId,
        error: error instanceof Error ? error.message : "unknown",
      });
      return new Response("Internal Server Error", { status: 500 });
    }
  },

  async queue(
    batch: MessageBatch<OrderImportQueueMessage | DomainEventQueueMessage>,
    env: Env,
  ): Promise<void> {
    if (
      batch.queue === EVENTS_QUEUE_NAME ||
      batch.messages.some((m) => (m.body as { kind?: string })?.kind === "domain_event")
    ) {
      await handleEventsQueue(batch as MessageBatch<DomainEventQueueMessage>, env);
      return;
    }
    await handleOrderImportsQueue(batch as MessageBatch<OrderImportQueueMessage>, env);
  },
} satisfies ExportedHandler<Env, OrderImportQueueMessage | DomainEventQueueMessage>;
