-- Migration 008: Search by meaning with pgvector (Step 08, Lessons 19.13–19.16, Field Guide F4)
--
-- Adds semantic retrieval inside the same Neon Postgres database and under the
-- same forced row-level security rules as every other business table:
--   1. Enables the `vector` extension (pgvector).
--   2. Creates `public.policy_documents` and `public.policy_passages` with `org_id`
--      in every primary key and foreign key, and `embedding vector(1024)` to match
--      `@cf/baai/bge-m3` on Workers AI.
--   3. Adds `description` and `description_embedding vector(1024)` to `public.products`
--      and fills one plain sentence per sample SKU for `demo-org`.
--   4. Enables and forces row-level security on both new tables with USING and
--      WITH CHECK policies identical to migration 006, grants DML only to
--      `stockroom_app`, and revokes TRUNCATE/REFERENCES/TRIGGER from both roles.
--
-- Note: Embeddings themselves are populated after this migration by `npm run embed`
-- because SQL migrations cannot call Workers AI.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS public.policy_documents (
	org_id TEXT NOT NULL,
	document_id TEXT NOT NULL CHECK (length(trim(document_id)) > 0),
	title TEXT NOT NULL CHECK (length(trim(title)) > 0),
	version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
	updated_by TEXT,
	updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	PRIMARY KEY (org_id, document_id)
);

CREATE TABLE IF NOT EXISTS public.policy_passages (
	org_id TEXT NOT NULL,
	document_id TEXT NOT NULL CHECK (length(trim(document_id)) > 0),
	line INTEGER NOT NULL CHECK (line > 0),
	content TEXT NOT NULL CHECK (length(trim(content)) > 0),
	-- 1,024 dimensions matches @cf/baai/bge-m3; wrong-length inserts fail loudly.
	embedding vector(1024) NOT NULL,
	embedding_model TEXT NOT NULL DEFAULT '@cf/baai/bge-m3'
		CHECK (length(trim(embedding_model)) > 0),
	created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	PRIMARY KEY (org_id, document_id, line),
	-- Company-scoped FK prevents linking one company's passage to another's document.
	FOREIGN KEY (org_id, document_id)
		REFERENCES public.policy_documents (org_id, document_id)
		ON DELETE CASCADE
);

-- Add natural-language descriptions and their embeddings to the product catalog.
ALTER TABLE public.products
	ADD COLUMN IF NOT EXISTS description TEXT;

ALTER TABLE public.products
	ADD COLUMN IF NOT EXISTS description_embedding vector(1024);

-- Backfill one plain sentence per sample product for 'demo-org'.
-- Because migration 006 forced RLS on public.products (even for the table owner),
-- we must set app.tenant_id before updating rows, then reset it afterward.
DO $$
BEGIN
	PERFORM set_config('app.tenant_id', 'demo-org', true);

	UPDATE public.products AS p
	SET description = v.description
	FROM (
		VALUES
			('SKU-101', 'Handheld wired barcode scanner for fast checkout counters and receiving desks in retail stores.'),
			('SKU-102', 'Cordless wireless QR and 2D barcode scanner for roaming warehouse staff and mobile point-of-sale carts.'),
			('SKU-201', 'Digital counter weighing scale rated up to 30 kilograms for produce, parcels, and bulk retail goods.'),
			('SKU-204', 'High-speed 80mm thermal receipt printer for checkout lanes and order-packing stations without ink cartridges.'),
			('SKU-301', 'Pack of ten adhesive thermal label rolls for printing shipping tags, shelf stickers, and product barcodes.'),
			('SKU-302', 'Pack of twenty 80mm thermal paper rolls sized to fit standard retail checkout receipt printers.'),
			('SKU-303', 'Bulk carton of thirty-six clear packing tape rolls for sealing outbound wholesale boxes and parcels.'),
			('SKU-401', 'Heavy-duty steel warehouse shelving rack built to organize cartons, reserve stock, and bulky backroom supplies.'),
			('SKU-402', 'Durable 40-liter stackable plastic tote crate for sorting small items, picking orders, and moving store stock.'),
			('SKU-403', 'Reusable plastic Euro pallet engineered to support stacked freight loads for forklifts and pallet jacks.'),
			('SKU-501', 'Annual subscription to the cloud point-of-sale software plan covering billing, receipts, and store checkout.'),
			('SKU-502', 'Annual software add-on that sends automated low-stock alerts and reorder reminders across retail locations.')
	) AS v (sku, description)
	WHERE p.org_id = 'demo-org'
		AND p.sku = v.sku
		AND (p.description IS NULL OR length(trim(p.description)) = 0);

	RESET app.tenant_id;
END
$$;

-- Forced row-level security on both new tables, matching migration 006 exactly:
--   - ENABLE + FORCE applies to both `stockroom_app` and the table owner.
--   - missing_ok = true returns NULL when app.tenant_id is unset, so queries fail closed.
ALTER TABLE public.policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_documents FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.policy_documents;
CREATE POLICY tenant_isolation ON public.policy_documents
	FOR ALL
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_passages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.policy_passages;
CREATE POLICY tenant_isolation ON public.policy_passages
	FOR ALL
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Least-privilege DML only for the Worker's connector role (no DDL, no TRUNCATE).
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
	public.policy_documents,
	public.policy_passages
TO stockroom_app;

-- TRUNCATE bypasses RLS in PostgreSQL, so revoke it from BOTH roles.
REVOKE TRUNCATE, REFERENCES, TRIGGER ON TABLE
	public.policy_documents,
	public.policy_passages
FROM stockroom_app, PUBLIC, CURRENT_USER;
