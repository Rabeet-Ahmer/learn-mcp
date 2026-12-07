import type { AppAuth } from "./config.js";

const CSRF_COOKIE_NAME = "__stockroom_ui_csrf";
const CSRF_TTL_MS = 4 * 60 * 60 * 1000;
const CSRF_NONCE_PATTERN = /^[a-f0-9-]{16,128}$/i;

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function toHex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function signCsrfPayload(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return toHex(sig);
}

function readCookies(headers: Headers, name: string): string[] {
  const raw = headers.get("cookie");
  if (!raw) return [];
  const matches: string[] = [];
  for (const part of raw.split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq > 0 && trimmed.slice(0, eq) === name) {
      matches.push(trimmed.slice(eq + 1));
    }
  }
  return matches;
}

/**
 * Issues a CSRF form token bound to a persistent browser-session cookie nonce.
 * Reuses an existing valid cookie nonce rather than rotating on every GET so
 * parallel tabs, popups, and back-navigation do not invalidate active forms.
 */
async function issueCsrfToken(
  request: Request,
  secret: string,
  pathname: string,
  isSecure: boolean,
): Promise<{ token: string; setCookieHeader: string }> {
  const existing = readCookies(request.headers, CSRF_COOKIE_NAME).find((value) =>
    CSRF_NONCE_PATTERN.test(value),
  );
  const nonce = existing ?? crypto.randomUUID();
  const expiresAt = String(Date.now() + CSRF_TTL_MS);
  const payload = `${nonce}.${expiresAt}.${pathname}`;
  const sig = await signCsrfPayload(secret, payload);
  const token = `${payload}.${sig}`;
  const cookieAttrs = [
    `${CSRF_COOKIE_NAME}=${nonce}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.floor(CSRF_TTL_MS / 1000)}`,
    ...(isSecure ? ["Secure"] : []),
  ];
  return { token, setCookieHeader: cookieAttrs.join("; ") };
}

function logCsrfFailure(reason: string, details: Record<string, unknown>): void {
  console.warn("UI CSRF verification failed", JSON.stringify({ reason, ...details }));
}

async function verifyCsrfRequest(
  request: Request,
  secret: string,
  pathname: string,
  canonicalOrigin: string,
  formToken: string,
): Promise<boolean> {
  // Reject explicit cross-site fetches from modern browsers.
  const secFetchSite = request.headers.get("sec-fetch-site")?.toLowerCase();
  if (secFetchSite === "cross-site") {
    logCsrfFailure("sec_fetch_cross_site", { pathname, secFetchSite });
    return false;
  }

  // Enforce same-origin when Origin or Referer is present on browser form submissions.
  // Some browsers serialize Origin as "null" when Referrer-Policy restricts origin leakage;
  // allow "null" only when Fetch Metadata confirms a same-origin navigation/submission.
  const originHeader = request.headers.get("origin");
  if (originHeader === "null") {
    if (secFetchSite !== "same-origin") {
      logCsrfFailure("null_origin_without_same_origin_fetch", {
        pathname,
        secFetchSite: secFetchSite ?? null,
      });
      return false;
    }
  } else if (originHeader) {
    if (originHeader !== canonicalOrigin) {
      logCsrfFailure("origin_mismatch", {
        pathname,
        originHeader,
        canonicalOrigin,
        secFetchSite: secFetchSite ?? null,
      });
      return false;
    }
  } else {
    const refererHeader = request.headers.get("referer");
    if (refererHeader) {
      try {
        const refererOrigin = new URL(refererHeader).origin;
        if (refererOrigin !== canonicalOrigin) {
          logCsrfFailure("referer_mismatch", { pathname, refererOrigin, canonicalOrigin });
          return false;
        }
      } catch {
        logCsrfFailure("referer_invalid", { pathname });
        return false;
      }
    }
  }

  const cookieNonces = readCookies(request.headers, CSRF_COOKIE_NAME);
  if (cookieNonces.length === 0 || !formToken) {
    logCsrfFailure("missing_cookie_or_token", {
      pathname,
      cookieCount: cookieNonces.length,
      hasFormToken: Boolean(formToken),
      hasCookieHeader: request.headers.has("cookie"),
      secFetchSite: secFetchSite ?? null,
    });
    return false;
  }

  const parts = formToken.split(".");
  if (parts.length !== 4) {
    logCsrfFailure("malformed_token", { pathname, partsLength: parts.length });
    return false;
  }
  const [nonce, expiresAtStr, tokenPath, sig] = parts as [string, string, string, string];
  if (!cookieNonces.some((cookieNonce) => constantTimeEqual(nonce, cookieNonce))) {
    logCsrfFailure("nonce_mismatch", {
      pathname,
      cookieCount: cookieNonces.length,
      nonceLen: nonce.length,
      cookieLengths: cookieNonces.map((c) => c.length),
    });
    return false;
  }
  if (tokenPath !== pathname) {
    logCsrfFailure("path_mismatch", { pathname, tokenPath });
    return false;
  }

  const expiresAt = Number(expiresAtStr);
  if (!Number.isFinite(expiresAt) || Date.now() > expiresAt) {
    logCsrfFailure("expired", {
      pathname,
      expiresAt,
      now: Date.now(),
    });
    return false;
  }

  const expectedSig = await signCsrfPayload(secret, `${nonce}.${expiresAtStr}.${tokenPath}`);
  const valid = constantTimeEqual(sig, expectedSig);
  if (!valid) {
    logCsrfFailure("sig_mismatch", { pathname });
  }
  return valid;
}

function renderPage(title: string, body: string, status = 200, extraHeaders?: Headers): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)} — Stockroom MCP</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f4f6fb;
      --bg-glow: radial-gradient(circle at 20% 10%, #dbeafe 0%, transparent 48%),
        radial-gradient(circle at 85% 90%, #e0e7ff 0%, transparent 45%);
      --surface: #ffffff;
      --surface-muted: #f8fafc;
      --text: #0f172a;
      --text-muted: #475569;
      --border: #e2e8f0;
      --border-strong: #cbd5e1;
      --accent: #2563eb;
      --accent-hover: #1d4ed8;
      --accent-ring: rgba(37, 99, 235, 0.2);
      --accent-soft: #eff6ff;
      --accent-soft-text: #1d4ed8;
      --error-bg: #fef2f2;
      --error-border: #fecaca;
      --error-text: #991b1b;
      --success-bg: #ecfdf5;
      --success-border: #a7f3d0;
      --success-text: #065f46;
      --shadow: 0 20px 45px -15px rgba(15, 23, 42, 0.12), 0 4px 12px rgba(15, 23, 42, 0.05);
      font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }

    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0b1120;
        --bg-glow: radial-gradient(circle at 20% 10%, rgba(37, 99, 235, 0.22) 0%, transparent 50%),
          radial-gradient(circle at 85% 90%, rgba(99, 102, 241, 0.18) 0%, transparent 48%);
        --surface: #111827;
        --surface-muted: #1e293b;
        --text: #f8fafc;
        --text-muted: #94a3b8;
        --border: #1f2937;
        --border-strong: #334155;
        --accent: #3b82f6;
        --accent-hover: #2563eb;
        --accent-ring: rgba(59, 130, 246, 0.28);
        --accent-soft: rgba(59, 130, 246, 0.14);
        --accent-soft-text: #93c5fd;
        --error-bg: rgba(239, 68, 68, 0.14);
        --error-border: rgba(239, 68, 68, 0.35);
        --error-text: #fca5a5;
        --success-bg: rgba(16, 185, 129, 0.14);
        --success-border: rgba(16, 185, 129, 0.35);
        --success-text: #6ee7b7;
        --shadow: 0 24px 50px -12px rgba(0, 0, 0, 0.55);
      }
    }

    * { box-sizing: border-box; }

    body {
      margin: 0;
      min-height: 100vh;
      padding: 2rem 1rem;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      background-color: var(--bg);
      background-image: var(--bg-glow);
      color: var(--text);
      line-height: 1.5;
    }

    main {
      width: 100%;
      max-width: 440px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 1.75rem;
      box-shadow: var(--shadow);
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 0.65rem;
      margin-bottom: 1.25rem;
    }

    .brand-mark {
      width: 34px;
      height: 34px;
      border-radius: 10px;
      background: linear-gradient(135deg, #2563eb 0%, #4f46e5 100%);
      color: #fff;
      font-weight: 700;
      font-size: 1rem;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      letter-spacing: -0.02em;
      flex-shrink: 0;
      box-shadow: 0 4px 10px rgba(37, 99, 235, 0.28);
    }

    .brand-text {
      display: flex;
      flex-direction: column;
    }

    .brand-name {
      font-size: 0.92rem;
      font-weight: 700;
      letter-spacing: -0.01em;
    }

    .brand-tag {
      font-size: 0.74rem;
      color: var(--text-muted);
    }

    h1 {
      font-size: 1.35rem;
      font-weight: 700;
      letter-spacing: -0.02em;
      margin: 0 0 0.35rem;
    }

    p.sub {
      margin: 0 0 1.25rem;
      font-size: 0.92rem;
      color: var(--text-muted);
    }

    label {
      display: block;
      font-size: 0.84rem;
      font-weight: 600;
      margin: 0.85rem 0 0.35rem;
      color: var(--text);
    }

    input, select {
      width: 100%;
      padding: 0.62rem 0.78rem;
      border-radius: 10px;
      border: 1px solid var(--border-strong);
      background: var(--surface);
      color: var(--text);
      font-size: 0.95rem;
      transition: border-color 0.15s ease, box-shadow 0.15s ease;
    }

    input:focus, select:focus {
      outline: none;
      border-color: var(--accent);
      box-shadow: 0 0 0 3px var(--accent-ring);
    }

    button {
      width: 100%;
      margin-top: 1.15rem;
      padding: 0.7rem 1rem;
      border-radius: 10px;
      border: 0;
      font-size: 0.95rem;
      font-weight: 600;
      cursor: pointer;
      background: var(--accent);
      color: #fff;
      transition: background-color 0.15s ease, transform 0.05s ease;
    }

    button:hover { background: var(--accent-hover); }
    button:active { transform: translateY(1px); }

    button.secondary {
      background: transparent;
      color: var(--text);
      border: 1px solid var(--border-strong);
      margin-top: 0.6rem;
    }

    button.secondary:hover {
      background: var(--surface-muted);
    }

    .error {
      background: var(--error-bg);
      border: 1px solid var(--error-border);
      color: var(--error-text);
      padding: 0.75rem 0.9rem;
      border-radius: 10px;
      margin-bottom: 1.1rem;
      font-size: 0.88rem;
      font-weight: 500;
    }

    .success-badge {
      display: inline-flex;
      align-items: center;
      gap: 0.4rem;
      background: var(--success-bg);
      border: 1px solid var(--success-border);
      color: var(--success-text);
      padding: 0.3rem 0.65rem;
      border-radius: 999px;
      font-size: 0.78rem;
      font-weight: 600;
      margin-bottom: 0.75rem;
    }

    .card {
      background: var(--surface-muted);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 0.9rem 1rem;
      margin: 1rem 0;
      font-size: 0.88rem;
    }

    .kv-row {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 0.75rem;
      padding: 0.4rem 0;
    }

    .kv-row + .kv-row {
      border-top: 1px solid var(--border);
    }

    .kv-label {
      color: var(--text-muted);
      font-weight: 500;
      flex-shrink: 0;
    }

    .kv-value {
      font-weight: 600;
      text-align: right;
      word-break: break-word;
    }

    .pills {
      display: flex;
      flex-wrap: wrap;
      justify-content: flex-end;
      gap: 0.35rem;
    }

    .pill {
      display: inline-block;
      background: var(--accent-soft);
      color: var(--accent-soft-text);
      padding: 0.15rem 0.5rem;
      border-radius: 999px;
      font-size: 0.76rem;
      font-weight: 600;
    }

    .user-pill {
      display: inline-block;
      background: var(--surface-muted);
      border: 1px solid var(--border);
      border-radius: 999px;
      padding: 0.22rem 0.65rem;
      font-size: 0.82rem;
      font-weight: 600;
      color: var(--text);
    }

    .tabs {
      position: relative;
    }

    .tab-radio {
      position: absolute;
      opacity: 0;
      pointer-events: none;
    }

    .tab-bar {
      display: grid;
      grid-template-columns: 1fr 1fr 1fr;
      gap: 0.3rem;
      background: var(--surface-muted);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 0.25rem;
      margin-bottom: 1rem;
    }

    .tab-label {
      margin: 0;
      text-align: center;
      padding: 0.48rem 0.5rem;
      border-radius: 8px;
      font-size: 0.82rem;
      font-weight: 600;
      color: var(--text-muted);
      cursor: pointer;
      transition: background-color 0.15s ease, color 0.15s ease, box-shadow 0.15s ease;
    }

    .tab-panel { display: none; }

    #tab-signin:checked ~ .tab-bar label[for="tab-signin"],
    #tab-signup:checked ~ .tab-bar label[for="tab-signup"],
    #tab-sso:checked ~ .tab-bar label[for="tab-sso"] {
      background: var(--surface);
      color: var(--text);
      box-shadow: 0 1px 3px rgba(15, 23, 42, 0.1);
    }

    #tab-signin:checked ~ #panel-signin { display: block; }
    #tab-signup:checked ~ #panel-signup { display: block; }
    #tab-sso:checked ~ #panel-sso { display: block; }

    .hint {
      margin: 0.75rem 0 0;
      font-size: 0.8rem;
      color: var(--text-muted);
      text-align: center;
    }

    footer {
      margin-top: 1.25rem;
      font-size: 0.78rem;
      color: var(--text-muted);
      text-align: center;
    }
  </style>
</head>
<body>
  <main>
    <div class="brand">
      <div class="brand-mark" aria-hidden="true">S</div>
      <div class="brand-text">
        <span class="brand-name">Stockroom Sales MCP</span>
        <span class="brand-tag">OAuth 2.1 Workspace Access</span>
      </div>
    </div>
    ${body}
  </main>
  <footer>Protected by OAuth 2.1 &amp; Better Auth</footer>
</body>
</html>`;
  const headers = new Headers(extraHeaders);
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("X-Frame-Options", "DENY");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "same-origin");
  // Omit `form-action 'self'` because Chromium applies `form-action` to post-POST 302 redirects,
  // which blocks redirecting from `/login` or `/consent` back to the client's `redirect_uri`.
  headers.set(
    "Content-Security-Policy",
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
  );
  return new Response(html, { status, headers });
}

function getSetCookiesList(headers: Headers): string[] {
  const getSetCookie = (headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  if (typeof getSetCookie === "function") {
    return getSetCookie.call(headers);
  }
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

function appendSetCookies(target: Headers, source: Headers): void {
  for (const cookie of getSetCookiesList(source)) {
    target.append("Set-Cookie", cookie);
  }
}

function mergeRequestCookies(baseHeaders: Headers, responseHeaders: Headers): Headers {
  const merged = new Headers(baseHeaders);
  const cookieMap = new Map<string, string>();
  const existing = merged.get("cookie") ?? "";
  for (const part of existing.split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq > 0) {
      cookieMap.set(trimmed.slice(0, eq), trimmed.slice(eq + 1));
    }
  }
  for (const raw of getSetCookiesList(responseHeaders)) {
    const firstPair = raw.split(";")[0]?.trim() ?? "";
    const eq = firstPair.indexOf("=");
    if (eq > 0) {
      cookieMap.set(firstPair.slice(0, eq), firstPair.slice(eq + 1));
    }
  }
  if (cookieMap.size > 0) {
    merged.set(
      "cookie",
      Array.from(cookieMap.entries())
        .map(([k, v]) => `${k}=${v}`)
        .join("; "),
    );
  }
  return merged;
}

async function callAuthJson(
  auth: AppAuth,
  origin: string,
  path: string,
  headers: Headers,
  body: Record<string, unknown>,
): Promise<{ response: Response; data: Record<string, unknown> | null }> {
  const forwardHeaders = new Headers();
  forwardHeaders.set("Content-Type", "application/json");
  forwardHeaders.set("Accept", "application/json");
  forwardHeaders.set("Origin", origin);
  if (path !== "/api/auth/sign-up/email" && path !== "/api/auth/sign-in/email") {
    const cookie = headers.get("cookie");
    if (cookie) {
      forwardHeaders.set("cookie", cookie);
    }
  }

  const req = new Request(`${origin}${path}`, {
    method: "POST",
    headers: forwardHeaders,
    body: JSON.stringify(body),
  });
  const response = await auth.handler(req);
  let data: Record<string, unknown> | null = null;
  try {
    data = (await response.json()) as Record<string, unknown>;
  } catch {
    data = null;
  }
  return { response, data };
}

/** Rejects protocol-relative (`//evil.example`) or invalid redirect targets. */
function isSafeInternalPath(target: string): boolean {
  return target.startsWith("/") && !target.startsWith("//");
}

function redirectWithCookies(location: string, ...cookieSources: Headers[]): Response {
  const headers = new Headers({ Location: location, "Cache-Control": "no-store" });
  for (const src of cookieSources) {
    appendSetCookies(headers, src);
  }
  return new Response(null, { status: 302, headers });
}

function isSecureRequest(request: Request, origin: string): boolean {
  return origin.startsWith("https://") || request.url.startsWith("https://");
}

function formatClientLabel(clientId: string): string {
  try {
    const parsed = new URL(clientId);
    return parsed.host;
  } catch {
    return clientId;
  }
}

async function renderLoginPage(
  request: Request,
  url: URL,
  secret: string,
  origin: string,
  errorMessage?: string,
  status = 200,
  activeTab: "signin" | "signup" | "sso" = "signin",
): Promise<Response> {
  const query = url.search.startsWith("?") ? url.search.slice(1) : "";
  const errorHtml = errorMessage ? `<div class="error">${escapeHtml(errorMessage)}</div>` : "";
  const { token, setCookieHeader } = await issueCsrfToken(
    request,
    secret,
    "/login",
    isSecureRequest(request, origin),
  );
  const extraHeaders = new Headers({ "Set-Cookie": setCookieHeader });
  const signinChecked = activeTab === "signin" ? " checked" : "";
  const signupChecked = activeTab === "signup" ? " checked" : "";
  const ssoChecked = activeTab === "sso" ? " checked" : "";

  return renderPage(
    "Sign in",
    `<h1>Connect your workspace</h1>
    <p class="sub">Sign in, create an account, or use your company's Enterprise SSO to authorize your MCP client.</p>
    ${errorHtml}
    <div class="tabs">
      <input class="tab-radio" type="radio" name="auth_tab" id="tab-signin"${signinChecked} />
      <input class="tab-radio" type="radio" name="auth_tab" id="tab-signup"${signupChecked} />
      <input class="tab-radio" type="radio" name="auth_tab" id="tab-sso"${ssoChecked} />
      <div class="tab-bar" role="tablist">
        <label class="tab-label" for="tab-signin">Sign in</label>
        <label class="tab-label" for="tab-signup">Create account</label>
        <label class="tab-label" for="tab-sso">Enterprise SSO</label>
      </div>
      <div class="tab-panel" id="panel-signin">
        <form method="post" action="/login${escapeHtml(url.search)}">
          <input type="hidden" name="csrf_token" value="${escapeHtml(token)}" />
          <input type="hidden" name="oauth_query" value="${escapeHtml(query)}" />
          <input type="hidden" name="mode" value="signin" />
          <label for="signin-email">Email</label>
          <input id="signin-email" name="email" type="email" required autocomplete="email" placeholder="you@company.com" />
          <label for="signin-password">Password</label>
          <input id="signin-password" name="password" type="password" required autocomplete="current-password" placeholder="Enter your password" />
          <button type="submit">Sign in</button>
        </form>
      </div>
      <div class="tab-panel" id="panel-signup">
        <form method="post" action="/login${escapeHtml(url.search)}">
          <input type="hidden" name="csrf_token" value="${escapeHtml(token)}" />
          <input type="hidden" name="oauth_query" value="${escapeHtml(query)}" />
          <input type="hidden" name="mode" value="signup" />
          <label for="signup-name">Full name</label>
          <input id="signup-name" name="name" type="text" required autocomplete="name" placeholder="Ayesha Khan" />
          <label for="signup-email">Email</label>
          <input id="signup-email" name="email" type="email" required autocomplete="email" placeholder="you@company.com" />
          <label for="signup-password">Password (min 8 chars)</label>
          <input id="signup-password" name="password" type="password" minlength="8" required autocomplete="new-password" placeholder="At least 8 characters" />
          <button type="submit">Create account</button>
          <p class="hint">A personal company workspace is created automatically.</p>
        </form>
      </div>
      <div class="tab-panel" id="panel-sso">
        <form method="post" action="/login${escapeHtml(url.search)}">
          <input type="hidden" name="csrf_token" value="${escapeHtml(token)}" />
          <input type="hidden" name="oauth_query" value="${escapeHtml(query)}" />
          <input type="hidden" name="mode" value="sso" />
          <label for="sso-email">Work email (or company domain)</label>
          <input id="sso-email" name="ssoIdentifier" type="text" required placeholder="staff@enterprise-retailer.test" />
          <button type="submit">Continue with Company SSO</button>
          <p class="hint">Redirects to your company's OIDC identity provider and assigns your organization membership.</p>
        </form>
      </div>
    </div>`,
    status,
    extraHeaders,
  );
}

async function renderSelectOrganizationPage(params: {
  request: Request;
  url: URL;
  secret: string;
  origin: string;
  email: string;
  memberships: Array<{ id: string; name: string; role: string }>;
  activeOrganizationId?: string;
  errorMessage?: string;
  status?: number;
}): Promise<Response> {
  const {
    request,
    url,
    secret,
    origin,
    email,
    memberships,
    activeOrganizationId,
    errorMessage,
    status = 200,
  } = params;
  const query = url.search.startsWith("?") ? url.search.slice(1) : "";
  const { token, setCookieHeader } = await issueCsrfToken(
    request,
    secret,
    "/select-organization",
    isSecureRequest(request, origin),
  );
  const errorHtml = errorMessage ? `<div class="error">${escapeHtml(errorMessage)}</div>` : "";
  const optionsHtml = memberships
    .map(
      (org) =>
        `<option value="${escapeHtml(org.id)}"${
          org.id === activeOrganizationId ? " selected" : ""
        }>${escapeHtml(org.name)} (${escapeHtml(org.role)})</option>`,
    )
    .join("");

  return renderPage(
    "Select Company",
    `<h1>Select a company</h1>
    <p class="sub">Signed in as <span class="user-pill">${escapeHtml(email)}</span>. Choose which company this MCP connection accesses:</p>
    ${errorHtml}
    <form method="post" action="/select-organization${escapeHtml(url.search)}">
      <input type="hidden" name="csrf_token" value="${escapeHtml(token)}" />
      <input type="hidden" name="oauth_query" value="${escapeHtml(query)}" />
      <label for="org-id">Company</label>
      <select id="org-id" name="organizationId" required>${optionsHtml}</select>
      <button type="submit">Continue</button>
    </form>`,
    status,
    new Headers({ "Set-Cookie": setCookieHeader }),
  );
}

async function renderConsentPage(params: {
  request: Request;
  url: URL;
  env: Env;
  secret: string;
  origin: string;
  email: string;
  activeOrganizationId?: string;
  errorMessage?: string;
  status?: number;
}): Promise<Response> {
  const {
    request,
    url,
    env,
    secret,
    origin,
    email,
    activeOrganizationId,
    errorMessage,
    status = 200,
  } = params;
  const query = url.search.startsWith("?") ? url.search.slice(1) : "";
  const clientId = url.searchParams.get("client_id") ?? "MCP Client";
  const clientLabel = formatClientLabel(clientId);
  const scope = url.searchParams.get("scope") ?? "openid profile email";
  const scopePills = scope
    .split(/\s+/)
    .filter(Boolean)
    .map((item) => `<span class="pill">${escapeHtml(item)}</span>`)
    .join("");
  const { token, setCookieHeader } = await issueCsrfToken(
    request,
    secret,
    "/consent",
    isSecureRequest(request, origin),
  );

  let companyName = "Personal Company";
  if (typeof activeOrganizationId === "string" && activeOrganizationId.length > 0) {
    const orgRow = await env.AUTH_DB.prepare(
      "SELECT name FROM organization WHERE id = ? LIMIT 1",
    )
      .bind(activeOrganizationId)
      .first<{ name: string }>();
    if (orgRow) {
      companyName = orgRow.name;
    }
  }

  const errorHtml = errorMessage ? `<div class="error">${escapeHtml(errorMessage)}</div>` : "";

  return renderPage(
    "Authorize MCP Access",
    `<h1>Authorize access</h1>
    <p class="sub"><strong>${escapeHtml(clientLabel)}</strong> is requesting access to your Stockroom Sales MCP server.</p>
    ${errorHtml}
    <div class="card">
      <div class="kv-row">
        <span class="kv-label">Account</span>
        <span class="kv-value">${escapeHtml(email)}</span>
      </div>
      <div class="kv-row">
        <span class="kv-label">Company</span>
        <span class="kv-value">${escapeHtml(companyName)}</span>
      </div>
      <div class="kv-row">
        <span class="kv-label">Client</span>
        <span class="kv-value">${escapeHtml(clientId)}</span>
      </div>
      <div class="kv-row">
        <span class="kv-label">Permissions</span>
        <span class="kv-value"><span class="pills">${scopePills}</span></span>
      </div>
    </div>
    <form method="post" action="/consent${escapeHtml(url.search)}">
      <input type="hidden" name="csrf_token" value="${escapeHtml(token)}" />
      <input type="hidden" name="oauth_query" value="${escapeHtml(query)}" />
      <input type="hidden" name="accept" value="true" />
      <button type="submit">Approve access</button>
    </form>
    <form method="post" action="/consent${escapeHtml(url.search)}">
      <input type="hidden" name="csrf_token" value="${escapeHtml(token)}" />
      <input type="hidden" name="oauth_query" value="${escapeHtml(query)}" />
      <input type="hidden" name="accept" value="false" />
      <button type="submit" class="secondary">Deny</button>
    </form>`,
    status,
    new Headers({ "Set-Cookie": setCookieHeader }),
  );
}

/** Handles `/login`, `/select-organization`, and `/consent` OAuth UI routes. */
export async function handleAuthUiRoute(
  request: Request,
  env: Env,
  getAuth: () => AppAuth,
  origin: string,
): Promise<Response | null> {
  const url = new URL(request.url);
  const secret = env.BETTER_AUTH_SECRET;

  if (url.pathname === "/login") {
    if (request.method === "GET") {
      if (url.searchParams.get("sso") === "connected") {
        return renderPage(
          "Signed in via SSO",
          `<div class="success-badge">SSO connected</div>
          <h1>You are connected</h1>
          <p class="sub">Single sign-on succeeded. You can return to Claude or ChatGPT to finish connecting this MCP server.</p>`,
        );
      }
      return renderLoginPage(request, url, secret, origin);
    }
    if (request.method === "POST") {
      const form = await request.formData();
      const csrfToken = String(form.get("csrf_token") ?? "");
      const rawMode = String(form.get("mode") ?? "signin");
      const mode: "signin" | "signup" | "sso" =
        rawMode === "signup" ? "signup" : rawMode === "sso" ? "sso" : "signin";
      if (!(await verifyCsrfRequest(request, secret, "/login", origin, csrfToken))) {
        return renderLoginPage(
          request,
          url,
          secret,
          origin,
          "Invalid or expired form session. Please try again.",
          403,
          mode,
        );
      }

      const email = String(form.get("email") ?? "").trim();
      const password = String(form.get("password") ?? "");
      const name = String(form.get("name") ?? "").trim();
      const ssoIdentifier = String(form.get("ssoIdentifier") ?? "").trim();
      const oauthQuery = String(form.get("oauth_query") ?? "");

      const auth = getAuth();
      if (mode === "sso") {
        const callbackURL = oauthQuery
          ? `${origin}/api/auth/oauth2/authorize?${oauthQuery}`
          : `${origin}/login?sso=connected`;
        const ssoPayload: Record<string, unknown> = ssoIdentifier.includes("@")
          ? { email: ssoIdentifier, callbackURL }
          : { domain: ssoIdentifier, callbackURL };

        const { response, data } = await callAuthJson(
          auth,
          origin,
          "/api/auth/sign-in/sso",
          request.headers,
          ssoPayload,
        );
        if (!response.ok || !data || typeof data.url !== "string") {
          const msg =
            (data && typeof data.message === "string" && data.message) ||
            "No SSO identity provider matched that email or company domain.";
          return renderLoginPage(request, url, secret, origin, msg, 400, "sso");
        }
        return redirectWithCookies(data.url, response.headers);
      }

      const endpoint = mode === "signup" ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email";
      const payload: Record<string, unknown> =
        mode === "signup"
          ? { name, email, password }
          : { email, password };
      if (oauthQuery) {
        payload.oauth_query = oauthQuery;
      }

      const { response, data } = await callAuthJson(auth, origin, endpoint, request.headers, payload);
      if (!response.ok) {
        const msg =
          (data && typeof data.message === "string" && data.message) ||
          "Sign-in failed. Check your email and password and try again.";
        return renderLoginPage(request, url, secret, origin, msg, 400, mode);
      }

      if (data && data.redirect === true && typeof data.url === "string") {
        // Better Auth returns either an internal route (/select-organization, /consent)
        // or the client's validated redirect_uri.
        return redirectWithCookies(data.url, response.headers);
      }

      if (oauthQuery) {
        return renderLoginPage(
          request,
          url,
          secret,
          origin,
          "Invalid or expired OAuth authorization request. Please restart from Claude or ChatGPT.",
          400,
          mode,
        );
      }

      const headers = new Headers();
      appendSetCookies(headers, response.headers);

      return renderPage(
        "Signed in",
        `<div class="success-badge">Signed in</div>
        <h1>You are connected</h1>
        <p class="sub">Signed in as <strong>${escapeHtml(email)}</strong>. You can return to Claude or ChatGPT to finish connecting this MCP server.</p>`,
        200,
        headers,
      );
    }
    return new Response("Method Not Allowed", { status: 405 });
  }

  if (url.pathname === "/select-organization") {
    const auth = getAuth();
    const session = await auth.api.getSession({ headers: request.headers });
    if (!session) {
      const target = isSafeInternalPath(`/login${url.search}`) ? `/login${url.search}` : "/login";
      return redirectWithCookies(target);
    }

    const memberships = await env.AUTH_DB.prepare(
      `SELECT o.id as id, o.name as name, m.role as role
       FROM member m
       INNER JOIN organization o ON o.id = m.organizationId
       WHERE m.userId = ?
       ORDER BY m.createdAt ASC`,
    )
      .bind(session.user.id)
      .all<{ id: string; name: string; role: string }>();

    const activeOrganizationId =
      typeof (session.session as Record<string, unknown>).activeOrganizationId === "string"
        ? ((session.session as Record<string, unknown>).activeOrganizationId as string)
        : undefined;

    if (request.method === "GET") {
      return renderSelectOrganizationPage({
        request,
        url,
        secret,
        origin,
        email: session.user.email,
        memberships: memberships.results,
        activeOrganizationId,
      });
    }

    if (request.method === "POST") {
      const form = await request.formData();
      const csrfToken = String(form.get("csrf_token") ?? "");
      if (!(await verifyCsrfRequest(request, secret, "/select-organization", origin, csrfToken))) {
        return renderSelectOrganizationPage({
          request,
          url,
          secret,
          origin,
          email: session.user.email,
          memberships: memberships.results,
          activeOrganizationId,
          errorMessage: "Invalid or expired form session. Please try again.",
          status: 403,
        });
      }

      const organizationId = String(form.get("organizationId") ?? "").trim();
      const oauthQuery = String(form.get("oauth_query") ?? "");

      const isMember = memberships.results.some((org) => org.id === organizationId);
      if (!isMember) {
        return renderSelectOrganizationPage({
          request,
          url,
          secret,
          origin,
          email: session.user.email,
          memberships: memberships.results,
          activeOrganizationId,
          errorMessage: "Invalid company selection.",
          status: 403,
        });
      }

      const setActive = await callAuthJson(
        auth,
        origin,
        "/api/auth/organization/set-active",
        request.headers,
        { organizationId },
      );
      if (!setActive.response.ok) {
        return renderSelectOrganizationPage({
          request,
          url,
          secret,
          origin,
          email: session.user.email,
          memberships: memberships.results,
          activeOrganizationId,
          errorMessage: "Unable to set active company.",
          status: 400,
        });
      }

      const mergedHeaders = mergeRequestCookies(request.headers, setActive.response.headers);

      const cont = await callAuthJson(
        auth,
        origin,
        "/api/auth/oauth2/continue",
        mergedHeaders,
        { postLogin: true, ...(oauthQuery ? { oauth_query: oauthQuery } : {}) },
      );

      if (cont.response.ok && cont.data && typeof cont.data.url === "string") {
        return redirectWithCookies(cont.data.url, setActive.response.headers, cont.response.headers);
      }

      return renderPage(
        "Company selected",
        `<div class="error">Unable to resume authorization flow. Please restart from your MCP client.</div>`,
        400,
      );
    }
    return new Response("Method Not Allowed", { status: 405 });
  }

  if (url.pathname === "/consent") {
    const auth = getAuth();
    const session = await auth.api.getSession({ headers: request.headers });
    if (!session) {
      const target = isSafeInternalPath(`/login${url.search}`) ? `/login${url.search}` : "/login";
      return redirectWithCookies(target);
    }

    const activeOrganizationId =
      typeof (session.session as Record<string, unknown>).activeOrganizationId === "string"
        ? ((session.session as Record<string, unknown>).activeOrganizationId as string)
        : undefined;

    if (request.method === "GET") {
      return renderConsentPage({
        request,
        url,
        env,
        secret,
        origin,
        email: session.user.email,
        activeOrganizationId,
      });
    }

    if (request.method === "POST") {
      const form = await request.formData();
      const csrfToken = String(form.get("csrf_token") ?? "");
      if (!(await verifyCsrfRequest(request, secret, "/consent", origin, csrfToken))) {
        return renderConsentPage({
          request,
          url,
          env,
          secret,
          origin,
          email: session.user.email,
          activeOrganizationId,
          errorMessage: "Invalid or expired form session. Please try again.",
          status: 403,
        });
      }

      const accept = String(form.get("accept") ?? "false") === "true";
      const oauthQuery = String(form.get("oauth_query") ?? "");

      const consent = await callAuthJson(
        auth,
        origin,
        "/api/auth/oauth2/consent",
        request.headers,
        { accept, ...(oauthQuery ? { oauth_query: oauthQuery } : {}) },
      );

      if (consent.response.ok && consent.data && typeof consent.data.url === "string") {
        return redirectWithCookies(consent.data.url, consent.response.headers);
      }

      const detail =
        (consent.data &&
          (typeof consent.data.error_description === "string"
            ? consent.data.error_description
            : typeof consent.data.message === "string"
              ? consent.data.message
              : typeof consent.data.error === "string"
                ? consent.data.error
                : undefined)) ||
        `HTTP ${consent.response.status}`;

      return renderPage(
        "Authorization Error",
        `<div class="error">Unable to complete consent (${escapeHtml(detail)}). Please restart the connection from Claude or ChatGPT.</div>`,
        400,
      );
    }
    return new Response("Method Not Allowed", { status: 405 });
  }

  return null;
}
