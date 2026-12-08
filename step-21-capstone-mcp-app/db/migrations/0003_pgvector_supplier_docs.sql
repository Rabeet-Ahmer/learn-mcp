-- Migration 0003: pgvector supplier terms, return rules, and catalog retrieval

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS public.supplier_documents (
  id BIGSERIAL PRIMARY KEY,
  org_id TEXT NOT NULL,
  supplier_id BIGINT REFERENCES public.suppliers(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  doc_type TEXT NOT NULL CHECK (doc_type IN ('terms', 'return_policy', 'catalog_spec')),
  source_path TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, source_path)
);

CREATE TABLE IF NOT EXISTS public.supplier_passages (
  id BIGSERIAL PRIMARY KEY,
  org_id TEXT NOT NULL,
  document_id BIGINT NOT NULL REFERENCES public.supplier_documents(id) ON DELETE CASCADE,
  line_start INTEGER NOT NULL CHECK (line_start > 0),
  line_end INTEGER NOT NULL CHECK (line_end >= line_start),
  content TEXT NOT NULL,
  embedding vector(1024) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS supplier_passages_org_doc_idx
  ON public.supplier_passages (org_id, document_id, line_start);

CREATE INDEX IF NOT EXISTS supplier_passages_embedding_hnsw_idx
  ON public.supplier_passages USING hnsw (embedding vector_cosine_ops);

ALTER TABLE public.supplier_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.supplier_documents FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS supplier_documents_tenant_isolation ON public.supplier_documents;
CREATE POLICY supplier_documents_tenant_isolation
  ON public.supplier_documents
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.supplier_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.supplier_passages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS supplier_passages_tenant_isolation ON public.supplier_passages;
CREATE POLICY supplier_passages_tenant_isolation
  ON public.supplier_passages
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_connector') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON
      public.supplier_documents,
      public.supplier_passages
      TO stockroom_connector;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO stockroom_connector;
  END IF;
END $$;
