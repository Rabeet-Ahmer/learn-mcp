-- Migration 0007: pgvector, policy passages, and product description embeddings.
-- Search by meaning lives in the same Neon database and under the same RLS rules
-- as the rest of the business data.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS public.policy_documents (
  org_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  title TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'manual',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE IF NOT EXISTS public.policy_passages (
  org_id TEXT NOT NULL,
  passage_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  line INTEGER NOT NULL CHECK (line > 0),
  content TEXT NOT NULL,
  embedding vector(1024) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, passage_id),
  FOREIGN KEY (org_id, document_id)
    REFERENCES public.policy_documents (org_id, document_id)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_policy_passages_org_document_line
  ON public.policy_passages (org_id, document_id, line);

-- Optional HNSW index for cosine distance. At small table sizes Postgres may still
-- pick a sequential scan; EXPLAIN in the step shows when it matters.
CREATE INDEX IF NOT EXISTS idx_policy_passages_embedding_hnsw
  ON public.policy_passages
  USING hnsw (embedding vector_cosine_ops);

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '';

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS description_embedding vector(1024);

CREATE INDEX IF NOT EXISTS idx_products_embedding_hnsw
  ON public.products
  USING hnsw (description_embedding vector_cosine_ops);

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.policy_documents,
  public.policy_passages
TO stockroom_connector;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.products TO stockroom_connector;

REVOKE TRUNCATE ON TABLE
  public.policy_documents,
  public.policy_passages,
  public.products
FROM PUBLIC, stockroom_connector, CURRENT_USER;

DO $$
DECLARE
  tbl text;
  policy_tables text[] := ARRAY[
    'public.policy_documents',
    'public.policy_passages'
  ];
BEGIN
  FOREACH tbl IN ARRAY policy_tables
  LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %s', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s AS PERMISSIVE FOR ALL TO stockroom_connector USING (org_id = current_setting(''app.tenant_id'', true)) WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      tbl
    );
  END LOOP;
END
$$;