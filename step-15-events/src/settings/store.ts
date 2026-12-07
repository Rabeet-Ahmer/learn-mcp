import { env } from "cloudflare:workers";
import { z } from "zod";
import { forTenant } from "../db/client.js";
import type { TenantContext } from "../tenant/context.js";
import { tenantKey } from "../tenant/helpers.js";
import { logTenantEvent } from "../tenant/logger.js";

export const DEFAULT_COMPANY_SETTINGS = {
  currency: "PKR",
  fiscalYearStart: 7,
  salesThreshold: "50000.00",
} as const;

export interface CompanySettings {
  orgId: string;
  currency: string;
  fiscalYearStart: number;
  salesThreshold: string;
  updatedAt: string | null;
  updatedBy: string | null;
  source: "kv_cache" | "neon" | "default";
  cacheScope: "private";
}

export interface UpdateCompanySettingsInput {
  currency?: string;
  fiscalYearStart?: number;
  salesThreshold?: number;
}

interface CompanySettingsRow {
  org_id: string;
  currency: string;
  fiscal_year_start: number;
  sales_threshold: string;
  updated_at: string;
  updated_by: string | null;
}

const cachedSettingsSchema = z.object({
  orgId: z.string().min(1),
  currency: z.string().regex(/^[A-Z]{3}$/),
  fiscalYearStart: z.number().int().min(1).max(12),
  salesThreshold: z.string().min(1),
  updatedAt: z.string().nullable(),
  updatedBy: z.string().nullable(),
});

const SETTINGS_KV_TTL_SECONDS = 300;

/**
 * Reads per-company settings (`currency`, `fiscalYearStart`, `salesThreshold`),
 * checking Workers KV under `tenantKey(ctx, "settings")` first and falling back
 * to `public.company_settings` in Neon via `forTenant(ctx, ...)`.
 */
export async function getCompanySettings(ctx: TenantContext): Promise<CompanySettings> {
  const kvKey = tenantKey(ctx, "settings");
  const kv = env.SETTINGS_KV;

  if (kv) {
    try {
      const cachedRaw = await kv.get(kvKey, "text");
      if (cachedRaw) {
        const parsed = cachedSettingsSchema.safeParse(JSON.parse(cachedRaw));
        // Defense in depth: ensure cached payload orgId matches the verified token orgId.
        if (parsed.success && parsed.data.orgId === ctx.orgId) {
          return {
            ...parsed.data,
            source: "kv_cache",
            cacheScope: "private",
          };
        }
      }
    } catch {
      logTenantEvent("warn", "settings_kv_read_failed", {
        requestId: ctx.requestId,
        orgId: ctx.orgId,
        userId: ctx.userId,
        tier: ctx.tier,
      });
    }
  }

  const rows = await forTenant(ctx, (tx) =>
    tx.query<CompanySettingsRow>(
      `SELECT
         org_id,
         currency,
         fiscal_year_start,
         sales_threshold::numeric(12, 2)::text AS sales_threshold,
         updated_at::text AS updated_at,
         updated_by
       FROM public.company_settings
       WHERE org_id = $1
       LIMIT 1`,
      [ctx.orgId],
    ),
  );

  const row = rows[0];
  const resolved: CompanySettings = row
    ? {
        orgId: row.org_id,
        currency: row.currency,
        fiscalYearStart: row.fiscal_year_start,
        salesThreshold: row.sales_threshold,
        updatedAt: row.updated_at,
        updatedBy: row.updated_by,
        source: "neon",
        cacheScope: "private",
      }
    : {
        orgId: ctx.orgId,
        currency: DEFAULT_COMPANY_SETTINGS.currency,
        fiscalYearStart: DEFAULT_COMPANY_SETTINGS.fiscalYearStart,
        salesThreshold: DEFAULT_COMPANY_SETTINGS.salesThreshold,
        updatedAt: null,
        updatedBy: null,
        source: "default",
        cacheScope: "private",
      };

  if (kv) {
    try {
      await kv.put(
        kvKey,
        JSON.stringify({
          orgId: resolved.orgId,
          currency: resolved.currency,
          fiscalYearStart: resolved.fiscalYearStart,
          salesThreshold: resolved.salesThreshold,
          updatedAt: resolved.updatedAt,
          updatedBy: resolved.updatedBy,
        }),
        { expirationTtl: SETTINGS_KV_TTL_SECONDS },
      );
    } catch {
      logTenantEvent("warn", "settings_kv_write_failed", {
        requestId: ctx.requestId,
        orgId: ctx.orgId,
        userId: ctx.userId,
        tier: ctx.tier,
      });
    }
  }

  return resolved;
}

/**
 * Updates per-company settings in `public.company_settings` inside `forTenant(ctx, ...)`
 * and invalidates the Workers KV cache entry at `tenantKey(ctx, "settings")`.
 */
export async function updateCompanySettings(
  ctx: TenantContext,
  patch: UpdateCompanySettingsInput,
): Promise<CompanySettings> {
  if (ctx.role !== "admin") {
    throw new Error("Forbidden (403): Only company admins may update company settings.");
  }

  const normalizedCurrency = patch.currency?.trim().toUpperCase();
  const formattedThreshold =
    patch.salesThreshold !== undefined ? patch.salesThreshold.toFixed(2) : undefined;

  const updatedRow = await forTenant(ctx, async (tx) => {
    const existingRows = await tx.query<CompanySettingsRow>(
      `SELECT
         org_id,
         currency,
         fiscal_year_start,
         sales_threshold::numeric(12, 2)::text AS sales_threshold,
         updated_at::text AS updated_at,
         updated_by
       FROM public.company_settings
       WHERE org_id = $1
       LIMIT 1`,
      [ctx.orgId],
    );
    const current = existingRows[0];

    const nextCurrency =
      normalizedCurrency ?? current?.currency ?? DEFAULT_COMPANY_SETTINGS.currency;
    const nextFiscalYearStart =
      patch.fiscalYearStart ??
      current?.fiscal_year_start ??
      DEFAULT_COMPANY_SETTINGS.fiscalYearStart;
    const nextSalesThreshold =
      formattedThreshold ??
      current?.sales_threshold ??
      DEFAULT_COMPANY_SETTINGS.salesThreshold;

    const rows = await tx.query<CompanySettingsRow>(
      `INSERT INTO public.company_settings (
         org_id, currency, fiscal_year_start, sales_threshold, updated_at, updated_by
       )
       VALUES ($1, $2, $3, $4::numeric, now(), $5)
       ON CONFLICT (org_id) DO UPDATE
       SET
         currency = EXCLUDED.currency,
         fiscal_year_start = EXCLUDED.fiscal_year_start,
         sales_threshold = EXCLUDED.sales_threshold,
         updated_at = now(),
         updated_by = EXCLUDED.updated_by
       RETURNING
         org_id,
         currency,
         fiscal_year_start,
         sales_threshold::numeric(12, 2)::text AS sales_threshold,
         updated_at::text AS updated_at,
         updated_by`,
      [ctx.orgId, nextCurrency, nextFiscalYearStart, nextSalesThreshold, ctx.userId],
    );

    const row = rows[0];
    if (!row) {
      throw new Error("Settings update returned no row.");
    }
    return row;
  });

  const kvKey = tenantKey(ctx, "settings");
  if (env.SETTINGS_KV) {
    await env.SETTINGS_KV.delete(kvKey);
  }

  return {
    orgId: updatedRow.org_id,
    currency: updatedRow.currency,
    fiscalYearStart: updatedRow.fiscal_year_start,
    salesThreshold: updatedRow.sales_threshold,
    updatedAt: updatedRow.updated_at,
    updatedBy: updatedRow.updated_by,
    source: "neon",
    cacheScope: "private",
  };
}
