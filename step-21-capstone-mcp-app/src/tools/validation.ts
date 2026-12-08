const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Validates a strict calendar `YYYY-MM-DD` date string (rejects e.g. `2026-02-31`). */
export function isValidIsoCalendarDate(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) {
    return false;
  }
  const [yearStr, monthStr, dayStr] = value.split("-");
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

/** Escapes SQL LIKE wildcards (`%`, `_`, `\`) before wrapping in `%...%`. */
export function toContainsLikePattern(term: string): string {
  const escaped = term.replace(/[\\%_]/g, "\\$&");
  return `%${escaped}%`;
}

const PRIVATE_IPV4_RE =
  /^(127\.|10\.|192\.168\.|169\.254\.|0\.|172\.(1[6-9]|2\d|3[01])\.)/;

/**
 * Validates that an external URL (e.g., webhook or OIDC endpoint) is safe against
 * SSRF: requires https/http and blocks loopback, private IPv4/IPv6, link-local
 * cloud metadata (`169.254.169.254`), and `.local`/`.internal` hostnames.
 */
export function isSafeExternalUrl(rawUrl: string): { ok: true } | { ok: false; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "URL is malformed." };
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, reason: "URL must use https:// or http://." };
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return { ok: false, reason: "Localhost and internal hostnames are not allowed." };
  }

  if (PRIVATE_IPV4_RE.test(host)) {
    return { ok: false, reason: "Private, loopback, or link-local IPv4 addresses are not allowed." };
  }

  if (
    host === "::1" ||
    host === "::" ||
    host.startsWith("fe80:") ||
    host.startsWith("fc") ||
    host.startsWith("fd")
  ) {
    return { ok: false, reason: "Loopback or private IPv6 addresses are not allowed." };
  }

  return { ok: true };
}
