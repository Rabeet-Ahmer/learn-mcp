import type { OrderImportQueueMessage } from "./queues/imports.js";

declare namespace Cloudflare {
  interface Env {
    AI?: Ai;
    BETTER_AUTH_SECRET: string;
    BETTER_AUTH_URL?: string;
    DATABASE_URL?: string;
    EMBEDDING_MODE?: "workers_ai" | "deterministic";
    EMBEDDING_MODEL?: string;
    ENTERPRISE_DATABASE_URL?: string;
    HYPERDRIVE?: Hyperdrive;
    HYPERDRIVE_ENTERPRISE?: Hyperdrive;
    ORDER_IMPORTS_QUEUE: Queue<OrderImportQueueMessage>;
    RETRIEVAL_ABSTAIN_THRESHOLD?: string;
    SETTINGS_KV?: KVNamespace;
  }
}

interface Env extends Cloudflare.Env {}
