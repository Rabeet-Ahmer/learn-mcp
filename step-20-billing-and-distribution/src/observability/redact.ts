import { redactSecrets } from "../security/secrets.js";

const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

/**
 * Scrubs both secrets (connection strings, Bearer tokens, JWTs, secret keys)
 * and email addresses from text before it is written to structured logs or spans.
 */
export function redactObservabilityText(input: string): string {
  return redactSecrets(input).replace(EMAIL_PATTERN, "[REDACTED_EMAIL]");
}
