import type { TenantEnvelope } from "../tenant/helpers.js";

/**
 * MCP Events extension identifier (`io.modelcontextprotocol/events`, Beta).
 * @see https://modelcontextprotocol.io/extensions/events/overview
 */
export const EVENTS_EXTENSION_ID = "io.modelcontextprotocol/events";

export const EVENTS_QUEUE_NAME = "events-step-18";
export const EVENTS_DLQ_NAME = "events-step-18-dlq";

export type EventName = "order.created" | "sales.threshold_reached";
export type EventDeliveryType = "poll" | "push" | "webhook";

/**
 * Event 1: `order.created`
 *
 * Emitted asynchronously via Cloudflare Queues whenever `create_order` (or
 * `submit_draft`) commits a new sales order in Neon.
 *
 * Security & privacy (lesson 17.7):
 * - Carries only the order ID, reference, date, status, total, item count, and
 *   customer display name — never customer email, phone, address, or raw
 *   free-text notes that could smuggle prompt injections.
 */
export interface OrderCreatedPayload {
  orderId: string;
  orderRef: string;
  orderDate: string;
  status: "pending" | "confirmed";
  orderTotalPkr: string;
  customerName: string;
  itemCount: number;
}

/**
 * Event 2: `sales.threshold_reached`
 *
 * Emitted asynchronously when cumulative monthly sales for the company cross
 * the configurable `salesThreshold` in `company_settings`.
 *
 * Deduplication & spam prevention:
 * - Each user's `UserState` Durable Object (and the company event DO) tracks
 *   the last notified threshold per `YYYY-MM` month so subsequent orders in
 *   the same month do not re-fire the event unless an admin raises the
 *   threshold and sales cross the new target.
 */
export interface SalesThresholdReachedPayload {
  month: string;
  monthlyTotalPkr: string;
  thresholdPkr: string;
  currency: string;
  triggeringOrderId: string;
  triggeringOrderRef: string;
}

export type DomainEventPayload =
  | OrderCreatedPayload
  | SalesThresholdReachedPayload;

/** Canonical event occurrence delivered to subscribers and stored for polling. */
export interface DomainEventOccurrence<
  TName extends EventName = EventName,
  TPayload extends DomainEventPayload = DomainEventPayload,
> {
  /** Globally unique ID (`evt_...`) used by clients and DOs to ignore duplicate deliveries. */
  eventId: string;
  name: TName;
  timestamp: string;
  orgId: string;
  data: TPayload;
}

export interface EventSubscriptionDelivery {
  type: EventDeliveryType;
  url?: string;
  secret?: string;
}

export interface EventSubscriptionFilters {
  status?: "pending" | "confirmed";
  month?: string;
}

export interface EventSubscriptionRecord {
  subscriptionId: string;
  eventName: EventName;
  deliveryType: EventDeliveryType;
  webhookUrl: string | null;
  webhookSecret: string | null;
  filters: EventSubscriptionFilters | null;
  createdAt: string;
  updatedAt: string;
}

/** Public view of a subscription (never exposes `webhookSecret`). */
export interface EventSubscriptionView {
  subscriptionId: string;
  eventName: EventName;
  delivery: {
    type: EventDeliveryType;
    url?: string;
  };
  filters: EventSubscriptionFilters | null;
  createdAt: string;
  updatedAt: string;
}

export interface DeliveredEventView {
  seq: number;
  eventId: string;
  name: EventName;
  timestamp: string;
  orgId: string;
  data: DomainEventPayload;
  deliveredAt: string;
  subscriptionId: string | null;
}

/** Queue message published to `EVENTS_QUEUE` (`events-step-15`). */
export interface DomainEventQueueMessage {
  kind: "domain_event";
  envelope: TenantEnvelope;
  event: DomainEventOccurrence;
}

export interface EventDefinition {
  name: EventName;
  title: string;
  description: string;
  delivery: EventDeliveryType[];
  inputSchema: Record<string, unknown>;
  payloadSchema: Record<string, unknown>;
}

/**
 * Metadata advertised by `events/list` for the `io.modelcontextprotocol/events`
 * extension.
 */
export const EVENT_DEFINITIONS: readonly EventDefinition[] = [
  {
    name: "order.created",
    title: "Order Created",
    description:
      "Emitted when a new sales order is created for your company. Carries order ID, reference, total, item count, and customer name (never email or personal contact details).",
    delivery: ["poll", "push", "webhook"],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        status: {
          type: "string",
          enum: ["pending", "confirmed"],
          description: "Optional filter to receive only pending or confirmed orders.",
        },
      },
    },
    payloadSchema: {
      type: "object",
      required: [
        "orderId",
        "orderRef",
        "orderDate",
        "status",
        "orderTotalPkr",
        "customerName",
        "itemCount",
      ],
      additionalProperties: false,
      properties: {
        orderId: { type: "string" },
        orderRef: { type: "string" },
        orderDate: { type: "string", format: "date" },
        status: { type: "string", enum: ["pending", "confirmed"] },
        orderTotalPkr: { type: "string" },
        customerName: { type: "string" },
        itemCount: { type: "integer", minimum: 1 },
      },
    },
  },
  {
    name: "sales.threshold_reached",
    title: "Monthly Sales Threshold Reached",
    description:
      "Emitted once per month when cumulative company sales cross the configured salesThreshold in company_settings.",
    delivery: ["poll", "push", "webhook"],
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        month: {
          type: "string",
          pattern: "^\\d{4}-\\d{2}$",
          description: "Optional YYYY-MM month filter.",
        },
      },
    },
    payloadSchema: {
      type: "object",
      required: [
        "month",
        "monthlyTotalPkr",
        "thresholdPkr",
        "currency",
        "triggeringOrderId",
        "triggeringOrderRef",
      ],
      additionalProperties: false,
      properties: {
        month: { type: "string", pattern: "^\\d{4}-\\d{2}$" },
        monthlyTotalPkr: { type: "string" },
        thresholdPkr: { type: "string" },
        currency: { type: "string" },
        triggeringOrderId: { type: "string" },
        triggeringOrderRef: { type: "string" },
      },
    },
  },
] as const;

export function matchesEventFilters(
  event: DomainEventOccurrence,
  filters: EventSubscriptionFilters | null,
): boolean {
  if (!filters) {
    return true;
  }
  if (event.name === "order.created" && filters.status) {
    const payload = event.data as OrderCreatedPayload;
    return payload.status === filters.status;
  }
  if (event.name === "sales.threshold_reached" && filters.month) {
    const payload = event.data as SalesThresholdReachedPayload;
    return payload.month === filters.month;
  }
  return true;
}
