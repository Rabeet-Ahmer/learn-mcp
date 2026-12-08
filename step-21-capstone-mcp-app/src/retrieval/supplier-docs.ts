import type { QueryRunner } from "../db/client.js";
import { toVectorLiteral } from "./embeddings.js";

export interface SupplierPassageInput {
  lineStart: number;
  lineEnd: number;
  content: string;
}

export interface SupplierSearchRow {
  documentId: number;
  documentTitle: string;
  docType: "terms" | "return_policy" | "catalog_spec";
  sourcePath: string;
  lineStart: number;
  lineEnd: number;
  content: string;
  similarity: number;
}

export interface SupplierSearchResult {
  orgId: string;
  question: string;
  threshold: number;
  abstained: boolean;
  message: string;
  matches: SupplierSearchRow[];
}

export function splitDocumentIntoPassages(text: string): SupplierPassageInput[] {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (!normalized) return [];

  const lines = normalized.split("\n");
  const passages: SupplierPassageInput[] = [];
  let start = 0;
  let buffer: string[] = [];

  const flush = (endLine: number) => {
    const content = buffer.join(" ").replace(/\s+/g, " ").trim();
    if (content) {
      passages.push({
        lineStart: start + 1,
        lineEnd: endLine + 1,
        content,
      });
    }
    buffer = [];
  };

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = (lines[i] ?? "").trim();
    if (!trimmed) {
      if (buffer.length > 0) flush(i - 1);
      continue;
    }
    if (/^(\d+[.)]|[-*#])\s+/.test(trimmed) && buffer.length > 0) {
      flush(i - 1);
      start = i;
    } else if (buffer.length === 0) {
      start = i;
    }
    buffer.push(trimmed);
  }
  if (buffer.length > 0) {
    flush(lines.length - 1);
  }
  return passages;
}

export async function searchSupplierPassages(
  tx: QueryRunner,
  opts: {
    orgId: string;
    question: string;
    embedding: number[];
    threshold: number;
    limit?: number;
    docType?: "terms" | "return_policy" | "catalog_spec";
  },
): Promise<SupplierSearchResult> {
  const limit = Math.min(Math.max(opts.limit ?? 5, 1), 15);
  const vectorLiteral = toVectorLiteral(opts.embedding);

  const conditions = ["p.org_id = $1", "d.org_id = $1"];
  const params: unknown[] = [opts.orgId, vectorLiteral];
  let idx = 3;

  if (opts.docType) {
    conditions.push(`d.doc_type = $${idx++}`);
    params.push(opts.docType);
  }

  const rows = await tx.query<{
    document_id: string;
    title: string;
    doc_type: "terms" | "return_policy" | "catalog_spec";
    source_path: string;
    line_start: number;
    line_end: number;
    content: string;
    similarity: number;
  }>(
    `SELECT
       d.id::text AS document_id,
       d.title,
       d.doc_type,
       d.source_path,
       p.line_start,
       p.line_end,
       p.content,
       (1 - (p.embedding <=> $2::vector))::float8 AS similarity
     FROM public.supplier_passages p
     JOIN public.supplier_documents d ON d.id = p.document_id
     WHERE ${conditions.join(" AND ")}
     ORDER BY p.embedding <=> $2::vector ASC
     LIMIT $${idx}`,
    [...params, limit],
  );

  const mapped: SupplierSearchRow[] = rows.map((r) => ({
    documentId: Number(r.document_id),
    documentTitle: r.title,
    docType: r.doc_type,
    sourcePath: r.source_path,
    lineStart: Number(r.line_start),
    lineEnd: Number(r.line_end),
    content: r.content,
    similarity: Number(r.similarity),
  }));

  const passing = mapped.filter((m) => m.similarity >= opts.threshold);
  if (passing.length === 0) {
    return {
      orgId: opts.orgId,
      question: opts.question,
      threshold: opts.threshold,
      abstained: true,
      message:
        "No supplier terms, return policy, or catalog passage met the confidence threshold for this question. Abstaining rather than guessing.",
      matches: [],
    };
  }

  return {
    orgId: opts.orgId,
    question: opts.question,
    threshold: opts.threshold,
    abstained: false,
    message: `Found ${passing.length} grounded passage(s) with citations.`,
    matches: passing,
  };
}

export async function upsertSupplierDocumentWithPassages(
  tx: QueryRunner,
  opts: {
    orgId: string;
    supplierId?: number | null;
    title: string;
    docType: "terms" | "return_policy" | "catalog_spec";
    sourcePath: string;
    passages: Array<SupplierPassageInput & { embedding: number[] }>;
  },
): Promise<{ documentId: number; passageCount: number }> {
  const docRows = await tx.query<{ id: string }>(
    `INSERT INTO public.supplier_documents (org_id, supplier_id, title, doc_type, source_path)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (org_id, source_path) DO UPDATE SET
       supplier_id = EXCLUDED.supplier_id,
       title = EXCLUDED.title,
       doc_type = EXCLUDED.doc_type
     RETURNING id::text`,
    [opts.orgId, opts.supplierId ?? null, opts.title, opts.docType, opts.sourcePath],
  );
  const documentId = Number(docRows[0].id);

  await tx.query(
    `DELETE FROM public.supplier_passages WHERE org_id = $1 AND document_id = $2`,
    [opts.orgId, documentId],
  );

  for (const p of opts.passages) {
    await tx.query(
      `INSERT INTO public.supplier_passages (org_id, document_id, line_start, line_end, content, embedding)
       VALUES ($1, $2, $3, $4, $5, $6::vector)`,
      [opts.orgId, documentId, p.lineStart, p.lineEnd, p.content, toVectorLiteral(p.embedding)],
    );
  }

  return { documentId, passageCount: opts.passages.length };
}
