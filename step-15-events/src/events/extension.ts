import {
  type McpServer,
  ProtocolError,
  ProtocolErrorCode,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { getCompanyEventState, getUserState } from "../durable-objects/client.js";
import { requireTenantContext, type TenantContext } from "../tenant/context.js";
import { logTenantEvent } from "../tenant/logger.js";
import {
  EVENT_DEFINITIONS,
  EVENTS_EXTENSION_ID,
  type EventName,
} from "./types.js";

const eventNameSchema = z.enum(["order.created", "sales.threshold_reached"]);

const deliverySchema = z
  .object({
    type: z.enum(["poll", "push", "webhook"]),
    url: z.string().url("delivery.url must be a valid URL.").max(500).optional(),
    secret: z.string().min(16, "delivery.secret must be at least 16 characters.").max(200).optional(),
  })
  .superRefine((val, ctx) => {
    if (val.type === "webhook" && !val.url) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "delivery.url is required when delivery.type is 'webhook'.",
        path: ["url"],
      });
    }
    if (val.url) {
      try {
        const parsed = new URL(val.url);
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "delivery.url must use https:// or http://.",
            path: ["url"],
          });
        }
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "delivery.url is not a valid URL.",
          path: ["url"],
        });
      }
    }
  });

const listEventsParamsSchema = z
  .object({
    cursor: z.string().optional(),
  })
  .optional();

const subscribeEventParamsSchema = z.object({
  name: eventNameSchema,
  delivery: deliverySchema.default({ type: "poll" }),
  arguments: z
    .object({
      status: z.enum(["pending", "confirmed"]).optional(),
      month: z.string().regex(/^\d{4}-\d{2}$/, "month must be YYYY-MM.").optional(),
    })
    .optional(),
});

const unsubscribeEventParamsSchema = z.object({
  subscriptionId: z.string().trim().min(1, "subscriptionId is required.").max(80),
});

const pollEventsParamsSchema = z
  .object({
    cursor: z.string().trim().max(40).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    eventNames: z.array(eventNameSchema).max(10).optional(),
  })
  .optional();

/**
 * Registers the MCP Events extension (`io.modelcontextprotocol/events`) on a
 * per-request `McpServer`:
 * - `events/list`
 * - `events/subscribe`
 * - `events/unsubscribe`
 * - `events/poll`
 *
 * Subscriptions and delivered events live in each user's `UserState` Durable
 * Object (`org:<orgId>:user:<userId>`), strictly scoped to the verified company.
 */
export function registerEventsExtension(mcp: McpServer): void {
  const lowLevel = mcp.server;

  lowLevel.registerCapabilities({
    extensions: {
      [EVENTS_EXTENSION_ID]: {
        list: {},
        subscribe: {},
        unsubscribe: {},
        poll: {},
        delivery: ["poll", "push", "webhook"],
      },
    },
  });

  lowLevel.setRequestHandler(
    "events/list",
    { params: listEventsParamsSchema },
    async () => {
      requireTenantContext();
      return {
        events: EVENT_DEFINITIONS,
      };
    },
  );

  lowLevel.setRequestHandler(
    "events/subscribe",
    { params: subscribeEventParamsSchema },
    async ({ name, delivery, arguments: filters }) => {
      const ctx = requireTenantContext();
      const userState = getUserState(ctx);
      const companyState = getCompanyEventState(ctx);

      const cleanFilters =
        filters && (filters.status || filters.month)
          ? {
              ...(filters.status ? { status: filters.status } : {}),
              ...(filters.month ? { month: filters.month } : {}),
            }
          : null;

      const subscription = await userState.subscribeEvent({
        eventName: name,
        deliveryType: delivery.type,
        webhookUrl: delivery.url ?? null,
        webhookSecret: delivery.secret ?? null,
        filters: cleanFilters,
      });

      await companyState.registerCompanySubscriber(ctx.userId);

      logTenantEvent("info", "mcp_event_subscribed", {
        requestId: ctx.requestId,
        orgId: ctx.orgId,
        userId: ctx.userId,
        eventName: name,
        deliveryType: delivery.type,
        subscriptionId: subscription.subscriptionId,
      });

      return { subscription };
    },
  );

  lowLevel.setRequestHandler(
    "events/unsubscribe",
    { params: unsubscribeEventParamsSchema },
    async ({ subscriptionId }) => {
      const ctx = requireTenantContext();
      const userState = getUserState(ctx);
      const removed = await userState.unsubscribeEvent(subscriptionId);
      if (!removed) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `Subscription "${subscriptionId}" was not found for your account in this company.`,
        );
      }

      const remaining = await userState.listPublicEventSubscriptions();
      if (remaining.length === 0) {
        await getCompanyEventState(ctx).unregisterCompanySubscriber(ctx.userId);
      }

      logTenantEvent("info", "mcp_event_unsubscribed", {
        requestId: ctx.requestId,
        orgId: ctx.orgId,
        userId: ctx.userId,
        subscriptionId,
      });

      return { unsubscribed: true, subscriptionId };
    },
  );

  lowLevel.setRequestHandler(
    "events/poll",
    { params: pollEventsParamsSchema },
    async (params) => {
      const ctx = requireTenantContext();
      const userState = getUserState(ctx);
      const result = await userState.pollEvents(
        params?.cursor ?? null,
        params?.limit ?? 25,
        params?.eventNames as EventName[] | undefined,
      );
      return {
        events: result.events,
        nextCursor: result.nextCursor,
        hasMore: result.hasMore,
      };
    },
  );
}

/**
 * Authenticated SSE push endpoint (`/mcp/events/stream`) for clients using the
 * `push` delivery mode of `io.modelcontextprotocol/events`.
 *
 * Reads queued/delivered events from the caller's `UserState` Durable Object
 * since the provided `cursor` (`Last-Event-ID` or `?cursor=`) and emits them
 * as `notifications/events/occurred` SSE frames.
 */
export async function handleEventsStreamRequest(
  request: Request,
  ctx: TenantContext,
): Promise<Response> {
  const url = new URL(request.url);
  const cursor =
    request.headers.get("Last-Event-ID") ??
    url.searchParams.get("cursor") ??
    null;

  const userState = getUserState(ctx);
  const batch = await userState.pollEvents(cursor, 50);

  const encoder = new TextEncoder();
  const chunks: string[] = [];
  for (const evt of batch.events) {
    const frame = {
      jsonrpc: "2.0",
      method: "notifications/events/occurred",
      params: {
        eventId: evt.eventId,
        name: evt.name,
        timestamp: evt.timestamp,
        orgId: evt.orgId,
        data: evt.data,
        cursor: String(evt.seq),
      },
    };
    chunks.push(`id: ${evt.seq}\nevent: message\ndata: ${JSON.stringify(frame)}\n\n`);
  }

  if (chunks.length === 0) {
    chunks.push(`: connected org=${ctx.orgId}\n\n`);
  }

  return new Response(encoder.encode(chunks.join("")), {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
    },
  });
}
