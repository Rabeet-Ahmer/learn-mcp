export type IsolationTier = "shared" | "enterprise";
export type CompanyRole = "admin" | "member";

export interface TenantScope {
  orgId: string;
}

export interface TenantUserScope extends TenantScope {
  userId: string;
}

/**
 * Standard envelope carried by every background queue message, Workflow run,
 * MCP task, and event from step 11 onward so handlers re-verify authority
 * against D1 before touching tenant data.
 */
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

export class TenantScopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TenantScopeError";
  }
}

const VALID_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

function assertValidSegment(value: string, label: string): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed) {
    throw new TenantScopeError(`${label} must be a non-empty string.`);
  }
  if (trimmed.includes(":") || trimmed.includes("..") || !VALID_SEGMENT_RE.test(trimmed)) {
    throw new TenantScopeError(
      `${label} contains invalid characters; only letters, digits, '.', '_', and '-' are allowed.`,
    );
  }
  return trimmed;
}

/**
 * Builds a tenant-scoped Workers KV key starting with `org:<orgId>:...`.
 * Rejects empty segments, colons, and path-traversal patterns so one company
 * can never construct or collide with another company's KV entries.
 */
export function tenantKey(ctx: TenantScope, ...parts: string[]): string {
  const orgId = assertValidSegment(ctx.orgId, "orgId");
  if (parts.length === 0) {
    throw new TenantScopeError("tenantKey requires at least one key part after orgId.");
  }
  const cleanParts = parts.map((part, idx) => assertValidSegment(part, `parts[${idx}]`));
  return `org:${orgId}:${cleanParts.join(":")}`;
}

/**
 * Builds a tenant-scoped Durable Object name from verified context:
 * - `"user"` scope (default): `org:<orgId>:user:<userId>` (optionally `:name`)
 * - `"company"` scope: `org:<orgId>` (optionally `:name`)
 */
export function tenantObjectName(
  ctx: TenantUserScope,
  scope: "user" | "company" = "user",
  suffix?: string,
): string {
  const orgId = assertValidSegment(ctx.orgId, "orgId");
  const base =
    scope === "company"
      ? `org:${orgId}`
      : `org:${orgId}:user:${assertValidSegment(ctx.userId, "userId")}`;

  if (suffix === undefined) {
    return base;
  }
  return `${base}:${assertValidSegment(suffix, "suffix")}`;
}

/** Creates a `TenantEnvelope` from verified request context for async work. */
export function createTenantEnvelope(
  ctx: TenantUserScope & { requestId: string },
): TenantEnvelope {
  return {
    orgId: assertValidSegment(ctx.orgId, "orgId"),
    userId: assertValidSegment(ctx.userId, "userId"),
    requestId: assertValidSegment(ctx.requestId, "requestId"),
  };
}

/**
 * Re-validates an envelope that arrived from durable storage (a Queue message,
 * Workflow params, Task or event). Background work runs after the original
 * request is gone, so the handler never trusts stored identity without checking
 * it again.
 */
export function validateTenantEnvelope(envelope: TenantEnvelope): TenantEnvelope {
  return createTenantEnvelope(envelope);
}

export interface ServiceIdentity {
  kind: "service";
  serviceName: string;
  orgId: string;
  scope: "mcp:read" | "mcp:write";
  requestId: string;
}

/**
 * Creates a least-privilege service identity for scheduled/system jobs that run
 * with no human user behind them. Never grants `mcp:admin`.
 */
export function createServiceIdentity(params: {
  serviceName: string;
  orgId: string;
  scope: "mcp:read" | "mcp:write";
  requestId?: string;
}): ServiceIdentity {
  return {
    kind: "service",
    serviceName: assertValidSegment(params.serviceName, "serviceName"),
    orgId: assertValidSegment(params.orgId, "orgId"),
    scope: params.scope,
    requestId: assertValidSegment(params.requestId ?? crypto.randomUUID(), "requestId"),
  };
}

