const SECRET_PATTERNS: Array<[RegExp, string]> = [
  // Postgres connection strings with credentials
  [/postgres(?:ql)?:\/\/[^\s"'`]+/gi, "postgresql://[REDACTED]"],
  // Bearer tokens
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]"],
  // JWTs (header.payload.signature)
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_JWT]"],
  // Key-value secret assignments
  [
    /\b(BETTER_AUTH_SECRET|CONFIRMATION_HMAC_SECRET|CLOUDFLARE_API_TOKEN|client_?secret|webhook_?secret|password)\s*([:=])\s*["']?[^\s"',;}{]+["']?/gi,
    "$1$2[REDACTED]",
  ],
];

/**
 * Scrubs connection strings, Bearer tokens, JWTs, and secret key-value pairs
 * from strings before they reach logs, error responses, or tool results.
 */
export function redactSecrets(input: string): string {
  let output = input;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    output = output.replace(pattern, replacement);
  }
  return output;
}
