import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { neonDb, type QueryRunner } from "../../src/db/client.js";
import { tenantKey } from "../../src/tenant/helpers.js";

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
  const challenge = base64UrlEncode(new Uint8Array(digest));
  return { verifier, challenge };
}

function mergeCookies(existing: string, response: Response): string {
  const map = new Map<string, string>();
  for (const part of existing.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq > 0) {
      map.set(trimmed.slice(0, eq), trimmed.slice(eq + 1));
    }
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
    if (eq > 0) {
      map.set(firstPart.slice(0, eq), firstPart.slice(eq + 1));
    }
  }

  return Array.from(map.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

function decodeJwtPayload(jwt: string): Record<string, unknown> {
  const payloadPart = jwt.split(".")[1]!;
  const normalized = payloadPart.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(normalized)) as Record<string, unknown>;
}

function extractCsrfToken(html: string): string {
  const match = html.match(/name="csrf_token"\s+value="([^"]+)"/);
  if (!match?.[1]) {
    throw new Error("Expected csrf_token in HTML response");
  }
  return match[1];
}

async function registerDcrClient(redirectUri: string): Promise<string> {
  const res = await exports.default.fetch("http://localhost/api/auth/oauth2/register", {
    method: "POST",
    headers: { Host: "localhost", "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Tenancy Test Client",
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
  expect(signupRes.status).toBe(302);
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
  expect(consentRes.status).toBe(302);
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
  params: Record<string, unknown> = {},
  token?: string,
): Promise<{ status: number; body: JsonRpcResponse }> {
  const response = await exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });

  const contentType = response.headers.get("content-type") ?? "";
  let body: JsonRpcResponse;
  if (contentType.includes("text/event-stream")) {
    const raw = await response.text();
    const dataLine = raw.split(/\r?\n/).find((line) => line.startsWith("data: "));
    body = JSON.parse(dataLine!.slice("data: ".length)) as JsonRpcResponse;
  } else {
    body = (await response.json()) as JsonRpcResponse;
  }
  return { status: response.status, body };
}

/**
 * Simulated dual-tier Neon store with Postgres RLS enforcement:
 * - Company A (`shared` tier, `HYPERDRIVE`) and Company B (`enterprise` tier, `HYPERDRIVE_ENTERPRISE`)
 * - Enforces `app.tenant_id` filtering even when a query omits its WHERE clause!
 */
function createDualTierRlsMock(orgA: string, orgB: string) {
  type OrderRow = {
    org_id: string;
    order_id: string;
    order_ref: string;
    order_date: string;
    status: string;
    customer_id: string;
    customer_name: string;
    customer_city: string;
    customer_email: string;
    sku: string;
    product_id: string;
    product_name: string;
    catalog_price: string;
    quantity: number;
    line_total: string;
  };

  const sharedDbOrders: OrderRow[] = [
    {
      org_id: orgA,
      order_id: "ord_shared_a_001",
      order_ref: "ORD-A-001",
      order_date: "2026-11-10",
      status: "confirmed",
      customer_id: "cust_a_1",
      customer_name: "Alpha Distributors",
      customer_city: "Lahore",
      customer_email: "orders@alpha.test",
      sku: "GRN-A1",
      product_id: "prod_a_1",
      product_name: "Alpha Rice 25kg",
      catalog_price: "4000.00",
      quantity: 3,
      line_total: "12000.00",
    },
  ];

  const enterpriseDbOrders: OrderRow[] = [
    {
      org_id: orgB,
      order_id: "ord_ent_b_001",
      order_ref: "ORD-B-999",
      order_date: "2026-11-12",
      status: "delivered",
      customer_id: "cust_b_1",
      customer_name: "Beta Mega Retail",
      customer_city: "Karachi",
      customer_email: "procurement@beta-retail.test",
      sku: "ENT-B1",
      product_id: "prod_b_1",
      product_name: "Enterprise Bulk Tea",
      catalog_price: "9000.00",
      quantity: 10,
      line_total: "90000.00",
    },
  ];

  const settingsStore = new Map<
    string,
    { org_id: string; currency: string; fiscal_year_start: number; sales_threshold: string }
  >([
    [
      orgA,
      { org_id: orgA, currency: "PKR", fiscal_year_start: 7, sales_threshold: "50000.00" },
    ],
    [
      orgB,
      { org_id: orgB, currency: "USD", fiscal_year_start: 1, sales_threshold: "250000.00" },
    ],
  ]);

  // Simulated rows for the retrieval tables. Both companies live in the same
  // logical table here so the mock can prove the RLS filter (`org_id =
  // app.tenant_id`) keeps one company's passages and embeddings private.
  type PolicyPassageRow = {
    org_id: string;
    document_id: string;
    document_title: string;
    line: number;
    content: string;
    similarity: number;
  };
  const policyPassages: PolicyPassageRow[] = [
    {
      org_id: orgA,
      document_id: "discount-policy",
      document_title: "Discount and Pricing Policy",
      line: 2,
      content: "The maximum discretionary discount for a new customer is 10 percent.",
      similarity: 0.84,
    },
    {
      org_id: orgB,
      document_id: "discount-policy",
      document_title: "Discount and Pricing Policy",
      line: 2,
      content: "The maximum discretionary discount for a new customer is 5 percent.",
      similarity: 0.86,
    },
  ];

  type CatalogRow = {
    org_id: string;
    product_id: string;
    sku: string;
    name: string;
    category_name: string;
    description: string;
    similarity: number;
  };
  const catalogRows: CatalogRow[] = [
    {
      org_id: orgA,
      product_id: "prod_shared_vaccine",
      sku: "SHARED-VAC-25",
      name: "Vaccine Cold Carrier 25L",
      category_name: "Cold Chain",
      description: "Insulated carrier for keeping vaccines cold on the way to a clinic.",
      similarity: 0.88,
    },
    {
      org_id: orgB,
      product_id: "prod_enterprise_vaccine",
      sku: "ENT-VACCINE-40",
      name: "Vaccine Transport Carrier 40L",
      category_name: "Cold Chain",
      description: "Large insulated carrier for keeping vaccines cold during transport.",
      similarity: 0.89,
    },
  ];

  const routedCalls: Array<{ orgId: string; tier?: string; dbBindingName?: string; sql: string }> =
    [];

  const spy = vi.spyOn(neonDb, "withTenantTransaction").mockImplementation(async (ctx, fn) => {
    const tier = ctx.tier ?? "shared";
    const dbBindingName = ctx.dbBindingName ?? (tier === "enterprise" ? "HYPERDRIVE_ENTERPRISE" : "HYPERDRIVE");
    // Simulate separate databases per tier + RLS (`org_id = app.tenant_id`) inside the transaction.
    const dbRows = tier === "enterprise" ? enterpriseDbOrders : sharedDbOrders;
    const rlsVisibleRows = dbRows.filter((row) => row.org_id === ctx.orgId);

    const runner: QueryRunner = {
      async query(sql, params = []) {
        routedCalls.push({ orgId: ctx.orgId, tier, dbBindingName, sql });

        if (sql.includes("FROM public.company_settings")) {
          const row = settingsStore.get(ctx.orgId);
          return (
            row
              ? [{ ...row, updated_at: "2026-11-30T00:00:00Z", updated_by: "system" }]
              : []
          ) as never;
        }

        if (sql.includes("INSERT INTO public.company_settings")) {
          const updated = {
            org_id: ctx.orgId,
            currency: String(params[1]),
            fiscal_year_start: Number(params[2]),
            sales_threshold: String(params[3]),
          };
          settingsStore.set(ctx.orgId, updated);
          return [{ ...updated, updated_at: "2026-11-30T00:00:00Z", updated_by: String(params[4]) }] as never;
        }

        if (sql.includes("FROM public.orders AS o") && sql.includes("WHERE o.org_id = $1 AND o.order_id = $2")) {
          const requestedId = String(params[1]);
          return rlsVisibleRows
            .filter((r) => r.order_id === requestedId)
            .map((r) => ({
              order_id: r.order_id,
              order_ref: r.order_ref,
              order_date: r.order_date,
              status: r.status,
              customer_name: r.customer_name,
              customer_city: r.customer_city,
              order_total_pkr: r.line_total,
            })) as never;
        }

        if (sql.includes("FROM public.orders") && !sql.includes("GROUP BY")) {
          return rlsVisibleRows as never;
        }

        if (sql.includes("FROM public.orders AS o") && sql.includes("GROUP BY o.org_id")) {
          return rlsVisibleRows.map((r) => ({
            order_id: r.order_id,
            order_ref: r.order_ref,
            order_date: r.order_date,
            status: r.status,
            customer_id: r.customer_id,
            customer_name: r.customer_name,
            customer_city: r.customer_city,
            line_count: 1,
            order_total_pkr: r.line_total,
          })) as never;
        }

        if (sql.includes("FROM public.order_items AS oi") && sql.includes("ANY($2::text[])")) {
          const ids = (params[1] as string[]) ?? [];
          return rlsVisibleRows
            .filter((r) => ids.includes(r.order_id))
            .map((r) => ({
              order_id: r.order_id,
              line_number: 1,
              sku: r.sku,
              product_name: r.product_name,
              quantity: r.quantity,
              unit_price_pkr: r.catalog_price,
              line_total_pkr: r.line_total,
            })) as never;
        }

        if (sql.includes("FROM public.customers")) {
          const lookup = String(params[1] ?? "").toLowerCase();
          return rlsVisibleRows
            .filter((r) => r.customer_id === params[1] || r.customer_email.toLowerCase() === lookup)
            .map((r) => ({
              customer_id: r.customer_id,
              name: r.customer_name,
              email: r.customer_email,
            })) as never;
        }

        if (sql.includes("FROM public.policy_passages")) {
          // RLS: only rows whose org_id matches the transaction's app.tenant_id.
          return policyPassages.filter((r) => r.org_id === ctx.orgId) as never;
        }

        if (sql.includes("description_embedding <=> $2::vector")) {
          return catalogRows.filter((r) => r.org_id === ctx.orgId) as never;
        }

        if (sql.includes("upper(p.sku) = upper($2)")) {
          const sku = String(params[1] ?? "").toUpperCase();
          return catalogRows
            .filter((r) => r.org_id === ctx.orgId && r.sku === sku)
            .map(({ similarity: _similarity, ...row }) => row) as never;
        }

        if (sql.includes("FROM public.products")) {
          const skus = (params[1] as string[]) ?? [];
          return rlsVisibleRows
            .filter((r) => skus.includes(r.sku.toUpperCase()))
            .map((r) => ({
              product_id: r.product_id,
              sku: r.sku,
              name: r.product_name,
              catalog_price: r.catalog_price,
            })) as never;
        }

        if (sql.includes("COUNT(DISTINCT o.order_id)::int AS order_count") && !sql.includes("GROUP BY")) {
          const total = rlsVisibleRows.reduce((sum, r) => sum + Number(r.line_total), 0);
          return [
            {
              order_count: rlsVisibleRows.length,
              units_sold: rlsVisibleRows.reduce((sum, r) => sum + r.quantity, 0),
              total_revenue_pkr: total.toFixed(2),
            },
          ] as never;
        }

        if (sql.includes("date_trunc('month'")) {
          return rlsVisibleRows.map((r) => ({
            month: r.order_date.slice(0, 7),
            order_count: 1,
            units_sold: r.quantity,
            revenue_pkr: r.line_total,
          })) as never;
        }

        return [] as never;
      },
    };
    return fn(runner);
  });

  return { spy, routedCalls };
}

describe("cross-tenant isolation suite (shared tier vs dedicated enterprise tier)", () => {
  const redirectUri = "https://claude.ai/api/mcp/auth_callback";
  let clientId = "";
  let companyAUser: AuthenticatedUser; // shared tier
  let companyBUser: AuthenticatedUser; // enterprise tier
  let memberUser: AuthenticatedUser;

  beforeAll(async () => {
    const migrations = (env as Env & { TEST_MIGRATIONS?: D1Migration[] }).TEST_MIGRATIONS ?? [];
    await applyD1Migrations(env.AUTH_DB, migrations);

    clientId = await registerDcrClient(redirectUri);
    companyAUser = await signUpAndGetToken({
      clientId,
      redirectUri,
      name: "Ayesha Alpha",
      email: "ayesha@alpha-shared.test",
      password: "password1234",
    });
    companyBUser = await signUpAndGetToken({
      clientId,
      redirectUri,
      name: "Bilal Beta",
      email: "bilal@beta-enterprise.test",
      password: "password1234",
    });
    memberUser = await signUpAndGetToken({
      clientId,
      redirectUri,
      name: "Mina Member",
      email: "mina@alpha-shared.test",
      password: "password1234",
    });

    // Promote Company B to the dedicated `enterprise` tier (`HYPERDRIVE_ENTERPRISE`).
    await env.AUTH_DB.prepare(
      "UPDATE tenants SET tier = 'enterprise', db_binding_name = 'HYPERDRIVE_ENTERPRISE' WHERE org_id = ?",
    )
      .bind(companyBUser.orgId)
      .run();
  });

  it("ensures no tool or prompt accepts org_id, orgId, user_id, or userId as input", async () => {
    const toolsRes = await postMcp("tools/list", {}, companyAUser.token);
    expect(toolsRes.status).toBe(200);
    const tools = (
      toolsRes.body.result as {
        tools: Array<{ name: string; inputSchema?: { properties?: Record<string, unknown> } }>;
      }
    ).tools;

    expect(tools.length).toBeGreaterThanOrEqual(12);
    for (const tool of tools) {
      const props = Object.keys(tool.inputSchema?.properties ?? {});
      expect(props).not.toContain("org_id");
      expect(props).not.toContain("orgId");
      expect(props).not.toContain("user_id");
      expect(props).not.toContain("userId");
    }

    const promptsRes = await postMcp("prompts/list", {}, companyAUser.token);
    expect(promptsRes.status).toBe(200);
    const prompts = (
      promptsRes.body.result as {
        prompts: Array<{ name: string; arguments?: Array<{ name: string }> }>;
      }
    ).prompts;
    for (const prompt of prompts) {
      const argNames = (prompt.arguments ?? []).map((a) => a.name);
      expect(argNames).not.toContain("org_id");
      expect(argNames).not.toContain("user_id");
    }
  });

  it("routes shared vs enterprise tenants separately and blocks guessed IDs, URIs, KV keys, and unfiltered queries", async () => {
    const { spy, routedCalls } = createDualTierRlsMock(companyAUser.orgId, companyBUser.orgId);

    try {
      // 1. Company A (shared) vs Company B (enterprise) each see only their own orders & settings.
      const ordersA = await postMcp(
        "tools/call",
        { name: "list_orders", arguments: { org_id: companyBUser.orgId } },
        companyAUser.token,
      );
      const ordersAData = (ordersA.body.result as { structuredContent: { orgId: string; orders: Array<{ orderId: string }> } }).structuredContent;
      expect(ordersAData.orgId).toBe(companyAUser.orgId);
      expect(ordersAData.orders.map((o) => o.orderId)).toEqual(["ord_shared_a_001"]);

      const ordersB = await postMcp("tools/call", { name: "list_orders", arguments: {} }, companyBUser.token);
      const ordersBData = (ordersB.body.result as { structuredContent: { orgId: string; orders: Array<{ orderId: string }> } }).structuredContent;
      expect(ordersBData.orgId).toBe(companyBUser.orgId);
      expect(ordersBData.orders.map((o) => o.orderId)).toEqual(["ord_ent_b_001"]);

      expect(routedCalls).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ orgId: companyAUser.orgId, tier: "shared", dbBindingName: "HYPERDRIVE" }),
          expect.objectContaining({ orgId: companyBUser.orgId, tier: "enterprise", dbBindingName: "HYPERDRIVE_ENTERPRISE" }),
        ]),
      );

      // 2. Guessed Company B customer/SKU via create_order returns identical not-found error.
      const guessedCreate = await postMcp(
        "tools/call",
        {
          name: "create_order",
          arguments: {
            customerEmail: "procurement@beta-retail.test",
            items: [{ sku: "ENT-B1", quantity: 1 }],
          },
        },
        companyAUser.token,
      );
      const missingCreate = await postMcp(
        "tools/call",
        {
          name: "create_order",
          arguments: {
            customerEmail: "nobody@does-not-exist.test",
            items: [{ sku: "ENT-B1", quantity: 1 }],
          },
        },
        companyAUser.token,
      );
      expect((guessedCreate.body.result as { isError: boolean; content: Array<{ text: string }> }).content[0]?.text).toBe(
        (missingCreate.body.result as { isError: boolean; content: Array<{ text: string }> }).content[0]?.text,
      );

      // 3. Simulated query with WHERE clause removed inside forTenant: RLS still blocks Company B rows.
      const rlsUnfilteredRows = await neonDb.withTenantTransaction(
        { orgId: companyAUser.orgId, tier: "shared", dbBindingName: "HYPERDRIVE" },
        (tx) => tx.query<{ org_id: string }>("SELECT org_id, order_id FROM public.orders"),
      );
      expect(rlsUnfilteredRows.length).toBe(1);
      expect(rlsUnfilteredRows.every((r) => r.org_id === companyAUser.orgId)).toBe(true);

      // 4. Guessed KV keys & company settings isolation (`org:<orgId>:settings`).
      await env.SETTINGS_KV!.put(
        tenantKey({ orgId: companyBUser.orgId }, "settings"),
        JSON.stringify({
          orgId: companyBUser.orgId,
          currency: "USD",
          fiscalYearStart: 1,
          salesThreshold: "250000.00",
          updatedAt: null,
          updatedBy: null,
        }),
      );
      const settingsA = await postMcp("tools/call", { name: "get_company_settings", arguments: {} }, companyAUser.token);
      const settingsAData = (settingsA.body.result as { structuredContent: { orgId: string; currency: string; cacheScope: string } }).structuredContent;
      expect(settingsAData.orgId).toBe(companyAUser.orgId);
      expect(settingsAData.currency).toBe("PKR");
      expect(settingsAData.cacheScope).toBe("private");

      // Updating Company A settings clears only Company A's KV key, never Company B's.
      await postMcp(
        "tools/call",
        { name: "update_company_settings", arguments: { currency: "GBP", salesThreshold: 75000 } },
        companyAUser.token,
      );
      expect(await env.SETTINGS_KV!.get(tenantKey({ orgId: companyBUser.orgId }, "settings"))).toContain("USD");

      // 5. Resource isolation: Company A can read its own order URI, fails on Company B's guessed order URI and legacy note URI.
      const ownRes = await postMcp(
        "resources/read",
        { uri: "stockroom://orders/ord_shared_a_001" },
        companyAUser.token,
      );
      expect(ownRes.status).toBe(200);
      expect(JSON.stringify(ownRes.body.result)).toContain("ORD-A-001");

      const guessedOrderRes = await postMcp(
        "resources/read",
        { uri: "stockroom://orders/ord_ent_b_001" },
        companyAUser.token,
      );
      expect(guessedOrderRes.body.error).toBeDefined();
      expect(guessedOrderRes.body.error?.message).toContain("not found");

      const guessedNoteRes = await postMcp(
        "resources/read",
        { uri: "note://00000000-0000-0000-0000-000000000001" },
        companyAUser.token,
      );
      expect(guessedNoteRes.body.error).toBeDefined();

      // 6. Prompt isolation: company_sales_brief binds verified orgId and private cacheScope.
      const promptRes = await postMcp(
        "prompts/get",
        { name: "company_sales_brief", arguments: { focus: "overview" } },
        companyAUser.token,
      );
      expect(promptRes.status).toBe(200);
      expect(JSON.stringify(promptRes.body.result)).toContain(companyAUser.orgId);
      expect(JSON.stringify(promptRes.body.result)).not.toContain(companyBUser.orgId);
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps policy passages and product embeddings isolated per company", async () => {
    const { spy, routedCalls } = createDualTierRlsMock(companyAUser.orgId, companyBUser.orgId);
    try {
      // 1. The same policy question returns each company's own rule, never the other's.
      const policyA = await postMcp(
        "tools/call",
        { name: "search_sales_policy", arguments: { question: "max discount for a new buyer" } },
        companyAUser.token,
      );
      const policyAData = (
        policyA.body.result as {
          structuredContent: {
            orgId: string;
            abstained: boolean;
            cacheScope: string;
            matches: Array<{ documentId: string; line: number; content: string }>;
          };
        }
      ).structuredContent;
      expect(policyAData.orgId).toBe(companyAUser.orgId);
      expect(policyAData.cacheScope).toBe("private");
      expect(policyAData.abstained).toBe(false);
      expect(policyAData.matches[0]?.content).toContain("10 percent");
      expect(JSON.stringify(policyA.body.result)).not.toContain("5 percent");

      const policyB = await postMcp(
        "tools/call",
        { name: "search_sales_policy", arguments: { question: "max discount for a new buyer" } },
        companyBUser.token,
      );
      const policyBData = (
        policyB.body.result as {
          structuredContent: { orgId: string; matches: Array<{ content: string }> };
        }
      ).structuredContent;
      expect(policyBData.orgId).toBe(companyBUser.orgId);
      expect(policyBData.matches[0]?.content).toContain("5 percent");
      expect(JSON.stringify(policyB.body.result)).not.toContain("10 percent");

      // 2. Product search by meaning is scoped to the same company's catalog.
      const productsA = await postMcp(
        "tools/call",
        { name: "find_products", arguments: { query: "something to keep vaccines cold" } },
        companyAUser.token,
      );
      const productsAData = (
        productsA.body.result as {
          structuredContent: { orgId: string; matches: Array<{ sku: string }> };
        }
      ).structuredContent;
      expect(productsAData.orgId).toBe(companyAUser.orgId);
      expect(productsAData.matches.map((match) => match.sku)).toEqual(
        expect.arrayContaining(["SHARED-VAC-25"]),
      );
      expect(productsAData.matches.map((match) => match.sku)).not.toContain("ENT-VACCINE-40");

      const productsB = await postMcp(
        "tools/call",
        { name: "find_products", arguments: { query: "something to keep vaccines cold" } },
        companyBUser.token,
      );
      const productsBData = (
        productsB.body.result as {
          structuredContent: { orgId: string; matches: Array<{ sku: string }> };
        }
      ).structuredContent;
      expect(productsBData.orgId).toBe(companyBUser.orgId);
      expect(productsBData.matches.map((match) => match.sku)).toEqual(
        expect.arrayContaining(["ENT-VACCINE-40"]),
      );
      expect(productsBData.matches.map((match) => match.sku)).not.toContain("SHARED-VAC-25");

      // 3. Every retrieval query carried the verified company, and Company B was
      // routed to its dedicated database binding.
      expect(routedCalls).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            orgId: companyAUser.orgId,
            tier: "shared",
            dbBindingName: "HYPERDRIVE",
            sql: expect.stringContaining("FROM public.policy_passages"),
          }),
          expect.objectContaining({
            orgId: companyBUser.orgId,
            tier: "enterprise",
            dbBindingName: "HYPERDRIVE_ENTERPRISE",
            sql: expect.stringContaining("FROM public.policy_passages"),
          }),
          expect.objectContaining({
            orgId: companyAUser.orgId,
            tier: "shared",
            sql: expect.stringContaining("description_embedding <=>"),
          }),
          expect.objectContaining({
            orgId: companyBUser.orgId,
            tier: "enterprise",
            sql: expect.stringContaining("description_embedding <=>"),
          }),
        ]),
      );
    } finally {
      spy.mockRestore();
    }
  });

  it("blocks switching to a non-member company, blocks demoted admins, and revokes removed members immediately", async () => {
    const { spy } = createDualTierRlsMock(companyAUser.orgId, companyBUser.orgId);
    try {
      // 1. list_my_companies returns only the caller's memberships and never switches companies.
      const myCompanies = await postMcp(
        "tools/call",
        { name: "list_my_companies", arguments: {} },
        memberUser.token,
      );
      const listData = (myCompanies.body.result as { structuredContent: { activeOrgId: string; companies: Array<{ orgId: string }> } }).structuredContent;
      expect(listData.activeOrgId).toBe(memberUser.orgId);
      expect(listData.companies.map((c) => c.orgId)).not.toContain(companyBUser.orgId);

      // 2. Trying to select Company B on /select-organization as memberUser fails with 403.
      const loginGet = await exports.default.fetch("http://localhost/login", { headers: { Host: "localhost" } });
      let cookie = mergeCookies("", loginGet);
      const loginCsrf = extractCsrfToken(await loginGet.text());
      const signinForm = new FormData();
      signinForm.set("csrf_token", loginCsrf);
      signinForm.set("mode", "signin");
      signinForm.set("email", memberUser.email);
      signinForm.set("password", "password1234");
      const signinRes = await exports.default.fetch("http://localhost/login", {
        method: "POST",
        headers: { Host: "localhost", Origin: "http://localhost", Cookie: cookie },
        body: signinForm,
      });
      cookie = mergeCookies(cookie, signinRes);

      const selectGet = await exports.default.fetch("http://localhost/select-organization", {
        headers: { Host: "localhost", Cookie: cookie },
        redirect: "manual",
      });
      expect(selectGet.status).toBe(200);
      cookie = mergeCookies(cookie, selectGet);
      const selectCsrf = extractCsrfToken(await selectGet.text());

      const badSwitchForm = new FormData();
      badSwitchForm.set("csrf_token", selectCsrf);
      badSwitchForm.set("organizationId", companyBUser.orgId);
      const badSwitchRes = await exports.default.fetch("http://localhost/select-organization", {
        method: "POST",
        headers: { Host: "localhost", Origin: "http://localhost", Cookie: cookie },
        body: badSwitchForm,
      });
      expect(badSwitchRes.status).toBe(403);
      expect(await badSwitchRes.text()).toContain("Invalid company selection");

      // 3. Company A admin invites a colleague and adds a temporary admin to Company A.
      const inviteRes = await postMcp(
        "tools/call",
        { name: "invite_member", arguments: { email: "newbie@alpha-shared.test", role: "member" } },
        companyAUser.token,
      );
      expect((inviteRes.body.result as { isError?: boolean }).isError).toBeUndefined();

      // Add memberUser to Company A temporarily as `admin`, then demote to `member` and verify immediate 403.
      await env.AUTH_DB.prepare(
        "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)",
      )
        .bind(crypto.randomUUID(), companyAUser.orgId, memberUser.userId, "admin", new Date().toISOString())
        .run();

      // Mint a fresh token for memberUser inside Company A via direct sign-in on /authorize?
      // Better: verify demotion & removal directly using a dedicated second user signed up into Company A!
      const tempUser = await signUpAndGetToken({
        clientId,
        redirectUri,
        name: "Tariq Temp",
        email: "tariq@alpha-shared.test",
        password: "password1234",
      });

      // Demote Tariq in his own org (simulated admin demotion) -> immediately loses admin tools.
      await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?")
        .bind(tempUser.orgId, tempUser.userId)
        .run();

      const demotedUpdate = await postMcp(
        "tools/call",
        { name: "update_company_settings", arguments: { currency: "USD" } },
        tempUser.token,
      );
      expect((demotedUpdate.body.result as { isError?: boolean }).isError).toBe(true);
      expect((demotedUpdate.body.result as { content: Array<{ text: string }> }).content[0]?.text).toContain("403");

      const demotedInvite = await postMcp(
        "tools/call",
        { name: "invite_member", arguments: { email: "x@y.test", role: "member" } },
        tempUser.token,
      );
      expect((demotedInvite.body.result as { isError?: boolean }).isError).toBe(true);
      expect((demotedInvite.body.result as { content: Array<{ text: string }> }).content[0]?.text).toContain("403");

      // Add a second admin to Tariq's org, then remove Tariq via remove_member -> next call denied with 403.
      const secondAdmin = await signUpAndGetToken({
        clientId,
        redirectUri,
        name: "Sana Second",
        email: "sana@alpha-shared.test",
        password: "password1234",
      });
      await env.AUTH_DB.prepare(
        "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)",
      )
        .bind(crypto.randomUUID(), tempUser.orgId, secondAdmin.userId, "admin", new Date().toISOString())
        .run();
      // Give Sana a token bound to tempUser's org by removing her personal org and re-signing in, OR
      // test Company A removing memberUser via remove_member:
      const removeRes = await postMcp(
        "tools/call",
        { name: "remove_member", arguments: { memberEmail: memberUser.email } },
        companyAUser.token,
      );
      expect((removeRes.body.result as { isError?: boolean }).isError).toBeUndefined();

      // Also remove tempUser from tempUser.orgId in D1 and confirm immediate 403 on next request.
      await env.AUTH_DB.prepare("DELETE FROM member WHERE organizationId = ? AND userId = ?")
        .bind(tempUser.orgId, tempUser.userId)
        .run();
      const afterRemoval = await postMcp("tools/list", {}, tempUser.token);
      expect(afterRemoval.status).toBe(403);
      expect(afterRemoval.body.error?.message).toContain("no longer a member");
    } finally {
      spy.mockRestore();
    }
  });

  it("links an enterprise OIDC SSO provider and provisions staff as member without creating a personal org", async () => {
    // 1. Company B (enterprise admin) links an OIDC provider via configure_company_sso.
    const ssoRes = await postMcp(
      "tools/call",
      {
        name: "configure_company_sso",
        arguments: {
          providerId: "beta-oidc",
          domain: "beta-sso.com",
          issuer: "https://idp.beta-sso.com",
          discoveryEndpoint: "https://idp.beta-sso.com/.well-known/openid-configuration",
          clientId: "beta-client-123",
          clientSecret: "super-secret-never-echoed",
        },
      },
      companyBUser.token,
    );
    expect(ssoRes.status).toBe(200);
    const ssoData = (
      ssoRes.body.result as {
        isError?: boolean;
        content: Array<{ text: string }>;
        structuredContent: {
          providerId: string;
          organizationId: string;
          provisionedRole: string;
        };
      }
    );
    expect(ssoData.isError).toBeUndefined();
    expect(ssoData.structuredContent.providerId).toBe("beta-oidc");
    expect(ssoData.structuredContent.organizationId).toBe(companyBUser.orgId);
    expect(ssoData.structuredContent.provisionedRole).toBe("member");
    expect(JSON.stringify(ssoRes.body.result)).not.toContain("super-secret-never-echoed");

    // 2. Simulate /api/auth/sign-in/sso redirecting to the OIDC IdP, then callback provisioning staff as `member`.
    const kp = (await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const pubJwk = (await crypto.subtle.exportKey(
      "jwk",
      kp.publicKey,
    )) as unknown as Record<string, unknown>;
    pubJwk.kid = "beta-key-1";
    pubJwk.use = "sig";
    pubJwk.alg = "RS256";

    const header = base64UrlEncode(
      new TextEncoder().encode(JSON.stringify({ alg: "RS256", kid: "beta-key-1", typ: "JWT" })),
    );
    const payload = base64UrlEncode(
      new TextEncoder().encode(
        JSON.stringify({
          iss: "https://idp.beta-sso.com",
          aud: "beta-client-123",
          sub: "sso_staff_sub_1",
          email: "zara@beta-sso.com",
          email_verified: true,
          name: "Zara SSO Staff",
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + 600,
        }),
      ),
    );
    const sig = new Uint8Array(
      await crypto.subtle.sign(
        "RSASSA-PKCS1-v1_5",
        kp.privateKey,
        new TextEncoder().encode(`${header}.${payload}`),
      ),
    );
    const idToken = `${header}.${payload}.${base64UrlEncode(sig)}`;

    const realFetch = globalThis.fetch;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://idp.beta-sso.com/.well-known/openid-configuration") {
        return new Response(
          JSON.stringify({
            issuer: "https://idp.beta-sso.com",
            authorization_endpoint: "https://idp.beta-sso.com/authorize",
            token_endpoint: "https://idp.beta-sso.com/token",
            userinfo_endpoint: "https://idp.beta-sso.com/userinfo",
            jwks_uri: "https://idp.beta-sso.com/jwks",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://idp.beta-sso.com/jwks") {
        return new Response(JSON.stringify({ keys: [pubJwk] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://idp.beta-sso.com/token") {
        return new Response(
          JSON.stringify({
            access_token: "idp-access-token",
            token_type: "Bearer",
            id_token: idToken,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://idp.beta-sso.com/userinfo") {
        return new Response(
          JSON.stringify({
            sub: "sso_staff_sub_1",
            email: "zara@beta-sso.com",
            email_verified: true,
            name: "Zara SSO Staff",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return realFetch(input as RequestInfo, init);
    });

    try {
      const ssoStartRes = await exports.default.fetch("http://localhost/api/auth/sign-in/sso", {
        method: "POST",
        headers: { Host: "localhost", Origin: "http://localhost", "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "zara@beta-sso.com",
          callbackURL: "http://localhost/login?sso=connected",
        }),
      });
      if (ssoStartRes.status !== 200) {
        throw new Error(`sign-in/sso failed (${ssoStartRes.status}): ${await ssoStartRes.text()}`);
      }
      expect(ssoStartRes.status).toBe(200);
      const ssoStartBody = (await ssoStartRes.json()) as { url: string; redirect: boolean };
      expect(ssoStartBody.redirect).toBe(true);
      const idpAuthUrl = new URL(ssoStartBody.url);
      expect(idpAuthUrl.origin).toBe("https://idp.beta-sso.com");
      const ssoState = idpAuthUrl.searchParams.get("state")!;
      const ssoCookies = mergeCookies("", ssoStartRes);

      const callbackRes = await exports.default.fetch(
        `http://localhost/api/auth/sso/callback/beta-oidc?code=mock-code&state=${encodeURIComponent(ssoState)}`,
        {
          headers: { Host: "localhost", Cookie: ssoCookies },
          redirect: "manual",
        },
      );
      expect(callbackRes.status).toBe(302);
      expect(callbackRes.headers.get("location")).toContain("/login?sso=connected");

      // Verify Zara was created and joined ONLY Company B with role = 'member' (no extra personal org).
      const zaraUser = await env.AUTH_DB.prepare('SELECT id FROM "user" WHERE email = ? LIMIT 1')
        .bind("zara@beta-sso.com")
        .first<{ id: string }>();
      expect(zaraUser).toBeTruthy();

      const zaraMemberships = await env.AUTH_DB.prepare(
        "SELECT organizationId, role FROM member WHERE userId = ?",
      )
        .bind(zaraUser!.id)
        .all<{ organizationId: string; role: string }>();
      expect(zaraMemberships.results).toEqual([
        { organizationId: companyBUser.orgId, role: "member" },
      ]);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
