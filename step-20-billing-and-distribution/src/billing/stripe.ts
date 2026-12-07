/**
 * Stripe REST API & webhook signature verification built on Web Crypto and
 * standard `fetch`, with zero Node-only dependencies for Cloudflare Workers.
 */

export interface StripeCheckoutSessionResponse {
  id: string;
  url: string;
  customer?: string | null;
}

export interface StripeWebhookEvent {
  id: string;
  type: string;
  created: number;
  data: {
    object: Record<string, unknown>;
  };
}

export type StripeSignatureResult =
  | { ok: true; timestamp: number }
  | { ok: false; reason: string };

const DEFAULT_STRIPE_TOLERANCE_SECONDS = 300;

function hexEncode(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function constantTimeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function computeHmacSha256Hex(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return hexEncode(new Uint8Array(sig));
}

/** Signs a raw Stripe webhook body for tests using the `t=...,v1=...` format. */
export async function signStripeWebhookPayload(
  rawBody: string,
  webhookSecret: string,
  timestampSeconds: number = Math.floor(Date.now() / 1000),
): Promise<string> {
  const signedPayload = `${timestampSeconds}.${rawBody}`;
  const v1 = await computeHmacSha256Hex(webhookSecret, signedPayload);
  return `t=${timestampSeconds},v1=${v1}`;
}

/**
 * Verifies Stripe's `Stripe-Signature` header (`t=<ts>,v1=<hmac>`) using
 * constant-time comparison and a replay-tolerance window.
 */
export async function verifyStripeWebhookSignature(
  rawBody: string,
  signatureHeader: string | null,
  webhookSecret: string,
  toleranceSeconds: number = DEFAULT_STRIPE_TOLERANCE_SECONDS,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<StripeSignatureResult> {
  if (!webhookSecret || webhookSecret.trim().length === 0) {
    return { ok: false, reason: "STRIPE_WEBHOOK_SECRET is not configured." };
  }
  if (!signatureHeader || signatureHeader.trim().length === 0) {
    return { ok: false, reason: "Missing Stripe-Signature header." };
  }

  let timestamp: number | null = null;
  const signatures: string[] = [];

  for (const part of signatureHeader.split(",")) {
    const [key, ...rest] = part.trim().split("=");
    const value = rest.join("=").trim();
    if (key === "t" && /^\d+$/.test(value)) {
      timestamp = Number.parseInt(value, 10);
    } else if (key === "v1" && /^[0-9a-fA-F]+$/.test(value)) {
      signatures.push(value.toLowerCase());
    }
  }

  if (timestamp === null || signatures.length === 0) {
    return { ok: false, reason: "Malformed Stripe-Signature header." };
  }

  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    return { ok: false, reason: "Stripe webhook timestamp is outside tolerance." };
  }

  const expected = await computeHmacSha256Hex(webhookSecret, `${timestamp}.${rawBody}`);
  const matched = signatures.some((sig) => constantTimeEqualHex(sig, expected));
  if (!matched) {
    return { ok: false, reason: "Stripe webhook signature verification failed." };
  }

  return { ok: true, timestamp };
}

/**
 * Creates a Stripe Checkout Session in test mode via Stripe's REST API.
 * Never passes card details through the MCP server or chat.
 */
export async function createStripeCheckoutSession(params: {
  secretKey: string;
  priceId: string;
  orgId: string;
  planId: "pro" | "team";
  successUrl: string;
  cancelUrl: string;
  customerEmail?: string | null;
  fetchImpl?: typeof fetch;
}): Promise<StripeCheckoutSessionResponse> {
  const secretKey = params.secretKey.trim();
  if (!secretKey.startsWith("sk_test_") && !secretKey.startsWith("rk_test_")) {
    throw new Error(
      "Stripe must run in test mode (`sk_test_...`) for this bootcamp step.",
    );
  }

  const body = new URLSearchParams();
  body.set("mode", "subscription");
  body.set("line_items[0][price]", params.priceId);
  body.set("line_items[0][quantity]", "1");
  body.set("success_url", params.successUrl);
  body.set("cancel_url", params.cancelUrl);
  // Informational only; webhooks NEVER trust metadata or client_reference_id
  // and always resolve the company from the server-stored session record.
  body.set("client_reference_id", params.orgId);
  body.set("metadata[plan_id]", params.planId);
  if (params.customerEmail) {
    body.set("customer_email", params.customerEmail);
  }

  const fetcher = params.fetchImpl ?? fetch;
  const response = await fetcher("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secretKey}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: body.toString(),
  });

  const payload = (await response.json()) as {
    id?: string;
    url?: string;
    customer?: string | null;
    error?: { message?: string };
  };

  if (!response.ok || !payload.id || !payload.url) {
    throw new Error(
      payload.error?.message ??
        `Stripe Checkout session creation failed with HTTP ${response.status}.`,
    );
  }

  return {
    id: payload.id,
    url: payload.url,
    customer: payload.customer ?? null,
  };
}
