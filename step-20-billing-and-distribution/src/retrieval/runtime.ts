import { env } from "cloudflare:workers";
import {
  createDeterministicEmbedder,
  createWorkersAiEmbedder,
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
  type Embedder,
} from "./embeddings.js";

export const DEFAULT_ABSTAIN_THRESHOLD = 0.52;

/** Reads the abstain threshold from env, falling back to the tuned default. */
export function getAbstainThreshold(): number {
  const raw = env.RETRIEVAL_ABSTAIN_THRESHOLD?.trim();
  if (!raw) {
    return DEFAULT_ABSTAIN_THRESHOLD;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
    return DEFAULT_ABSTAIN_THRESHOLD;
  }
  return parsed;
}

/**
 * Selects the embedder for this runtime. CI and unit tests set `EMBEDDING_MODE=deterministic`
 * so they need no network. Production/dev use Workers AI and fail loudly if the binding is missing.
 */
export function getEmbedder(): Embedder {
  const mode = env.EMBEDDING_MODE?.trim().toLowerCase();
  if (mode === "deterministic") {
    return createDeterministicEmbedder(EMBEDDING_DIMENSIONS);
  }
  const ai = env.AI;
  if (!ai) {
    throw new Error(
      "Workers AI binding `AI` is not configured. Add the `ai` binding in wrangler.jsonc, or set EMBEDDING_MODE=deterministic for offline tests.",
    );
  }
  const model = env.EMBEDDING_MODEL?.trim() || EMBEDDING_MODEL;
  return createWorkersAiEmbedder(ai, model, EMBEDDING_DIMENSIONS);
}