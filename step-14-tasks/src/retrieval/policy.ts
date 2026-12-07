import { createHash } from "node:crypto";
import type { QueryRunner } from "../db/client.js";
import { toVectorLiteral } from "./embeddings.js";

export interface PolicyPassageInput {
  line: number;
  content: string;
}

export interface PolicySearchRow {
  documentId: string;
  documentTitle: string;
  line: number;
  content: string;
  similarity: number;
}

export interface PolicySearchResult {
  orgId: string;
  question: string;
  threshold: number;
  abstained: boolean;
  message: string;
  matches: PolicySearchRow[];
}

export interface ProductSearchRow {
  productId: string;
  sku: string;
  name: string;
  categoryName: string;
  description: string;
  similarity: number;
}

/**
 * Pulls the first product-code-shaped token out of a query such as
 * `SKU COLD-DISP-1`. Search by meaning is unreliable for codes, so the tool
 * looks up this token exactly before merging semantic results.
 */
export function extractProductCode(query: string): string | null {
  const tokens = query.trim().split(/[\s,;]+/);
  for (const token of tokens) {
    const candidate = token.replace(/^[("'`]+|[)"'`.,:;]+$/g, "");
    if (
      /^[A-Za-z0-9][A-Za-z0-9_-]{2,39}$/.test(candidate) &&
      /[A-Za-z]/.test(candidate) &&
      /\d|-|_/.test(candidate)
    ) {
      return candidate.toUpperCase();
    }
  }
  return null;
}

/** Stable document id from company + title so reloading the same document replaces it cleanly. */
export function makePolicyDocumentId(orgId: string, title: string): string {
  const slug = title
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "policy";
  const hash = createHash("sha256").update(`${orgId}:${title.toLowerCase().trim()}`).digest("hex").slice(0, 12);
  return `pol_${slug}_${hash}`;
}

/**
 * Splits a policy document into one passage per rule. We prefer numbered rules ("1. ...")
 * because each rule becomes a citable unit; blank lines are ignored.
 */
export function splitPolicyIntoPassages(text: string): PolicyPassageInput[] {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (!normalized) {
    return [];
  }

  const lines = normalized.split("\n");
  const passages: PolicyPassageInput[] = [];
  let current: { line: number; parts: string[] } | null = null;
  const numbered = /^\s*(\d+)[.)]\s+(.*)$/;

  const flush = () => {
    if (!current) return;
    const content = current.parts.join(" ").replace(/\s+/g, " ").trim();
    if (content) {
      passages.push({ line: current.line, content });
    }
    current = null;
  };

  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index] ?? "";
    const trimmed = raw.trim();
    if (!trimmed) {
      flush();
      continue;
    }
    const match = trimmed.match(numbered);
    if (match) {
      flush();
      const line = Number(match[1]);
      current = { line: Number.isFinite(line) ? line : index + 1, parts: [match[2]!.trim()] };
      continue;
    }
    if (current) {
      current.parts.push(trimmed);
    } else {
      current = { line: index + 1, parts: [trimmed] };
    }
  }
  flush();
  return passages;
}

/** Loads a policy document and replaces its previous passages in the same transaction. */
export async function upsertPolicyDocument(params: {
  tx: QueryRunner;
  orgId: string;
  title: string;
  source: string;
  passages: readonly PolicyPassageInput[];
  embeddings: readonly number[][];
}): Promise<{ documentId: string; passageCount: number }> {
  if (params.passages.length !== params.embeddings.length) {
    throw new Error("Passage count and embedding count must match.");
  }
  if (params.passages.length === 0) {
    throw new Error("Policy document produced no passages. Add at least one numbered rule.");
  }

  const documentId = makePolicyDocumentId(params.orgId, params.title);
  await params.tx.query(
    `INSERT INTO public.policy_documents (org_id, document_id, title, source, updated_at)
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (org_id, document_id)
     DO UPDATE SET title = EXCLUDED.title, source = EXCLUDED.source, updated_at = now()`,
    [params.orgId, documentId, params.title, params.source],
  );

  await params.tx.query(
    "DELETE FROM public.policy_passages WHERE org_id = $1 AND document_id = $2",
    [params.orgId, documentId],
  );

  for (let i = 0; i < params.passages.length; i += 1) {
    const passage = params.passages[i]!;
    const embedding = params.embeddings[i]!;
    await params.tx.query(
      `INSERT INTO public.policy_passages (org_id, passage_id, document_id, line, content, embedding)
       VALUES ($1, $2, $3, $4, $5, $6::vector)`,
      [
        params.orgId,
        `${documentId}:line:${passage.line}`,
        documentId,
        passage.line,
        passage.content,
        toVectorLiteral(embedding),
      ],
    );
  }

  return { documentId, passageCount: params.passages.length };
}

/** Cosine-distance search scoped to the current company inside a tenant transaction. */
export async function searchPolicyPassages(params: {
  tx: QueryRunner;
  orgId: string;
  question: string;
  questionEmbedding: readonly number[];
  limit: number;
  threshold: number;
}): Promise<PolicySearchResult> {
  const rows = await params.tx.query<{
    document_id: string;
    document_title: string;
    line: number;
    content: string;
    similarity: string | number;
  }>(
    `SELECT
       p.document_id,
       d.title AS document_title,
       p.line,
       p.content,
       (1 - (p.embedding <=> $2::vector))::double precision AS similarity
     FROM public.policy_passages AS p
     JOIN public.policy_documents AS d
       ON d.org_id = p.org_id AND d.document_id = p.document_id
     WHERE p.org_id = $1
     ORDER BY p.embedding <=> $2::vector ASC, p.line ASC
     LIMIT $3`,
    [params.orgId, toVectorLiteral(params.questionEmbedding), params.limit],
  );

  const matches = rows
    .map((row) => ({
      documentId: row.document_id,
      documentTitle: row.document_title,
      line: row.line,
      content: row.content,
      similarity: Number(row.similarity),
    }))
    .filter((row) => Number.isFinite(row.similarity));

  const top = matches[0];
  const abstained = !top || top.similarity < params.threshold;
  // Never hand the model a passage below the threshold, even when the top one qualifies.
  const accepted = matches.filter((row) => row.similarity >= params.threshold);
  return {
    orgId: params.orgId,
    question: params.question,
    threshold: params.threshold,
    abstained,
    message: abstained
      ? "No policy passage was close enough to answer confidently. Tell the user the policies do not cover this question and suggest asking their manager or policy owner."
      : "Use only the returned passages. Cite the document title and line for every rule you rely on.",
    matches: abstained ? [] : accepted,
  };
}

export async function searchProductsByMeaning(params: {
  tx: QueryRunner;
  orgId: string;
  question: string;
  questionEmbedding: readonly number[];
  limit: number;
  threshold: number;
}): Promise<{ abstained: boolean; message: string; matches: ProductSearchRow[] }> {
  const rows = await params.tx.query<{
    product_id: string;
    sku: string;
    name: string;
    category_name: string;
    description: string;
    similarity: string | number;
  }>(
    `SELECT
       p.product_id,
       p.sku,
       p.name,
       c.name AS category_name,
       p.description,
       (1 - (p.description_embedding <=> $2::vector))::double precision AS similarity
     FROM public.products AS p
     JOIN public.categories AS c
       ON c.org_id = p.org_id AND c.category_id = p.category_id
     WHERE p.org_id = $1
       AND p.description_embedding IS NOT NULL
     ORDER BY p.description_embedding <=> $2::vector ASC, p.sku ASC
     LIMIT $3`,
    [params.orgId, toVectorLiteral(params.questionEmbedding), params.limit],
  );

  const matches = rows
    .map((row) => ({
      productId: row.product_id,
      sku: row.sku,
      name: row.name,
      categoryName: row.category_name,
      description: row.description ?? "",
      similarity: Number(row.similarity),
    }))
    .filter((row) => Number.isFinite(row.similarity));

  const top = matches[0];
  const abstained = !top || top.similarity < params.threshold;
  const accepted = matches.filter((row) => row.similarity >= params.threshold);
  return {
    abstained,
    message: abstained
      ? "No product description was close enough. Tell the user no matching product was found in this company catalog."
      : "Use the returned products and cite the SKU and name.",
    matches: abstained ? [] : accepted,
  };
}

/**
 * Exact SKU lookup for product codes such as `COLD-VAC-25`, where search by
 * meaning is unreliable. It is still tenant-scoped and read-only, so it can be
 * merged with a semantic search for hybrid results.
 */
export async function findProductBySku(params: {
  tx: QueryRunner;
  orgId: string;
  sku: string;
}): Promise<ProductSearchRow | null> {
  const rows = await params.tx.query<{
    product_id: string;
    sku: string;
    name: string;
    category_name: string;
    description: string;
  }>(
    `SELECT
       p.product_id,
       p.sku,
       p.name,
       c.name AS category_name,
       p.description
     FROM public.products AS p
     JOIN public.categories AS c
       ON c.org_id = p.org_id AND c.category_id = p.category_id
     WHERE p.org_id = $1 AND upper(p.sku) = upper($2)
     LIMIT 1`,
    [params.orgId, params.sku],
  );

  const row = rows[0];
  return row
    ? {
        productId: row.product_id,
        sku: row.sku,
        name: row.name,
        categoryName: row.category_name,
        description: row.description ?? "",
        similarity: 1,
      }
    : null;
}
