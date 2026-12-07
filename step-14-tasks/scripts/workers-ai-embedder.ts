import {
  createDeterministicEmbedder,
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
  validateEmbeddings,
  type Embedder,
} from "../src/retrieval/embeddings.ts";
import { loadVar, requireVar } from "./env-loader.ts";

/**
 * The CLI script cannot use the Worker's `AI` binding, so it calls the same
 * Workers AI model over REST. The Worker itself always uses the binding.
 */
export function createRestEmbedder(): Embedder {
  const accountId = requireVar(
    "CLOUDFLARE_ACCOUNT_ID",
    "Set CLOUDFLARE_ACCOUNT_ID (your Workers AI account id) in .dev.vars or your shell.",
  );
  const apiToken = requireVar(
    "CLOUDFLARE_API_TOKEN",
    "Set CLOUDFLARE_API_TOKEN with Workers AI edit permission in .dev.vars or your shell.",
  );
  const model = loadVar("EMBEDDING_MODEL") ?? EMBEDDING_MODEL;

  return {
    model,
    mode: "workers_ai",
    async embed(texts: readonly string[]): Promise<number[][]> {
      if (texts.length === 0) return [];
      const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${model}`;
      const response = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ text: [...texts] }),
      });
      const body = (await response.json()) as {
        success?: boolean;
        errors?: Array<{ message?: string }>;
        result?: { data?: number[][]; shape?: number[] };
        data?: number[][];
      };
      if (!response.ok || body.success === false) {
        const detail = body.errors?.map((error) => error.message).filter(Boolean).join("; ");
        throw new Error(`Workers AI embedding request failed (${response.status}): ${detail ?? "unknown error"}`);
      }
      const payload = (body.result ?? body) as {
        data?: number[][] | number[];
        shape?: number[];
      };
      const data = payload.data;
      let vectors: number[][] = [];
      // A single text can be returned as a flat array by some AI Gateway versions.
      if (Array.isArray(data) && data.length > 0 && !Array.isArray(data[0])) {
        const flat = data as number[];
        const dims = payload.shape?.[1] ?? EMBEDDING_DIMENSIONS;
        for (let offset = 0; offset < flat.length; offset += dims) {
          vectors.push(flat.slice(offset, offset + dims));
        }
      } else if (Array.isArray(data)) {
        vectors = data as number[][];
      }
      return validateEmbeddings(vectors, texts.length, EMBEDDING_DIMENSIONS, model);
    },
  };
}

/** CLI embedder selector; `--test` or EMBEDDING_MODE=deterministic avoids all network calls. */
export function getCliEmbedder(argv: readonly string[] = process.argv): Embedder {
  if (argv.includes("--test") || loadVar("EMBEDDING_MODE") === "deterministic") {
    return createDeterministicEmbedder(EMBEDDING_DIMENSIONS);
  }
  return createRestEmbedder();
}
