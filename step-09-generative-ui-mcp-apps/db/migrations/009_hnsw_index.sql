-- Migration 009: HNSW cosine indexes and full-text product index (Step 08, Lesson 19.14)
--
-- Why HNSW + vector_cosine_ops:
--   Our retrieval queries sort by cosine distance (`<=>`). pgvector requires the
--   index operator class (`vector_cosine_ops`) to match the distance operator.
--
-- When it starts to matter:
--   At bootcamp size (~15-30 passages per company), Postgres rightly chooses a
--   sequential scan (Seq Scan) because scanning a few pages in memory is faster
--   and 100% exact. HNSW (an approximate nearest-neighbor graph) starts winning
--   once a table grows into thousands or tens of thousands of vectors, where
--   scanning every row per request becomes noticeably slow.
--
-- Verify with `npm run explain:retrieval` (and compare `--force-index`).

CREATE INDEX IF NOT EXISTS policy_passages_embedding_hnsw_idx
	ON public.policy_passages
	USING hnsw (embedding vector_cosine_ops);

-- Partial index keeps rows without embeddings out of the HNSW graph.
CREATE INDEX IF NOT EXISTS products_description_embedding_hnsw_idx
	ON public.products
	USING hnsw (description_embedding vector_cosine_ops)
	WHERE description_embedding IS NOT NULL;

-- GIN index supporting the hybrid word-search branch of `find_products`.
CREATE INDEX IF NOT EXISTS products_fts_idx
	ON public.products
	USING gin (
		to_tsvector('english', sku || ' ' || name || ' ' || COALESCE(description, ''))
	);
