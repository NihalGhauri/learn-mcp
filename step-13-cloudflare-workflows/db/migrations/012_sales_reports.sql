-- Migration 012: Durable Sales Reports with Forced RLS (Step 13: Cloudflare Workflows)
--
-- Supports multi-stage `generate_sales_report` Workflow runs:
--   - public.sales_reports: one row per Workflow instance, owned by the user who started it
--     (`created_by`) and isolated per company (`org_id`). Using the Workflow instance ID as
--     `report_id` makes every write safely idempotent via upsert.
--   - public.sales_report_pages: compact per-page partial rollups keyed by
--     (org_id, report_id, page_index). Storing intermediate rollups in Neon keeps raw order
--     rows out of Workflow step state (staying well under state size limits) and lets each
--     retried page overwrite only its own deterministic slot.
--
-- Status values include 'awaiting_approval', 'published', and 'timed_out' so the approval
-- step in instruction 5 needs no second table migration.

CREATE TABLE IF NOT EXISTS public.sales_reports (
	org_id TEXT NOT NULL,
	report_id TEXT NOT NULL,
	created_by TEXT NOT NULL,
	report_year INTEGER NOT NULL CHECK (report_year BETWEEN 2000 AND 2100),
	status TEXT NOT NULL DEFAULT 'running'
		CHECK (status IN (
			'running',
			'completed',
			'awaiting_approval',
			'published',
			'refused',
			'timed_out',
			'failed'
		)),
	current_step TEXT NOT NULL DEFAULT 'init-report'
		CHECK (char_length(current_step) <= 100),
	total_orders INTEGER NOT NULL DEFAULT 0 CHECK (total_orders >= 0),
	total_revenue NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (total_revenue >= 0),
	summary_json JSONB,
	approved_by TEXT,
	approved_at TIMESTAMPTZ,
	published_at TIMESTAMPTZ,
	failure_reason TEXT CHECK (failure_reason IS NULL OR char_length(failure_reason) <= 500),
	created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	finished_at TIMESTAMPTZ,
	PRIMARY KEY (org_id, report_id)
);

CREATE INDEX IF NOT EXISTS sales_reports_org_creator_created_idx
	ON public.sales_reports (org_id, created_by, created_at DESC);

CREATE INDEX IF NOT EXISTS sales_reports_org_year_status_idx
	ON public.sales_reports (org_id, report_year, status);

CREATE TABLE IF NOT EXISTS public.sales_report_pages (
	org_id TEXT NOT NULL,
	report_id TEXT NOT NULL,
	page_index INTEGER NOT NULL CHECK (page_index >= 0),
	orders_count INTEGER NOT NULL CHECK (orders_count >= 0),
	cancelled_count INTEGER NOT NULL DEFAULT 0 CHECK (cancelled_count >= 0),
	revenue_cents BIGINT NOT NULL DEFAULT 0 CHECK (revenue_cents >= 0),
	by_month_json JSONB NOT NULL,
	by_product_json JSONB NOT NULL,
	by_customer_json JSONB NOT NULL,
	created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	PRIMARY KEY (org_id, report_id, page_index),
	FOREIGN KEY (org_id, report_id)
		REFERENCES public.sales_reports (org_id, report_id)
		ON DELETE CASCADE
);

-- Forced Row-Level Security on both tables (fails closed when app.tenant_id is unset).
ALTER TABLE public.sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_reports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.sales_reports;
CREATE POLICY tenant_isolation ON public.sales_reports
	FOR ALL
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.sales_report_pages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_report_pages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.sales_report_pages;
CREATE POLICY tenant_isolation ON public.sales_report_pages
	FOR ALL
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.sales_reports TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.sales_report_pages TO stockroom_app;

REVOKE TRUNCATE, REFERENCES, TRIGGER ON TABLE public.sales_reports, public.sales_report_pages
	FROM stockroom_app, PUBLIC, CURRENT_USER;
