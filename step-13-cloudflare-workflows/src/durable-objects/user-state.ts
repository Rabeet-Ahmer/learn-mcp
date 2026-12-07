import { DurableObject } from "cloudflare:workers";

/** Maximum number of distinct SKUs a draft may hold. Matches `create_order`. */
export const MAX_DRAFT_ITEMS = 25;
/** Maximum quantity for a single draft line. Matches `create_order`. */
export const MAX_DRAFT_LINE_QUANTITY = 10_000;
/** A draft left untouched for this long is removed by the object's alarm. */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
/** Write tools a user may call in one fixed one-minute window. */
export const WRITE_RATE_LIMIT = 20;
const RATE_LIMIT_WINDOW_MS = 60_000;

/** True when a draft last touched at `updatedAtMs` has reached its 24-hour lifetime. */
export function isDraftExpired(updatedAtMs: number, nowMs: number): boolean {
  return nowMs - updatedAtMs >= DRAFT_TTL_MS;
}

export type DraftStatus = "pending" | "confirmed";

export interface DraftItem {
  sku: string;
  quantity: number;
}

/** The complete draft order returned to tools. All dates are ISO strings. */
export interface DraftOrder {
  customerId: string | null;
  customerEmail: string | null;
  orderRef: string | null;
  orderDate: string | null;
  status: DraftStatus;
  items: DraftItem[];
  updatedAt: string;
  expiresAt: string;
}

export interface AddToDraftInput {
  customerId?: string;
  customerEmail?: string;
  orderRef?: string;
  orderDate?: string;
  status?: DraftStatus;
  items: DraftItem[];
}

export type AddToDraftResult =
  | { ok: true; draft: DraftOrder }
  | { ok: false; error: string };

/** Result of an atomic rate-limit check, safe to return to the model. */
export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
  resetAt: string;
}

// The Durable Object SQL API requires result rows to satisfy
// `Record<string, SqlStorageValue>`, so each row interface carries an index
// signature alongside its named columns.
interface DraftRow {
  [column: string]: string | number | null;
  customer_id: string | null;
  customer_email: string | null;
  order_ref: string | null;
  order_date: string | null;
  status: string;
  items_json: string;
  updated_at: number;
}

interface RateLimitRow {
  [column: string]: string | number | null;
  window_start: number;
  count: number;
}

function mergeItems(current: DraftItem[], incoming: DraftItem[]): DraftItem[] {
  const bySku = new Map<string, DraftItem>();
  for (const item of current) {
    bySku.set(item.sku.toUpperCase(), { ...item });
  }
  for (const item of incoming) {
    const key = item.sku.toUpperCase();
    const existing = bySku.get(key);
    bySku.set(key, {
      sku: existing?.sku ?? item.sku,
      quantity: (existing?.quantity ?? 0) + item.quantity,
    });
  }
  return [...bySku.values()];
}

function parseItems(raw: string): DraftItem[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter(
      (item): item is DraftItem =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as DraftItem).sku === "string" &&
        Number.isInteger((item as DraftItem).quantity) &&
        (item as DraftItem).quantity > 0,
    );
  } catch {
    // A corrupt draft must never break the user's other tools; treat it as empty.
    return [];
  }
}

/**
 * One Durable Object per signed-in user.
 *
 * The object is named `org:<orgId>:user:<userId>` by `getUserState()`, so the
 * same user ID in two companies reaches two different objects. It stores:
 * - the multi-message draft order, and
 * - an exact write-tool counter for the current one-minute window.
 *
 * The `/mcp` handler remains stateless (`createMcpHandler`); this object holds
 * application state behind the verified tenant context, not an MCP session.
 */
export class UserState extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);

    // `blockConcurrencyWhile` guarantees the schema exists before any handler
    // runs, even when several tool calls arrive at once on a cold object.
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS draft (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          customer_id TEXT,
          customer_email TEXT,
          order_ref TEXT,
          order_date TEXT,
          status TEXT NOT NULL DEFAULT 'pending',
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
    });
  }

  /**
   * Adds or merges line items, updates any supplied header fields, and arms the
   * expiry alarm. `now` is injectable so tests can exercise the 24-hour
   * lifetime without waiting; tool handlers never pass it.
   */
  async addToDraft(input: AddToDraftInput, now: number = Date.now()): Promise<AddToDraftResult> {
    const existing = this.readDraft(now);
    const items = mergeItems(existing?.items ?? [], input.items);

    if (items.length === 0) {
      return { ok: false, error: "Add at least one line item to the draft." };
    }
    if (items.length > MAX_DRAFT_ITEMS) {
      return {
        ok: false,
        error: `A draft may hold at most ${MAX_DRAFT_ITEMS} distinct SKUs. Remove a line or submit the draft first.`,
      };
    }
    const oversized = items.find((item) => item.quantity > MAX_DRAFT_LINE_QUANTITY);
    if (oversized) {
      return {
        ok: false,
        error: `The merged quantity for SKU "${oversized.sku}" would be ${oversized.quantity}; the maximum is ${MAX_DRAFT_LINE_QUANTITY} per line.`,
      };
    }

    const customerId = input.customerId ?? existing?.customerId ?? null;
    const customerEmail = input.customerEmail ?? existing?.customerEmail ?? null;
    const orderRef = input.orderRef ?? existing?.orderRef ?? null;
    const orderDate = input.orderDate ?? existing?.orderDate ?? null;
    const status = input.status ?? existing?.status ?? "pending";

    this.ctx.storage.sql.exec(
      `INSERT INTO draft (
         id, customer_id, customer_email, order_ref, order_date, status, items_json, updated_at
       )
       VALUES (1, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         customer_id = excluded.customer_id,
         customer_email = excluded.customer_email,
         order_ref = excluded.order_ref,
         order_date = excluded.order_date,
         status = excluded.status,
         items_json = excluded.items_json,
         updated_at = excluded.updated_at`,
      customerId,
      customerEmail,
      orderRef,
      orderDate,
      status,
      JSON.stringify(items),
      now,
    );

    // Every touch pushes the deadline out by another 24 hours. When no requests
    // arrive, the object can be evicted from memory, but the stored data and the
    // alarm survive, and Cloudflare wakes the object to run `alarm()`.
    await this.ctx.storage.setAlarm(now + DRAFT_TTL_MS);

    return {
      ok: true,
      draft: {
        customerId,
        customerEmail,
        orderRef,
        orderDate,
        status,
        items,
        updatedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + DRAFT_TTL_MS).toISOString(),
      },
    };
  }

  /** Returns the draft, or `null` when it is absent or has passed its 24-hour lifetime. */
  async getDraft(now: number = Date.now()): Promise<DraftOrder | null> {
    const draft = this.readDraft(now);
    if (!draft && this.hasDraftRow()) {
      // Defensive clean-up if the alarm was late: never return stale state.
      await this.clearDraft();
    }
    return draft;
  }

  /** Removes the draft and its alarm. The business order, once submitted, is untouched. */
  async clearDraft(): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM draft WHERE id = 1");
    await this.ctx.storage.deleteAlarm();
  }

  /**
   * Atomically consumes one write-tool token for the current one-minute window.
   *
   * SQLite executes these statements synchronously and the Durable Object runs
   * one request at a time, so two parallel tool calls cannot both read the same
   * count and slip past the limit.
   */
  async consumeWriteToken(now: number = Date.now()): Promise<RateLimitResult> {
    const windowStart = Math.floor(now / RATE_LIMIT_WINDOW_MS) * RATE_LIMIT_WINDOW_MS;
    const resetAtMs = windowStart + RATE_LIMIT_WINDOW_MS;
    const resetAt = new Date(resetAtMs).toISOString();

    const row = this.ctx.storage.sql
      .exec<RateLimitRow>("SELECT window_start, count FROM write_rate_limit WHERE id = 1")
      .toArray()[0];

    if (!row || row.window_start !== windowStart) {
      this.ctx.storage.sql.exec(
        `INSERT INTO write_rate_limit (id, window_start, count)
         VALUES (1, ?, 1)
         ON CONFLICT (id) DO UPDATE SET
           window_start = excluded.window_start,
           count = 1`,
        windowStart,
      );
      return {
        allowed: true,
        limit: WRITE_RATE_LIMIT,
        remaining: WRITE_RATE_LIMIT - 1,
        retryAfterSeconds: 0,
        resetAt,
      };
    }

    if (row.count >= WRITE_RATE_LIMIT) {
      return {
        allowed: false,
        limit: WRITE_RATE_LIMIT,
        remaining: 0,
        retryAfterSeconds: Math.max(1, Math.ceil((resetAtMs - now) / 1000)),
        resetAt,
      };
    }

    const nextCount = row.count + 1;
    this.ctx.storage.sql.exec(
      "UPDATE write_rate_limit SET count = ? WHERE id = 1",
      nextCount,
    );
    return {
      allowed: true,
      limit: WRITE_RATE_LIMIT,
      remaining: WRITE_RATE_LIMIT - nextCount,
      retryAfterSeconds: 0,
      resetAt,
    };
  }

  /** Clears a draft that has been untouched for 24 hours. */
  async alarm(): Promise<void> {
    const now = Date.now();
    const row = this.readDraftRow();
    if (!row) {
      await this.ctx.storage.deleteAlarm();
      return;
    }

    const expiresAt = Number(row.updated_at) + DRAFT_TTL_MS;
    if (isDraftExpired(Number(row.updated_at), now)) {
      await this.clearDraft();
      return;
    }

    // An alarm can fire early if it was stored by an older version of the code;
    // reschedule instead of deleting the user's still-fresh draft.
    await this.ctx.storage.setAlarm(expiresAt);
  }

  private readDraftRow(): DraftRow | null {
    return (
      this.ctx.storage.sql
        .exec<DraftRow>(
          `SELECT customer_id, customer_email, order_ref, order_date, status, items_json, updated_at
           FROM draft
           WHERE id = 1`,
        )
        .toArray()[0] ?? null
    );
  }

  private hasDraftRow(): boolean {
    return this.readDraftRow() !== null;
  }

  private readDraft(now: number): DraftOrder | null {
    const row = this.readDraftRow();
    if (!row) {
      return null;
    }

    const updatedAtMs = Number(row.updated_at);
    if (isDraftExpired(updatedAtMs, now)) {
      return null;
    }

    const status: DraftStatus = row.status === "confirmed" ? "confirmed" : "pending";
    return {
      customerId: row.customer_id,
      customerEmail: row.customer_email,
      orderRef: row.order_ref,
      orderDate: row.order_date,
      status,
      items: parseItems(row.items_json),
      updatedAt: new Date(updatedAtMs).toISOString(),
      expiresAt: new Date(updatedAtMs + DRAFT_TTL_MS).toISOString(),
    };
  }
}
