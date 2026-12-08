import { DurableObject } from "cloudflare:workers";

export const MAX_DRAFT_ITEMS = 25;
export const MAX_DRAFT_LINE_QUANTITY = 10_000;
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
export const WRITE_RATE_LIMIT = 20;
export const READ_RATE_LIMIT = 60;
const RATE_LIMIT_WINDOW_MS = 60_000;

export function isDraftExpired(updatedAtMs: number, nowMs: number): boolean {
  return nowMs - updatedAtMs >= DRAFT_TTL_MS;
}

export interface PoDraftItem {
  sku: string;
  quantity: number;
}

export interface PoDraft {
  supplierId: number | null;
  notes: string | null;
  items: PoDraftItem[];
  updatedAt: string;
  expiresAt: string;
}

export interface AddToPoDraftInput {
  supplierId?: number;
  notes?: string;
  items: PoDraftItem[];
}

export type AddToPoDraftResult =
  | { ok: true; draft: PoDraft }
  | { ok: false; error: string };

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
  resetAt: string;
}

export interface MonthlyUsageResult {
  allowed: boolean;
  month: string;
  used: number;
  limit: number;
  remaining: number;
  requestedUnits: number;
}

interface PoDraftRow {
  [column: string]: string | number | null;
  supplier_id: number | null;
  notes: string | null;
  items_json: string;
  updated_at: number;
}

interface RateLimitRow {
  [column: string]: string | number | null;
  window_start: number;
  count: number;
}

interface MonthlyUsageRow {
  [column: string]: string | number | null;
  month: string;
  used_units: number;
  updated_at: string;
}

function mergeItems(existing: PoDraftItem[], incoming: PoDraftItem[]): PoDraftItem[] {
  const map = new Map<string, number>();
  for (const item of existing) {
    const sku = item.sku.trim();
    if (sku && item.quantity > 0) {
      map.set(sku, (map.get(sku) ?? 0) + item.quantity);
    }
  }
  for (const item of incoming) {
    const sku = item.sku.trim();
    if (sku && item.quantity > 0) {
      map.set(sku, (map.get(sku) ?? 0) + item.quantity);
    }
  }
  return Array.from(map.entries()).map(([sku, quantity]) => ({ sku, quantity }));
}

function rowToDraft(row: PoDraftRow): PoDraft {
  let items: PoDraftItem[] = [];
  try {
    const parsed = JSON.parse(row.items_json);
    if (Array.isArray(parsed)) {
      items = parsed.filter(
        (i): i is PoDraftItem =>
          typeof i === "object" &&
          i !== null &&
          typeof i.sku === "string" &&
          typeof i.quantity === "number",
      );
    }
  } catch {
    items = [];
  }

  return {
    supplierId: row.supplier_id !== null ? Number(row.supplier_id) : null,
    notes: row.notes,
    items,
    updatedAt: new Date(row.updated_at).toISOString(),
    expiresAt: new Date(row.updated_at + DRAFT_TTL_MS).toISOString(),
  };
}

/**
 * Per-user (and per-company usage) Durable Object backed by SQLite storage.
 * Holds:
 * - A multi-turn purchase-order draft (`po_draft`) with 24h expiry alarm.
 * - Per-user write/read fixed-window rate limits.
 * - Company-level monthly usage counters (`monthly_usage`).
 */
export class UserState extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS po_draft (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          supplier_id INTEGER,
          notes TEXT,
          items_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS write_rate_limit (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          window_start INTEGER NOT NULL,
          count INTEGER NOT NULL
        );
      `);
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS read_rate_limit (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          window_start INTEGER NOT NULL,
          count INTEGER NOT NULL
        );
      `);
    });
  }

  async addToDraft(input: AddToPoDraftInput, now: number = Date.now()): Promise<AddToPoDraftResult> {
    const existing = this.readDraft(now);
    const items = mergeItems(existing?.items ?? [], input.items);

    if (items.length === 0) {
      return { ok: false, error: "Add at least one SKU line item to the purchase-order draft." };
    }
    if (items.length > MAX_DRAFT_ITEMS) {
      return {
        ok: false,
        error: `A PO draft may hold at most ${MAX_DRAFT_ITEMS} distinct SKUs. Clear or submit the draft first.`,
      };
    }
    const oversized = items.find((item) => item.quantity > MAX_DRAFT_LINE_QUANTITY);
    if (oversized) {
      return {
        ok: false,
        error: `The merged quantity for SKU "${oversized.sku}" would be ${oversized.quantity}; the maximum is ${MAX_DRAFT_LINE_QUANTITY}.`,
      };
    }

    const supplierId = input.supplierId ?? existing?.supplierId ?? null;
    const notes = input.notes ?? existing?.notes ?? null;

    this.ctx.storage.sql.exec(
      `INSERT INTO po_draft (id, supplier_id, notes, items_json, updated_at)
       VALUES (1, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         supplier_id = excluded.supplier_id,
         notes = excluded.notes,
         items_json = excluded.items_json,
         updated_at = excluded.updated_at`,
      supplierId,
      notes,
      JSON.stringify(items),
      now,
    );

    await this.ctx.storage.setAlarm(now + DRAFT_TTL_MS);

    return {
      ok: true,
      draft: {
        supplierId,
        notes,
        items,
        updatedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + DRAFT_TTL_MS).toISOString(),
      },
    };
  }

  async getDraft(now: number = Date.now()): Promise<PoDraft | null> {
    return this.readDraft(now);
  }

  async clearDraft(): Promise<boolean> {
    const existing = this.ctx.storage.sql
      .exec<PoDraftRow>("SELECT supplier_id, notes, items_json, updated_at FROM po_draft WHERE id = 1")
      .toArray()[0];
    this.ctx.storage.sql.exec("DELETE FROM po_draft WHERE id = 1");
    await this.ctx.storage.deleteAlarm();
    return Boolean(existing);
  }

  async alarm(): Promise<void> {
    const row = this.ctx.storage.sql
      .exec<PoDraftRow>("SELECT supplier_id, notes, items_json, updated_at FROM po_draft WHERE id = 1")
      .toArray()[0];
    if (row && isDraftExpired(Number(row.updated_at), Date.now())) {
      this.ctx.storage.sql.exec("DELETE FROM po_draft WHERE id = 1");
    }
  }

  private readDraft(now: number): PoDraft | null {
    const row = this.ctx.storage.sql
      .exec<PoDraftRow>("SELECT supplier_id, notes, items_json, updated_at FROM po_draft WHERE id = 1")
      .toArray()[0];
    if (!row) return null;
    if (isDraftExpired(Number(row.updated_at), now)) {
      this.ctx.storage.sql.exec("DELETE FROM po_draft WHERE id = 1");
      return null;
    }
    return rowToDraft(row);
  }

  async consumeWriteToken(now: number = Date.now()): Promise<RateLimitResult> {
    return this.consumeToken("write_rate_limit", WRITE_RATE_LIMIT, now);
  }

  async consumeReadToken(now: number = Date.now()): Promise<RateLimitResult> {
    return this.consumeToken("read_rate_limit", READ_RATE_LIMIT, now);
  }

  private consumeToken(
    table: "write_rate_limit" | "read_rate_limit",
    limit: number,
    now: number,
  ): RateLimitResult {
    const windowStart = Math.floor(now / RATE_LIMIT_WINDOW_MS) * RATE_LIMIT_WINDOW_MS;
    const resetAtMs = windowStart + RATE_LIMIT_WINDOW_MS;
    const retryAfterSeconds = Math.max(1, Math.ceil((resetAtMs - now) / 1000));

    const existing = this.ctx.storage.sql
      .exec<RateLimitRow>(`SELECT window_start, count FROM ${table} WHERE id = 1`)
      .toArray()[0];

    const currentCount =
      existing && Number(existing.window_start) === windowStart ? Number(existing.count) : 0;

    if (currentCount >= limit) {
      return {
        allowed: false,
        limit,
        remaining: 0,
        retryAfterSeconds,
        resetAt: new Date(resetAtMs).toISOString(),
      };
    }

    const nextCount = currentCount + 1;
    this.ctx.storage.sql.exec(
      `INSERT INTO ${table} (id, window_start, count)
       VALUES (1, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         window_start = excluded.window_start,
         count = excluded.count`,
      windowStart,
      nextCount,
    );

    return {
      allowed: true,
      limit,
      remaining: Math.max(0, limit - nextCount),
      retryAfterSeconds,
      resetAt: new Date(resetAtMs).toISOString(),
    };
  }

  async consumeMonthlyUnits(
    limit: number,
    units: number = 1,
    monthKey: string = new Date().toISOString().slice(0, 7),
  ): Promise<MonthlyUsageResult> {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS monthly_usage (
        month TEXT PRIMARY KEY,
        used_units INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);

    const requestedUnits = Math.max(0, Math.trunc(units));
    const effectiveLimit = Math.max(0, Math.trunc(limit));
    const existing = this.ctx.storage.sql
      .exec<MonthlyUsageRow>(
        "SELECT month, used_units, updated_at FROM monthly_usage WHERE month = ? LIMIT 1",
        monthKey,
      )
      .toArray()[0];

    const currentUsed = existing ? Number(existing.used_units) : 0;
    if (requestedUnits === 0) {
      return {
        allowed: true,
        month: monthKey,
        used: currentUsed,
        limit: effectiveLimit,
        remaining: Math.max(0, effectiveLimit - currentUsed),
        requestedUnits: 0,
      };
    }

    if (currentUsed + requestedUnits > effectiveLimit) {
      return {
        allowed: false,
        month: monthKey,
        used: currentUsed,
        limit: effectiveLimit,
        remaining: Math.max(0, effectiveLimit - currentUsed),
        requestedUnits,
      };
    }

    const nextUsed = currentUsed + requestedUnits;
    const nowIso = new Date().toISOString();
    this.ctx.storage.sql.exec(
      `INSERT INTO monthly_usage (month, used_units, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT (month) DO UPDATE SET
         used_units = excluded.used_units,
         updated_at = excluded.updated_at`,
      monthKey,
      nextUsed,
      nowIso,
    );

    return {
      allowed: true,
      month: monthKey,
      used: nextUsed,
      limit: effectiveLimit,
      remaining: Math.max(0, effectiveLimit - nextUsed),
      requestedUnits,
    };
  }

  async getMonthlyUsage(
    limit: number,
    monthKey: string = new Date().toISOString().slice(0, 7),
  ): Promise<MonthlyUsageResult> {
    return this.consumeMonthlyUnits(limit, 0, monthKey);
  }
}
