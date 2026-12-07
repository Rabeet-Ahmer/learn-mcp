import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { neonDb, type QueryRunner } from "../src/db/client.js";
import {
  KPI_CARD_URI,
  ORDER_FORM_URI,
  ORDERS_TABLE_URI,
  SALES_CHART_URI,
  TASK_STATUS_URI,
} from "../src/widgets/resources.js";

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: unknown;
  error?: { code: number; message: string };
}

interface AuthenticatedUser {
  token: string;
  userId: string;
  orgId: string;
  email: string;
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function createPkcePair(): Promise<{ verifier: string; challenge: string }> {
  const randomBytes = crypto.getRandomValues(new Uint8Array(32));
  const verifier = base64UrlEncode(randomBytes);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: base64UrlEncode(new Uint8Array(digest)) };
}

function mergeCookies(existing: string, response: Response): string {
  const map = new Map<string, string>();
  for (const part of existing.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq > 0) map.set(trimmed.slice(0, eq), trimmed.slice(eq + 1));
  }
  const getSetCookie = (response.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  const setCookies =
    typeof getSetCookie === "function"
      ? getSetCookie.call(response.headers)
      : response.headers.get("set-cookie")
        ? [response.headers.get("set-cookie")!]
        : [];
  for (const raw of setCookies) {
    const firstPart = raw.split(";")[0]?.trim() ?? "";
    const eq = firstPart.indexOf("=");
    if (eq > 0) map.set(firstPart.slice(0, eq), firstPart.slice(eq + 1));
  }
  return Array.from(map.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

function extractCsrfToken(html: string): string {
  const match = html.match(/name="csrf_token"\s+value="([^"]+)"/);
  if (!match?.[1]) throw new Error("Expected csrf_token hidden input");
  return match[1];
}

function decodeJwtPayload(jwt: string): Record<string, unknown> {
  const payloadPart = jwt.split(".")[1]!;
  return JSON.parse(atob(payloadPart.replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;
}

async function registerDcrClient(redirectUri: string): Promise<string> {
  const res = await exports.default.fetch("http://localhost/api/auth/oauth2/register", {
    method: "POST",
    headers: { Host: "localhost", "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Step 17 Integration Test Client",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { client_id: string };
  return body.client_id;
}

async function signUpAndGetToken(params: {
  clientId: string;
  redirectUri: string;
  name: string;
  email: string;
  password: string;
}): Promise<AuthenticatedUser> {
  const { verifier, challenge } = await createPkcePair();
  const authorizeUrl = new URL("http://localhost/api/auth/oauth2/authorize");
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", params.clientId);
  authorizeUrl.searchParams.set("redirect_uri", params.redirectUri);
  authorizeUrl.searchParams.set("scope", "openid profile email offline_access mcp:read mcp:write mcp:admin");
  authorizeUrl.searchParams.set("state", crypto.randomUUID());
  authorizeUrl.searchParams.set("code_challenge", challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("resource", "http://localhost/mcp");

  const authStart = await exports.default.fetch(authorizeUrl.toString(), {
    headers: { Host: "localhost" },
    redirect: "manual",
  });
  let cookie = mergeCookies("", authStart);
  const loginUrl = new URL(authStart.headers.get("location")!, "http://localhost");
  const loginGet = await exports.default.fetch(loginUrl.toString(), {
    headers: { Host: "localhost", ...(cookie ? { Cookie: cookie } : {}) },
  });
  cookie = mergeCookies(cookie, loginGet);
  const loginCsrf = extractCsrfToken(await loginGet.text());

  const signupForm = new FormData();
  signupForm.set("csrf_token", loginCsrf);
  signupForm.set("mode", "signup");
  signupForm.set("name", params.name);
  signupForm.set("email", params.email);
  signupForm.set("password", params.password);
  signupForm.set("oauth_query", loginUrl.search.slice(1));

  const signupRes = await exports.default.fetch(loginUrl.toString(), {
    method: "POST",
    headers: { Host: "localhost", Origin: "http://localhost", Cookie: cookie },
    body: signupForm,
    redirect: "manual",
  });
  cookie = mergeCookies(cookie, signupRes);
  const consentUrl = new URL(signupRes.headers.get("location")!, "http://localhost");
  const consentGet = await exports.default.fetch(consentUrl.toString(), {
    headers: { Host: "localhost", Cookie: cookie },
  });
  cookie = mergeCookies(cookie, consentGet);
  const consentCsrf = extractCsrfToken(await consentGet.text());

  const consentForm = new FormData();
  consentForm.set("csrf_token", consentCsrf);
  consentForm.set("accept", "true");
  consentForm.set("oauth_query", consentUrl.search.slice(1));

  const consentRes = await exports.default.fetch(consentUrl.toString(), {
    method: "POST",
    headers: { Host: "localhost", Origin: "http://localhost", Cookie: cookie },
    body: consentForm,
    redirect: "manual",
  });
  const code = new URL(consentRes.headers.get("location")!).searchParams.get("code")!;

  const tokenRes = await exports.default.fetch("http://localhost/api/auth/oauth2/token", {
    method: "POST",
    headers: { Host: "localhost", "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: params.clientId,
      code,
      redirect_uri: params.redirectUri,
      code_verifier: verifier,
      resource: "http://localhost/mcp",
    }),
  });
  expect(tokenRes.status).toBe(200);
  const tokenBody = (await tokenRes.json()) as { access_token: string };
  const claims = decodeJwtPayload(tokenBody.access_token);
  return {
    token: tokenBody.access_token,
    userId: String(claims.sub),
    orgId: String(claims.org_id),
    email: params.email,
  };
}

async function postMcp(
  method: string,
  params: Record<string, unknown>,
  token: string,
): Promise<{ status: number; body: JsonRpcResponse }> {
  const response = await exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });

  const contentType = response.headers.get("content-type") ?? "";
  let body: JsonRpcResponse;
  if (contentType.includes("text/event-stream")) {
    const raw = await response.text();
    const dataLine = raw.split(/\r?\n/).find((line) => line.startsWith("data: "));
    if (!dataLine) throw new Error(`Expected SSE data event, got: ${raw}`);
    body = JSON.parse(dataLine.slice("data: ".length)) as JsonRpcResponse;
  } else {
    body = (await response.json()) as JsonRpcResponse;
  }
  return { status: response.status, body };
}

describe("Step 17 MCP Integration: two-user isolation, prompts, resources, widgets, and tool logs", () => {
  const redirectUri = "https://claude.ai/api/mcp/auth_callback";
  let alice: AuthenticatedUser;
  let bob: AuthenticatedUser;

  beforeAll(async () => {
    const migrations = (env as unknown as { TEST_MIGRATIONS?: D1Migration[] }).TEST_MIGRATIONS ?? [];
    await applyD1Migrations(env.AUTH_DB, migrations);

    const clientId = await registerDcrClient(redirectUri);
    alice = await signUpAndGetToken({
      clientId,
      redirectUri,
      name: "Alice Manager",
      email: "alice-int@stockroom.test",
      password: "password1234",
    });
    bob = await signUpAndGetToken({
      clientId,
      redirectUri,
      name: "Bob Manager",
      email: "bob-int@stockroom.test",
      password: "password1234",
    });
  });

  it("emits structured mcp_tool_call JSON logs for every tool call over /mcp without leaking PII", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const res = await postMcp(
        "tools/call",
        { name: "get_company_settings", arguments: {} },
        alice.token,
      );
      expect(res.status).toBe(200);
      expect(res.body.error).toBeUndefined();

      const toolLogs = logSpy.mock.calls
        .map((c) => c[0])
        .filter((line): line is string => typeof line === "string" && line.startsWith("{"))
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((entry) => entry.event === "mcp_tool_call" && entry.tool === "get_company_settings");

      expect(toolLogs.length).toBeGreaterThanOrEqual(1);
      const entry = toolLogs[toolLogs.length - 1]!;
      expect(entry.orgId).toBe(alice.orgId);
      expect(entry.userId).toBe(alice.userId);
      expect(entry.result).toBe("ok");
      expect(entry.errorType).toBeNull();
      expect(typeof entry.durationMs).toBe("number");
      expect(JSON.stringify(entry)).not.toContain(alice.email);
    } finally {
      logSpy.mockRestore();
    }
  });

  it("isolates company settings in KV between Alice and Bob", async () => {
    const updateRes = await postMcp(
      "tools/call",
      {
        name: "update_company_settings",
        arguments: { currency: "USD", salesThreshold: 250000 },
      },
      alice.token,
    );
    expect(updateRes.status).toBe(200);
    expect((updateRes.body.result as { isError?: boolean }).isError).not.toBe(true);

    const aliceSettingsRes = await postMcp(
      "tools/call",
      { name: "get_company_settings", arguments: {} },
      alice.token,
    );
    const bobSettingsRes = await postMcp(
      "tools/call",
      { name: "get_company_settings", arguments: {} },
      bob.token,
    );

    const aliceSettings = (
      aliceSettingsRes.body.result as { structuredContent: { currency: string; orgId: string } }
    ).structuredContent;
    const bobSettings = (
      bobSettingsRes.body.result as { structuredContent: { currency: string; orgId: string } }
    ).structuredContent;

    expect(aliceSettings.orgId).toBe(alice.orgId);
    expect(aliceSettings.currency).toBe("USD");
    expect(bobSettings.orgId).toBe(bob.orgId);
    expect(bobSettings.currency).not.toBe("USD");
  });

  it("serves tenant-scoped company_sales_brief prompt and isolates stockroom://orders/{orderId} resources", async () => {
    const promptList = await postMcp("prompts/list", {}, alice.token);
    expect(promptList.status).toBe(200);
    const prompts = (promptList.body.result as { prompts: Array<{ name: string }> }).prompts;
    expect(prompts.map((p) => p.name)).toContain("company_sales_brief");

    const alicePrompt = await postMcp(
      "prompts/get",
      { name: "company_sales_brief", arguments: { focus: "top_products" } },
      alice.token,
    );
    expect(alicePrompt.status).toBe(200);
    const promptResult = alicePrompt.body.result as {
      _meta?: { cacheScope?: string };
      messages: Array<{ content: { text: string } }>;
    };
    expect(promptResult._meta?.cacheScope).toBe("private");
    expect(promptResult.messages[0]?.content.text).toContain(alice.orgId);
    expect(promptResult.messages[0]?.content.text).not.toContain(bob.orgId);

    // Bob trying to read an order belonging to Alice's org receives a not-found error.
    const tenantSpy = vi
      .spyOn(neonDb, "withTenantTransaction")
      .mockImplementation(async (ctx, fn) => {
        const runner: QueryRunner = {
          async query(sql, params = []) {
            if (sql.includes("FROM public.orders") && params[0] === alice.orgId) {
              return [
                {
                  order_id: "ord_alice_only",
                  order_ref: "ORD-ALICE-1",
                  order_date: "2026-12-01",
                  status: "confirmed",
                  customer_name: "Alice Customer",
                  customer_city: "Lahore",
                  order_total_pkr: "12000.00",
                },
              ] as never;
            }
            return [] as never;
          },
        };
        return fn(runner);
      });

    try {
      const bobRead = await postMcp(
        "resources/read",
        { uri: "stockroom://orders/ord_alice_only" },
        bob.token,
      );
      expect(bobRead.body.error).toBeTruthy();
    } finally {
      tenantSpy.mockRestore();
    }
  });

  it("exposes all five MCP App widget HTML resources over resources/read", async () => {
    for (const uri of [KPI_CARD_URI, ORDERS_TABLE_URI, SALES_CHART_URI, ORDER_FORM_URI, TASK_STATUS_URI]) {
      const res = await postMcp("resources/read", { uri }, alice.token);
      expect(res.status).toBe(200);
      expect(res.body.error).toBeUndefined();
      const contents = (
        res.body.result as { contents: Array<{ uri: string; mimeType: string; text: string }> }
      ).contents;
      expect(contents[0]?.uri).toBe(uri);
      expect(contents[0]?.mimeType).toContain("text/html");
      expect(contents[0]?.text).toContain("<!DOCTYPE html>");
    }
  });

  it("computes tenant-scoped KPIs, target attainment, and draft summary in get_sales_kpis", async () => {
    const tenantSpy = vi
      .spyOn(neonDb, "withTenantTransaction")
      .mockImplementation(async (_ctx, fn) => {
        const runner: QueryRunner = {
          async query(sql) {
            if (sql.includes("total_revenue_pkr")) {
              return [{ order_count: 4, units_sold: 20, total_revenue_pkr: "125000.00" }] as never;
            }
            if (sql.includes("FROM public.orders")) {
              return [{ order_ref: "ORD-2026-042", order_date: "2026-12-01" }] as never;
            }
            return [] as never;
          },
        };
        return fn(runner);
      });

    try {
      const res = await postMcp("tools/call", { name: "get_sales_kpis", arguments: {} }, alice.token);
      expect(res.status).toBe(200);
      expect(res.body.error).toBeUndefined();
      const sc = (
        res.body.result as {
          structuredContent: {
            orgId: string;
            totals: { orderCount: number; unitsSold: number; totalRevenuePkr: string; averageOrderValuePkr: string };
            target: { salesThresholdPkr: number; attainmentPercent: number; met: boolean } | null;
            draft: { hasDraft: boolean };
            recentActivity: { latestOrderRef: string | null };
          };
        }
      ).structuredContent;

      expect(sc.orgId).toBe(alice.orgId);
      expect(sc.totals.orderCount).toBe(4);
      expect(sc.totals.totalRevenuePkr).toBe("125000.00");
      expect(sc.totals.averageOrderValuePkr).toBe("31250.00");
      expect(sc.target?.salesThresholdPkr).toBe(250000);
      expect(sc.target?.attainmentPercent).toBe(50);
      expect(sc.target?.met).toBe(false);
      expect(sc.draft.hasDraft).toBe(false);
      expect(sc.recentActivity.latestOrderRef).toBe("ORD-2026-042");
    } finally {
      tenantSpy.mockRestore();
    }
  });
});
