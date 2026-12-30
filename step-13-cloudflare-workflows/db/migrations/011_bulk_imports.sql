-- Migration 011: Bulk Order Imports with Forced RLS (Step 12: Queues)
--
-- Supports background CSV imports processed via Cloudflare Queues:
--   - public.imports: one header row per queued import job, scoped to org_id and created_by.
--   - public.import_errors: one row per failed CSV row, keyed by (org_id, import_id, row_number)
--     so retries and dead-letter queue processing stay idempotent.
--   - public.orders gets nullable import_id + import_row_number columns with a partial unique
--     index so retried queue messages never create duplicate orders (at-least-once safety).
--
-- Progress counts (done_rows, failed_rows) are computed from authoritative committed rows
-- rather than incremented counters that drift on retry.

CREATE TABLE IF NOT EXISTS public.imports (
	org_id TEXT NOT NULL,
	import_id TEXT NOT NULL,
	created_by TEXT NOT NULL,
	status TEXT NOT NULL DEFAULT 'queued'
		CHECK (status IN ('queued', 'processing', 'completed', 'completed_with_errors', 'refused')),
	total_rows INTEGER NOT NULL CHECK (total_rows > 0),
	total_batches INTEGER NOT NULL CHECK (total_batches > 0),
	failure_reason TEXT CHECK (failure_reason IS NULL OR char_length(failure_reason) <= 500),
	created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	finished_at TIMESTAMPTZ,
	PRIMARY KEY (org_id, import_id)
);

CREATE INDEX IF NOT EXISTS imports_org_creator_created_idx
	ON public.imports (org_id, created_by, created_at DESC);

CREATE TABLE IF NOT EXISTS public.import_errors (
	org_id TEXT NOT NULL,
	import_id TEXT NOT NULL,
	row_number INTEGER NOT NULL CHECK (row_number >= 1),
	reason TEXT NOT NULL CHECK (char_length(reason) <= 500),
	raw_preview TEXT CHECK (raw_preview IS NULL OR char_length(raw_preview) <= 500),
	created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	PRIMARY KEY (org_id, import_id, row_number),
	FOREIGN KEY (org_id, import_id)
		REFERENCES public.imports (org_id, import_id)
		ON DELETE CASCADE
);

-- Idempotency link for imported orders (existing manual orders leave both columns NULL).
ALTER TABLE public.orders
	ADD COLUMN IF NOT EXISTS import_id TEXT;

ALTER TABLE public.orders
	ADD COLUMN IF NOT EXISTS import_row_number INTEGER;

CREATE UNIQUE INDEX IF NOT EXISTS orders_org_import_row_uidx
	ON public.orders (org_id, import_id, import_row_number)
	WHERE import_id IS NOT NULL;

-- Forced Row-Level Security on both new tables (fails closed when app.tenant_id is unset).
ALTER TABLE public.imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.imports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.imports;
CREATE POLICY tenant_isolation ON public.imports
	FOR ALL
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.import_errors ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.import_errors FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.import_errors;
CREATE POLICY tenant_isolation ON public.import_errors
	FOR ALL
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.imports TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.import_errors TO stockroom_app;

REVOKE TRUNCATE, REFERENCES, TRIGGER ON TABLE public.imports, public.import_errors
	FROM stockroom_app, PUBLIC, CURRENT_USER;
