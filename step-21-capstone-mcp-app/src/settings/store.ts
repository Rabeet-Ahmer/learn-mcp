import { forTenant } from "../db/client.js";
import type { TenantContext } from "../tenant/context.js";

export const DEFAULT_COMPANY_SETTINGS = {
  currency: "USD",
  defaultLowStockThreshold: 10,
  requireManagerApprovalCents: 50000,
} as const;

export interface CompanySettings {
  orgId: string;
  currency: string;
  defaultLowStockThreshold: number;
  requireManagerApprovalCents: number;
  updatedAt: string | null;
  source: "neon" | "default";
}

export interface UpdateCompanySettingsInput {
  currency?: string;
  defaultLowStockThreshold?: number;
  requireManagerApprovalCents?: number;
}

interface CompanySettingsRow {
  org_id: string;
  currency: string;
  default_low_stock_threshold: number;
  require_manager_approval_cents: number;
  updated_at: string;
}

/** Reads per-company inventory settings from Neon via `forTenant`. */
export async function getCompanySettings(ctx: TenantContext): Promise<CompanySettings> {
  const rows = await forTenant(ctx, (tx) =>
    tx.query<CompanySettingsRow>(
      `SELECT
         org_id,
         currency,
         default_low_stock_threshold,
         require_manager_approval_cents,
         updated_at::text AS updated_at
       FROM public.company_settings
       WHERE org_id = $1
       LIMIT 1`,
      [ctx.orgId],
    ),
  );

  const row = rows[0];
  if (!row) {
    return {
      orgId: ctx.orgId,
      currency: DEFAULT_COMPANY_SETTINGS.currency,
      defaultLowStockThreshold: DEFAULT_COMPANY_SETTINGS.defaultLowStockThreshold,
      requireManagerApprovalCents: DEFAULT_COMPANY_SETTINGS.requireManagerApprovalCents,
      updatedAt: null,
      source: "default",
    };
  }

  return {
    orgId: row.org_id,
    currency: row.currency,
    defaultLowStockThreshold: row.default_low_stock_threshold,
    requireManagerApprovalCents: row.require_manager_approval_cents,
    updatedAt: row.updated_at,
    source: "neon",
  };
}

/** Upserts per-company inventory settings in Neon via `forTenant`. */
export async function updateCompanySettings(
  ctx: TenantContext,
  input: UpdateCompanySettingsInput,
): Promise<CompanySettings> {
  const current = await getCompanySettings(ctx);
  const currency = input.currency?.toUpperCase() ?? current.currency;
  const defaultLowStockThreshold =
    input.defaultLowStockThreshold ?? current.defaultLowStockThreshold;
  const requireManagerApprovalCents =
    input.requireManagerApprovalCents ?? current.requireManagerApprovalCents;

  const rows = await forTenant(ctx, (tx) =>
    tx.query<CompanySettingsRow>(
      `INSERT INTO public.company_settings (
         org_id,
         currency,
         default_low_stock_threshold,
         require_manager_approval_cents,
         updated_at
       )
       VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (org_id) DO UPDATE SET
         currency = EXCLUDED.currency,
         default_low_stock_threshold = EXCLUDED.default_low_stock_threshold,
         require_manager_approval_cents = EXCLUDED.require_manager_approval_cents,
         updated_at = now()
       RETURNING
         org_id,
         currency,
         default_low_stock_threshold,
         require_manager_approval_cents,
         updated_at::text AS updated_at`,
      [ctx.orgId, currency, defaultLowStockThreshold, requireManagerApprovalCents],
    ),
  );

  const row = rows[0];
  return {
    orgId: row.org_id,
    currency: row.currency,
    defaultLowStockThreshold: row.default_low_stock_threshold,
    requireManagerApprovalCents: row.require_manager_approval_cents,
    updatedAt: row.updated_at,
    source: "neon",
  };
}
