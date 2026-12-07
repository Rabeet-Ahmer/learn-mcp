/**
 * Embedding contracts shared by the Worker, the loading script and the eval script.
 *
 * The question and the passages MUST use the same model: cosine distance only means
 * something when both vectors were produced by the same function. Switching models
 * (or mixing the real model with the test embedder) silently makes retrieval worse.
 */

export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const EMBEDDING_DIMENSIONS = 1024;

export type EmbeddingMode = "workers_ai" | "deterministic";

export class EmbeddingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmbeddingError";
  }
}

export interface Embedder {
  readonly model: string;
  readonly mode: EmbeddingMode;
  /** Embeds every input with the same model, returning one vector per input in order. */
  embed(texts: readonly string[]): Promise<number[][]>;
}

/** Fails loudly when a model returns the wrong shape or the wrong number of dimensions. */
export function validateEmbeddings(
  vectors: readonly number[][],
  expectedCount: number,
  expectedDimensions: number = EMBEDDING_DIMENSIONS,
  model: string = EMBEDDING_MODEL,
): number[][] {
  if (vectors.length !== expectedCount) {
    throw new EmbeddingError(
      `Embedding model "${model}" returned ${vectors.length} vectors for ${expectedCount} input(s).`,
    );
  }
  return vectors.map((vector, index) => {
    if (!Array.isArray(vector) || vector.length !== expectedDimensions) {
      throw new EmbeddingError(
        `Embedding model "${model}" returned ${vector?.length ?? 0} dimensions at index ${index}; expected ${expectedDimensions}. Check the model and the vector column type.`,
      );
    }
    for (let i = 0; i < vector.length; i += 1) {
      if (!Number.isFinite(vector[i])) {
        throw new EmbeddingError(
          `Embedding model "${model}" returned a non-finite number at index ${index}, dimension ${i}.`,
        );
      }
    }
    return vector;
  });
}

interface WorkersAiEmbeddingResponse {
  data?: unknown;
  shape?: unknown;
  result?: { data?: unknown; shape?: unknown };
}

/**
 * Calls Workers AI's `bge-m3` model. `ai.run` accepts a batch, so one call embeds
 * all passages of a document and every query is embedded with exactly this model.
 */
export function createWorkersAiEmbedder(
  ai: Ai,
  model: string = EMBEDDING_MODEL,
  expectedDimensions: number = EMBEDDING_DIMENSIONS,
): Embedder {
  return {
    model,
    mode: "workers_ai",
    async embed(texts: readonly string[]): Promise<number[][]> {
      if (texts.length === 0) {
        return [];
      }
      const response = (await ai.run(model, { text: [...texts] })) as WorkersAiEmbeddingResponse;
      const payload = response?.result ?? response;
      const vectors = extractEmbeddingData(payload.data, payload.shape, texts.length);
      return validateEmbeddings(vectors, texts.length, expectedDimensions, model);
    },
  };
}

/** Normalizes the Workers AI response (batched `data`, or a flat array plus `shape`). */
function extractEmbeddingData(data: unknown, shape: unknown, expectedCount: number): number[][] {
  if (!Array.isArray(data)) {
    throw new EmbeddingError("Workers AI embedding response had no `data` array.");
  }

  if (data.length > 0 && Array.isArray(data[0])) {
    return data as number[][];
  }

  const flat = data as number[];
  const dimensions =
    Array.isArray(shape) && typeof shape[1] === "number"
      ? shape[1]
      : expectedCount > 0
        ? flat.length / expectedCount
        : flat.length;
  if (!Number.isInteger(dimensions) || dimensions <= 0 || flat.length % dimensions !== 0) {
    throw new EmbeddingError("Workers AI returned a flat embedding array with an unusable shape.");
  }

  const vectors: number[][] = [];
  for (let offset = 0; offset < flat.length; offset += dimensions) {
    vectors.push(flat.slice(offset, offset + dimensions));
  }
  return vectors;
}

/** Tokens that should count as the same idea for the deterministic CI stand-in. */
const SYNONYMS: Record<string, string> = {
  buyer: "customer",
  buyers: "customer",
  client: "customer",
  clients: "customer",
  shopper: "customer",
  shoppers: "customer",
  purchaser: "customer",
  brand: "new",
  biggest: "maximum",
  highest: "maximum",
  largest: "maximum",
  max: "maximum",
  ceiling: "maximum",
  cap: "maximum",
  rebate: "discount",
  markdown: "discount",
  percent: "discount",
  percentage: "discount",
  delivery: "shipping",
  deliver: "shipping",
  delivered: "shipping",
  ship: "shipping",
  shipped: "shipping",
  freight: "shipping",
  postage: "shipping",
  stacked: "combine",
  stack: "combine",
  together: "combine",
  bundled: "combine",
  returned: "return",
  returns: "return",
  refundable: "refund",
  refunded: "refund",
  reimbursed: "refund",
  sealed: "opened",
  intact: "opened",
  unused: "opened",
  items: "item",
  products: "item",
  product: "item",
  goods: "item",
  wrong: "damaged",
  defective: "damaged",
  faulty: "damaged",
  chilled: "cold",
  refrigerated: "cold",
  freezer: "cold",
  frozen: "cold",
  vaccine: "cold",
  vaccines: "cold",
  perishable: "cold",
  pay: "payment",
  payable: "payment",
  prepaid: "prepayment",
  approve: "approval",
  approved: "approval",
  permits: "approval",
  permitted: "approval",
  allowed: "approval",
  day: "days",
  window: "days",
  overdue: "late",
  deadline: "days",
};

const STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "can", "do", "does", "for", "from",
  "get", "got", "how", "i", "if", "in", "is", "it", "its", "may", "me", "my", "of", "on",
  "or", "our", "s", "that", "the", "their", "them", "there", "to", "was", "we", "were",
  "what", "when", "where", "which", "who", "will", "with", "you", "your",
]);

/** A few coarse concepts keep the CI stand-in useful for paraphrases without a network call. */
const CONCEPT_TERMS: Record<string, readonly string[]> = {
  discount: ["discount", "percent", "%"],
  returns: ["return", "refund", "exchange"],
  opened: ["opened", "unopened"],
  damaged: ["damaged"],
  shipping: ["shipping"],
  credit: ["credit", "invoice", "net", "payment", "prepayment", "terms"],
  cold: ["cold"],
  newcustomer: ["new", "customer"],
  approval: ["approval", "manager", "finance", "written"],
  maximum: ["maximum"],
  days: ["days", "late"],
  combine: ["combine", "free"],
};

function canonicalTokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9%]+/g, " ")
    .split(/\s+/)
    .map((token) => SYNONYMS[token] ?? token)
    .filter((token) => token.length > 0 && !STOP_WORDS.has(token));
}

function hash32(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/**
 * Deterministic 1,024-dimension stand-in for `bge-m3` used by unit tests and CI.
 * It is NOT a semantic model: it exists so retrieval plumbing, thresholding and
 * citations can be tested offline. The measured run uses the real Workers AI model.
 */
export function createDeterministicEmbedder(
  dimensions: number = EMBEDDING_DIMENSIONS,
): Embedder {
  return {
    model: `deterministic-hash-${dimensions}`,
    mode: "deterministic",
    async embed(texts: readonly string[]): Promise<number[][]> {
      return texts.map((text) => {
        const vector = new Array<number>(dimensions).fill(0);
        for (const token of canonicalTokens(text)) {
          vector[hash32(`token:${token}`) % dimensions] += 1;
        }
        const tokens = new Set(canonicalTokens(text));
        for (const [concept, terms] of Object.entries(CONCEPT_TERMS)) {
          if (terms.some((term) => tokens.has(term))) {
            vector[hash32(`concept:${concept}`) % dimensions] += 2;
          }
        }
        const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
        return vector.map((value) => Number((norm > 0 ? value / norm : 0).toFixed(6)));
      });
    },
  };
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length) {
    throw new EmbeddingError("Cannot compare embeddings with different dimensions.");
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i]! * b[i]!;
    normA += a[i]! * a[i]!;
    normB += b[i]! * b[i]!;
  }
  if (normA === 0 || normB === 0) {
    return 0;
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/** pgvector accepts a literal such as `[0.1,0.2,...]` cast to `vector`. */
export function toVectorLiteral(vector: readonly number[]): string {
  if (vector.length === 0) {
    throw new EmbeddingError("Cannot store an empty embedding.");
  }
  return `[${vector.map((value) => Number(value.toFixed(6))).join(",")}]`;
}
