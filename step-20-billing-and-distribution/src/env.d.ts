// Secrets and optional local-only values that are not generated from
// wrangler.jsonc. `wrangler types` writes the bindings (AUTH_DB, SETTINGS_KV,
// HYPERDRIVE, the Workflow, and so on) into worker-configuration.d.ts; this file
// adds the values that arrive from `.dev.vars` or `wrangler secret put`.
//
// Keep this file free of top-level imports so `declare namespace Cloudflare`
// augments the global `Env`; a module-scoped declaration would not be seen by
// the Worker's `env` parameter.

declare namespace Cloudflare {
  interface Env {
    BETTER_AUTH_SECRET: string;
    BETTER_AUTH_URL?: string;
    CONFIRMATION_HMAC_SECRET?: string;
    DATABASE_URL?: string;
    ENVIRONMENT?: "dev" | "staging" | "production";
    EMBEDDING_MODE?: "workers_ai" | "deterministic";
    EMBEDDING_MODEL?: string;
    ENTERPRISE_DATABASE_URL?: string;
    RETRIEVAL_ABSTAIN_THRESHOLD?: string;
    STRIPE_SECRET_KEY?: string;
    STRIPE_WEBHOOK_SECRET?: string;
    STRIPE_PRICE_PRO?: string;
    STRIPE_PRICE_TEAM?: string;
  }
}

// The Worker's `Env` and the `env` object from `cloudflare:workers` must agree,
// so tools can pass either one to the same helper without a type mismatch.
interface Env extends Cloudflare.Env {}
