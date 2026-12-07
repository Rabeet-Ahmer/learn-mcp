import type { JWTPayload } from "jose";

export type TokenValidationResult =
  | { ok: true }
  | { ok: false; status: 401; error: string };

/**
 * Defense-in-depth verification of JWT claims for `/mcp` and `/mcp/events/stream`.
 *
 * Better Auth's `requireMcpAuth` validates signature and resource metadata, and
 * this check explicitly enforces:
 * - `iss`: matches the canonical server origin (e.g. `<origin>/api/auth` or `<origin>`).
 * - `aud`: contains the exact `/mcp` resource URI for this server (rejects tokens
 *   minted for any other MCP server).
 * - `exp`: present and strictly in the future.
 */
export function verifyTokenClaims(
  claims: JWTPayload,
  expectedOrigin: string,
  expectedResourceUrl: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): TokenValidationResult {
  // 1. Issuer check
  const rawIss = typeof claims.iss === "string" ? claims.iss.trim() : "";
  if (!rawIss) {
    return {
      ok: false,
      status: 401,
      error: "Access token is missing an issuer (iss) claim.",
    };
  }
  let issOrigin: string;
  try {
    issOrigin = new URL(rawIss).origin;
  } catch {
    return {
      ok: false,
      status: 401,
      error: "Access token issuer (iss) is not a valid URL.",
    };
  }
  if (issOrigin !== new URL(expectedOrigin).origin) {
    return {
      ok: false,
      status: 401,
      error: "Access token issuer is not trusted by this server.",
    };
  }

  // 2. Audience check (must be issued for THIS server's /mcp resource)
  const audList = Array.isArray(claims.aud)
    ? claims.aud.filter((v): v is string => typeof v === "string").map((v) => v.trim())
    : typeof claims.aud === "string"
      ? [claims.aud.trim()]
      : [];

  if (audList.length === 0 || !audList.includes(expectedResourceUrl)) {
    return {
      ok: false,
      status: 401,
      error: `Access token audience is invalid for this server (expected ${expectedResourceUrl}).`,
    };
  }

  // 3. Expiry check
  if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp)) {
    return {
      ok: false,
      status: 401,
      error: "Access token is missing a valid expiration (exp) claim.",
    };
  }
  if (claims.exp <= nowSeconds) {
    return {
      ok: false,
      status: 401,
      error: "Access token has expired. Re-authenticate to obtain a fresh token.",
    };
  }

  return { ok: true };
}

/**
 * Ensures outbound server-to-server requests (e.g., webhook deliveries) never
 * forward a user's OAuth Bearer token or Authorization header (no token passthrough).
 */
export function assertNoTokenPassthrough(headers: Record<string, string>): void {
  for (const key of Object.keys(headers)) {
    const lower = key.toLowerCase();
    if (lower === "authorization" || lower === "proxy-authorization") {
      throw new Error(
        "Token passthrough is forbidden: user Authorization headers must never be forwarded to downstream services.",
      );
    }
  }
}
