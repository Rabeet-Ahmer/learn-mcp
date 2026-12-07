import { env } from "cloudflare:workers";
import { tenantObjectName, type TenantScope, type TenantUserScope } from "../tenant/helpers.js";
import type { UserState } from "./user-state.js";

/**
 * Returns the signed-in user's Durable Object.
 *
 * The name comes only from verified tenant context, never from tool input:
 * `org:<orgId>:user:<userId>`. The org segment is what keeps the same user ID
 * in two companies on two separate objects.
 */
export function getUserState(ctx: TenantUserScope): DurableObjectStub<UserState> {
  const namespace = env.USER_STATE;
  if (!namespace) {
    throw new Error(
      "The USER_STATE Durable Object binding is not configured. Run `wrangler types` and deploy the UserState migration.",
    );
  }
  return namespace.getByName(tenantObjectName(ctx));
}

/**
 * Returns the company-wide event Durable Object (`org:<orgId>:company:events`),
 * used for company-scoped recent events (`list_recent_events`) and the
 * company subscriber index.
 */
export function getCompanyEventState(ctx: TenantScope): DurableObjectStub<UserState> {
  const namespace = env.USER_STATE;
  if (!namespace) {
    throw new Error(
      "The USER_STATE Durable Object binding is not configured. Run `wrangler types` and deploy the UserState migration.",
    );
  }
  return namespace.getByName(
    tenantObjectName({ orgId: ctx.orgId, userId: "company" }, "company", "events"),
  );
}

/**
 * Returns the company-wide billing & usage Durable Object (`org:<orgId>`),
 * used to count monthly tool usage atomically per company.
 */
export function getCompanyUsageState(ctx: TenantScope): DurableObjectStub<UserState> {
  const namespace = env.USER_STATE;
  if (!namespace) {
    throw new Error(
      "The USER_STATE Durable Object binding is not configured. Run `wrangler types` and deploy the UserState migration.",
    );
  }
  const orgId = ctx.orgId.trim();
  if (!orgId) {
    throw new Error("orgId is required to resolve the company usage Durable Object.");
  }
  return namespace.getByName(`org:${orgId}`);
}

/**
 * Checks the caller's per-user write quota and returns a recoverable error
 * message when the limit is exhausted, or `null` when the call may proceed.
 *
 * Every write tool calls this before doing any work, so the counter includes
 * failed validation attempts too. Read-only tools never consume a token.
 */
export async function checkWriteRateLimit(ctx: TenantUserScope): Promise<string | null> {
  const quota = await getUserState(ctx).consumeWriteToken();
  if (quota.allowed) {
    return null;
  }

  return [
    `Rate limit exceeded: ${quota.limit} write-tool calls per user per minute.`,
    `Try again in ${quota.retryAfterSeconds} second(s), after ${quota.resetAt}.`,
    "Read-only tools such as view_draft, list_orders, and get_sales_summary still work.",
  ].join(" ");
}

/**
 * Checks the caller's per-user read/search quota (60 calls/min) and returns
 * a recoverable error message when exhausted, or `null` when allowed.
 */
export async function checkReadRateLimit(ctx: TenantUserScope): Promise<string | null> {
  const quota = await getUserState(ctx).consumeReadToken();
  if (quota.allowed) {
    return null;
  }

  return [
    `Rate limit exceeded: ${quota.limit} read/search-tool calls per user per minute.`,
    `Try again in ${quota.retryAfterSeconds} second(s), after ${quota.resetAt}.`,
  ].join(" ");
}
