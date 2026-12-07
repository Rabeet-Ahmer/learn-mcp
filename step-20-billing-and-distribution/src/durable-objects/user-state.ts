import { DurableObject } from "cloudflare:workers";
import type {
  DeliveredEventView,
  DomainEventPayload,
  EventDeliveryType,
  EventName,
  EventSubscriptionFilters,
  EventSubscriptionRecord,
  EventSubscriptionView,
} from "../events/types.js";

/** Maximum number of distinct SKUs a draft may hold. Matches `create_order`. */
export const MAX_DRAFT_ITEMS = 25;
/** Maximum quantity for a single draft line. Matches `create_order`. */
export const MAX_DRAFT_LINE_QUANTITY = 10_000;
/** A draft left untouched for this long is removed by the object's alarm. */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
/** Write tools a user may call in one fixed one-minute window. */
export const WRITE_RATE_LIMIT = 20;
/** Read/search tools a user may call in one fixed one-minute window. */
export const READ_RATE_LIMIT = 60;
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

interface EventSubscriptionRow {
  [column: string]: string | number | null;
  subscription_id: string;
  event_name: string;
  delivery_type: string;
  webhook_url: string | null;
  webhook_secret: string | null;
  filters_json: string | null;
  created_at: string;
  updated_at: string;
}

interface ThresholdStateRow {
  [column: string]: string | number | null;
  month: string;
  last_threshold_pkr: string;
  last_total_pkr: string;
  notified_at: string;
}

interface DeliveredEventRow {
  [column: string]: string | number | null;
  seq: number;
  event_id: string;
  event_name: string;
  org_id: string;
  payload_json: string;
  occurred_at: string;
  delivered_at: string;
  subscription_id: string | null;
}

interface CompanySubscriberRow {
  [column: string]: string | number | null;
  user_id: string;
}

interface MonthlyUsageRow {
  [column: string]: string | number | null;
  month: string;
  used_units: number;
  updated_at: string;
}

export interface MonthlyUsageResult {
  allowed: boolean;
  month: string;
  used: number;
  limit: number;
  remaining: number;
  requestedUnits: number;
}

const MAX_DELIVERED_EVENTS = 200;

function parseFilters(raw: string | null): EventSubscriptionFilters | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const filters: EventSubscriptionFilters = {};
    if (parsed.status === "pending" || parsed.status === "confirmed") {
      filters.status = parsed.status;
    }
    if (typeof parsed.month === "string" && /^\d{4}-\d{2}$/.test(parsed.month)) {
      filters.month = parsed.month;
    }
    return Object.keys(filters).length > 0 ? filters : null;
  } catch {
    return null;
  }
}

function toSubscriptionRecord(row: EventSubscriptionRow): EventSubscriptionRecord {
  const eventName: EventName =
    row.event_name === "sales.threshold_reached" ? "sales.threshold_reached" : "order.created";
  const deliveryType: EventDeliveryType =
    row.delivery_type === "webhook" || row.delivery_type === "push" ? row.delivery_type : "poll";
  return {
    subscriptionId: row.subscription_id,
    eventName,
    deliveryType,
    webhookUrl: row.webhook_url,
    webhookSecret: row.webhook_secret,
    filters: parseFilters(row.filters_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toSubscriptionView(record: EventSubscriptionRecord): EventSubscriptionView {
  return {
    subscriptionId: record.subscriptionId,
    eventName: record.eventName,
    delivery: {
      type: record.deliveryType,
      ...(record.webhookUrl ? { url: record.webhookUrl } : {}),
    },
    filters: record.filters,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function toDeliveredEventView(row: DeliveredEventRow): DeliveredEventView {
  const name: EventName =
    row.event_name === "sales.threshold_reached" ? "sales.threshold_reached" : "order.created";
  return {
    seq: Number(row.seq),
    eventId: row.event_id,
    name,
    timestamp: row.occurred_at,
    orgId: row.org_id,
    data: JSON.parse(row.payload_json) as DomainEventPayload,
    deliveredAt: row.delivered_at,
    subscriptionId: row.subscription_id,
  };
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
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS read_rate_limit (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          window_start INTEGER NOT NULL,
          count INTEGER NOT NULL
        );
      `);
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS event_subscriptions (
          subscription_id TEXT PRIMARY KEY,
          event_name TEXT NOT NULL,
          delivery_type TEXT NOT NULL,
          webhook_url TEXT,
          webhook_secret TEXT,
          filters_json TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS threshold_state (
          month TEXT PRIMARY KEY,
          last_threshold_pkr TEXT NOT NULL,
          last_total_pkr TEXT NOT NULL,
          notified_at TEXT NOT NULL
        );
      `);
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS delivered_events (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          event_id TEXT NOT NULL UNIQUE,
          event_name TEXT NOT NULL,
          org_id TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          occurred_at TEXT NOT NULL,
          delivered_at TEXT NOT NULL,
          subscription_id TEXT
        );
      `);
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS company_subscribers (
          user_id TEXT PRIMARY KEY,
          updated_at TEXT NOT NULL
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
  private consumeQuotaToken(
    table: "write_rate_limit" | "read_rate_limit",
    limit: number,
    now: number,
  ): RateLimitResult {
    const windowStart = Math.floor(now / RATE_LIMIT_WINDOW_MS) * RATE_LIMIT_WINDOW_MS;
    const resetAtMs = windowStart + RATE_LIMIT_WINDOW_MS;
    const resetAt = new Date(resetAtMs).toISOString();

    const row = this.ctx.storage.sql
      .exec<RateLimitRow>(`SELECT window_start, count FROM ${table} WHERE id = 1`)
      .toArray()[0];

    if (!row || row.window_start !== windowStart) {
      this.ctx.storage.sql.exec(
        `INSERT INTO ${table} (id, window_start, count)
         VALUES (1, ?, 1)
         ON CONFLICT (id) DO UPDATE SET
           window_start = excluded.window_start,
           count = 1`,
        windowStart,
      );
      return {
        allowed: true,
        limit,
        remaining: limit - 1,
        retryAfterSeconds: 0,
        resetAt,
      };
    }

    if (row.count >= limit) {
      return {
        allowed: false,
        limit,
        remaining: 0,
        retryAfterSeconds: Math.max(1, Math.ceil((resetAtMs - now) / 1000)),
        resetAt,
      };
    }

    const nextCount = row.count + 1;
    this.ctx.storage.sql.exec(
      `UPDATE ${table} SET count = ? WHERE id = 1`,
      nextCount,
    );
    return {
      allowed: true,
      limit,
      remaining: limit - nextCount,
      retryAfterSeconds: 0,
      resetAt,
    };
  }

  /**
   * Consumes one token from the per-user write-tool rate limiter (20 calls/min).
   */
  async consumeWriteToken(now: number = Date.now()): Promise<RateLimitResult> {
    return this.consumeQuotaToken("write_rate_limit", WRITE_RATE_LIMIT, now);
  }

  /**
   * Consumes one token from the per-user read/search-tool rate limiter (60 calls/min).
   */
  async consumeReadToken(now: number = Date.now()): Promise<RateLimitResult> {
    return this.consumeQuotaToken("read_rate_limit", READ_RATE_LIMIT, now);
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

  /** Creates or updates an event subscription for this user in this company. */
  async subscribeEvent(input: {
    eventName: EventName;
    deliveryType: EventDeliveryType;
    webhookUrl?: string | null;
    webhookSecret?: string | null;
    filters?: EventSubscriptionFilters | null;
    nowIso?: string;
  }): Promise<EventSubscriptionView> {
    const nowIso = input.nowIso ?? new Date().toISOString();
    const subscriptionId = `sub_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const filtersJson = input.filters ? JSON.stringify(input.filters) : null;

    this.ctx.storage.sql.exec(
      `INSERT INTO event_subscriptions (
         subscription_id, event_name, delivery_type, webhook_url, webhook_secret,
         filters_json, created_at, updated_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      subscriptionId,
      input.eventName,
      input.deliveryType,
      input.webhookUrl ?? null,
      input.webhookSecret ?? null,
      filtersJson,
      nowIso,
      nowIso,
    );

    return toSubscriptionView({
      subscriptionId,
      eventName: input.eventName,
      deliveryType: input.deliveryType,
      webhookUrl: input.webhookUrl ?? null,
      webhookSecret: input.webhookSecret ?? null,
      filters: input.filters ?? null,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
  }

  /** Removes a subscription by ID; returns true if a row was deleted. */
  async unsubscribeEvent(subscriptionId: string): Promise<boolean> {
    const existing = this.ctx.storage.sql
      .exec<{ subscription_id: string }>(
        "SELECT subscription_id FROM event_subscriptions WHERE subscription_id = ?",
        subscriptionId,
      )
      .toArray();
    if (existing.length === 0) {
      return false;
    }
    this.ctx.storage.sql.exec(
      "DELETE FROM event_subscriptions WHERE subscription_id = ?",
      subscriptionId,
    );
    return true;
  }

  /** Returns full subscription records (including webhookSecret for Queue delivery). */
  async listEventSubscriptions(): Promise<EventSubscriptionRecord[]> {
    const rows = this.ctx.storage.sql
      .exec<EventSubscriptionRow>(
        `SELECT subscription_id, event_name, delivery_type, webhook_url, webhook_secret,
                filters_json, created_at, updated_at
         FROM event_subscriptions
         ORDER BY created_at ASC`,
      )
      .toArray();
    return rows.map(toSubscriptionRecord);
  }

  /** Returns public subscription views (without secrets). */
  async listPublicEventSubscriptions(): Promise<EventSubscriptionView[]> {
    return (await this.listEventSubscriptions()).map(toSubscriptionView);
  }

  /**
   * Atomically checks whether `monthlyTotalPkr >= thresholdPkr` has already been
   * notified for `month` (`YYYY-MM`). Records the new threshold state and returns
   * `true` only when crossing the threshold for the first time (or after an admin
   * raises the threshold).
   */
  async checkAndMarkThresholdNotified(
    month: string,
    monthlyTotalPkr: string,
    thresholdPkr: string,
    nowIso: string = new Date().toISOString(),
  ): Promise<boolean> {
    const totalNum = Number(monthlyTotalPkr);
    const thresholdNum = Number(thresholdPkr);
    if (!Number.isFinite(totalNum) || !Number.isFinite(thresholdNum) || thresholdNum <= 0) {
      return false;
    }
    if (totalNum < thresholdNum) {
      return false;
    }

    const existing = this.ctx.storage.sql
      .exec<ThresholdStateRow>(
        "SELECT month, last_threshold_pkr, last_total_pkr, notified_at FROM threshold_state WHERE month = ?",
        month,
      )
      .toArray()[0];

    if (existing && Number(existing.last_threshold_pkr) >= thresholdNum) {
      return false;
    }

    this.ctx.storage.sql.exec(
      `INSERT INTO threshold_state (month, last_threshold_pkr, last_total_pkr, notified_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (month) DO UPDATE SET
         last_threshold_pkr = excluded.last_threshold_pkr,
         last_total_pkr = excluded.last_total_pkr,
         notified_at = excluded.notified_at`,
      month,
      thresholdNum.toFixed(2),
      totalNum.toFixed(2),
      nowIso,
    );
    return true;
  }

  /** Reads the stored threshold notification state for a month, if any. */
  async getThresholdState(month: string): Promise<{
    month: string;
    lastThresholdPkr: string;
    lastTotalPkr: string;
    notifiedAt: string;
  } | null> {
    const row = this.ctx.storage.sql
      .exec<ThresholdStateRow>(
        "SELECT month, last_threshold_pkr, last_total_pkr, notified_at FROM threshold_state WHERE month = ?",
        month,
      )
      .toArray()[0];
    if (!row) return null;
    return {
      month: row.month,
      lastThresholdPkr: row.last_threshold_pkr,
      lastTotalPkr: row.last_total_pkr,
      notifiedAt: row.notified_at,
    };
  }

  /**
   * Idempotently records a delivered event keyed by `eventId`.
   *
   * Returns `{ inserted: false }` if the same `eventId` was already recorded,
   * ensuring at-least-once Queue retries never produce duplicate deliveries.
   */
  async recordDeliveredEvent(input: {
    eventId: string;
    name: EventName;
    orgId: string;
    timestamp: string;
    data: DomainEventPayload;
    subscriptionId?: string | null;
    deliveredAt?: string;
  }): Promise<{ inserted: boolean; seq: number }> {
    const existing = this.ctx.storage.sql
      .exec<{ seq: number }>(
        "SELECT seq FROM delivered_events WHERE event_id = ?",
        input.eventId,
      )
      .toArray()[0];
    if (existing) {
      return { inserted: false, seq: Number(existing.seq) };
    }

    const deliveredAt = input.deliveredAt ?? new Date().toISOString();
    this.ctx.storage.sql.exec(
      `INSERT INTO delivered_events (
         event_id, event_name, org_id, payload_json, occurred_at, delivered_at, subscription_id
       )
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (event_id) DO NOTHING`,
      input.eventId,
      input.name,
      input.orgId,
      JSON.stringify(input.data),
      input.timestamp,
      deliveredAt,
      input.subscriptionId ?? null,
    );

    const inserted = this.ctx.storage.sql
      .exec<{ seq: number }>(
        "SELECT seq FROM delivered_events WHERE event_id = ?",
        input.eventId,
      )
      .toArray()[0];

    // Keep storage bounded to the most recent MAX_DELIVERED_EVENTS entries.
    this.ctx.storage.sql.exec(
      `DELETE FROM delivered_events
       WHERE seq NOT IN (
         SELECT seq FROM delivered_events ORDER BY seq DESC LIMIT ?
       )`,
      MAX_DELIVERED_EVENTS,
    );

    return { inserted: true, seq: Number(inserted?.seq ?? 0) };
  }

  /** Cursor-based polling for `events/poll`. */
  async pollEvents(
    cursor?: string | null,
    limit: number = 25,
    eventNames?: EventName[],
  ): Promise<{ events: DeliveredEventView[]; nextCursor: string | null; hasMore: boolean }> {
    const clampedLimit = Math.min(Math.max(1, Math.trunc(limit)), 100);
    const afterSeq = cursor && /^\d+$/.test(cursor) ? Number(cursor) : 0;

    const rows = this.ctx.storage.sql
      .exec<DeliveredEventRow>(
        `SELECT seq, event_id, event_name, org_id, payload_json, occurred_at, delivered_at, subscription_id
         FROM delivered_events
         WHERE seq > ?
         ORDER BY seq ASC
         LIMIT ?`,
        afterSeq,
        clampedLimit + 1,
      )
      .toArray();

    const filtered = eventNames && eventNames.length > 0
      ? rows.filter((row) => eventNames.includes(row.event_name as EventName))
      : rows;

    const hasMore = filtered.length > clampedLimit;
    const page = hasMore ? filtered.slice(0, clampedLimit) : filtered;
    const events = page.map(toDeliveredEventView);
    const nextCursor =
      events.length > 0 ? String(events[events.length - 1]!.seq) : cursor ?? null;

    return { events, nextCursor, hasMore };
  }

  /** Returns the most recent events (newest first) for `list_recent_events`. */
  async listRecentEvents(limit: number = 10, eventName?: EventName): Promise<DeliveredEventView[]> {
    const clampedLimit = Math.min(Math.max(1, Math.trunc(limit)), 50);
    const rows = eventName
      ? this.ctx.storage.sql
          .exec<DeliveredEventRow>(
            `SELECT seq, event_id, event_name, org_id, payload_json, occurred_at, delivered_at, subscription_id
             FROM delivered_events
             WHERE event_name = ?
             ORDER BY seq DESC
             LIMIT ?`,
            eventName,
            clampedLimit,
          )
          .toArray()
      : this.ctx.storage.sql
          .exec<DeliveredEventRow>(
            `SELECT seq, event_id, event_name, org_id, payload_json, occurred_at, delivered_at, subscription_id
             FROM delivered_events
             ORDER BY seq DESC
             LIMIT ?`,
            clampedLimit,
          )
          .toArray();

    return rows.map(toDeliveredEventView);
  }

  /** Records a userId as having an active subscription in the company-scoped DO. */
  async registerCompanySubscriber(userId: string): Promise<void> {
    this.ctx.storage.sql.exec(
      `INSERT INTO company_subscribers (user_id, updated_at)
       VALUES (?, ?)
       ON CONFLICT (user_id) DO UPDATE SET updated_at = excluded.updated_at`,
      userId,
      new Date().toISOString(),
    );
  }

  /** Removes a userId from the company-scoped subscriber index. */
  async unregisterCompanySubscriber(userId: string): Promise<void> {
    this.ctx.storage.sql.exec(
      "DELETE FROM company_subscribers WHERE user_id = ?",
      userId,
    );
  }

  /** Lists subscribed userIds in the company-scoped DO. */
  async listCompanySubscribers(): Promise<string[]> {
    return this.ctx.storage.sql
      .exec<CompanySubscriberRow>("SELECT user_id FROM company_subscribers ORDER BY user_id ASC")
      .toArray()
      .map((r) => r.user_id);
  }

  /**
   * Atomically checks and increments the company's monthly usage counter.
   * Because a Durable Object processes requests one at a time, 20 concurrent
   * calls cannot race past `limit`.
   */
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

  /** Reads the company's current monthly usage without incrementing it. */
  async getMonthlyUsage(
    limit: number,
    monthKey: string = new Date().toISOString().slice(0, 7),
  ): Promise<MonthlyUsageResult> {
    return this.consumeMonthlyUnits(limit, 0, monthKey);
  }
}
