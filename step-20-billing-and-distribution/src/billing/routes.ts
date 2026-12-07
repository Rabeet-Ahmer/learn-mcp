import { processStripeWebhookEvent } from "./store.js";
import { verifyStripeWebhookSignature, type StripeWebhookEvent } from "./stripe.js";
import { logTenantEvent } from "../tenant/logger.js";

function htmlPage(title: string, heading: string, body: string): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${title}</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 680px; margin: 48px auto; padding: 0 20px; line-height: 1.6; color: #111827; }
    h1 { font-size: 1.5rem; margin-bottom: 0.75rem; }
    .card { border: 1px solid #e5e7eb; border-radius: 12px; padding: 24px; background: #f9fafb; }
    code { background: #e5e7eb; padding: 2px 6px; border-radius: 4px; font-size: 0.9em; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${heading}</h1>
    ${body}
  </div>
</body>
</html>`;
  return new Response(html, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

/**
 * Handles Stripe webhook callbacks (`POST /webhooks/stripe`), Checkout return
 * pages (`/billing/success`, `/billing/cancel`), and public legal pages
 * (`/privacy`, `/terms`) required for connector directory listings.
 */
export async function handleBillingAndPublicRoutes(
  request: Request,
  env: Env,
  requestId: string,
): Promise<Response | null> {
  const url = new URL(request.url);

  if (url.pathname === "/webhooks/stripe") {
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405 });
    }

    const rawBody = await request.text();
    const signatureHeader = request.headers.get("stripe-signature");
    const webhookSecret = env.STRIPE_WEBHOOK_SECRET ?? "";

    const sigCheck = await verifyStripeWebhookSignature(
      rawBody,
      signatureHeader,
      webhookSecret,
    );
    if (!sigCheck.ok) {
      logTenantEvent("warn", "stripe_webhook_signature_rejected", {
        requestId,
        reason: sigCheck.reason,
      });
      return Response.json({ error: sigCheck.reason }, { status: 400 });
    }

    let event: StripeWebhookEvent;
    try {
      event = JSON.parse(rawBody) as StripeWebhookEvent;
    } catch {
      return Response.json({ error: "Invalid JSON payload." }, { status: 400 });
    }

    const hasNeon = Boolean(
      env.HYPERDRIVE?.connectionString?.trim() || env.DATABASE_URL?.trim(),
    );
    const result = await processStripeWebhookEvent(env.AUTH_DB, event, {
      priceEnv: env,
      syncNeon: hasNeon,
    });

    if (!result.ok) {
      logTenantEvent("warn", "stripe_webhook_rejected", {
        requestId,
        eventId: event.id,
        eventType: event.type,
        status: result.status,
        reason: result.reason,
      });
      return Response.json({ error: result.reason }, { status: result.status });
    }

    logTenantEvent("info", "stripe_webhook_processed", {
      requestId,
      eventId: event.id,
      eventType: event.type,
      orgId: result.orgId,
      status: result.status,
      planId: result.planId,
    });

    return Response.json({
      received: true,
      status: result.status,
      orgId: result.orgId ?? null,
      planId: result.planId ?? null,
    });
  }

  if (url.pathname === "/billing/success") {
    return htmlPage(
      "Stockroom Billing — Payment Received",
      "Payment received",
      `<p>Your Stripe Checkout session completed. Stockroom updates your company's plan as soon as Stripe's verified webhook arrives (usually within a few seconds).</p>
       <p>You can close this tab, return to Claude or ChatGPT, and run <code>get_my_plan</code> to see your updated monthly limit.</p>`,
    );
  }

  if (url.pathname === "/billing/cancel") {
    return htmlPage(
      "Stockroom Billing — Checkout Canceled",
      "Checkout canceled",
      `<p>No charge was made and your company's current plan has not changed.</p>
       <p>You can close this tab and return to Claude or ChatGPT whenever you are ready.</p>`,
    );
  }

  if (url.pathname === "/privacy") {
    return htmlPage(
      "Stockroom MCP — Privacy Policy",
      "Stockroom MCP Privacy Policy",
      `<p>Stockroom processes company sales, order, and billing records solely to provide the Stockroom MCP connector for your authenticated organization.</p>
       <p>Authentication uses OAuth 2.1 via Better Auth. Payment card details are collected directly by Stripe on Stripe-hosted Checkout pages and never pass through Stockroom or the AI chat.</p>
       <p>Each company's data is isolated by row-level security and tenant-scoped Durable Objects. Contact <code>privacy@stockroom.example.com</code> for deletion or export requests.</p>`,
    );
  }

  if (url.pathname === "/terms") {
    return htmlPage(
      "Stockroom MCP — Terms of Service",
      "Stockroom MCP Terms of Service",
      `<p>Stockroom MCP provides subscription plans (Free, Pro, and Team) with monthly usage limits enforced per organization.</p>
       <p>Paid subscriptions are billed monthly through Stripe and may be canceled at any time. Upon cancellation, queued background jobs stop at their next run-time entitlement check.</p>`,
    );
  }

  return null;
}
