import type { IsolationTier } from "./helpers.js";
import { redactSecrets } from "../security/secrets.js";

export interface TenantLogFields {
  requestId: string;
  orgId?: string;
  userId?: string;
  tier?: IsolationTier;
  [key: string]: unknown;
}

/**
 * Emits a structured JSON log line carrying tenant context (`requestId`, `orgId`, `userId`, `tier`).
 * Callers must pass only non-sensitive metadata—never row payloads, secrets, or Postgres DETAIL strings.
 */
export function logTenantEvent(
  level: "info" | "warn" | "error",
  event: string,
  fields: TenantLogFields,
): void {
  const { requestId, orgId, userId, tier, ...rest } = fields;
  const payload = redactSecrets(
    JSON.stringify({
      ts: new Date().toISOString(),
      level,
      event,
      requestId,
      orgId: orgId ?? null,
      userId: userId ?? null,
      tier: tier ?? null,
      ...rest,
    }),
  );

  if (level === "error") {
    console.error(payload);
  } else if (level === "warn") {
    console.warn(payload);
  } else {
    console.log(payload);
  }
}
