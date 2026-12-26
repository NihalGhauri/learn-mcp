-- Migration 007: Per-company settings table with forced RLS (Step 07)
--
-- Stores each company's currency, fiscal year start month, and sales threshold.
-- Cached in Workers KV under tenantKey(ctx, "settings"), cleared on every update.
-- Every tool accesses this table via withTenantDb(ctx, env, ...).

CREATE TABLE IF NOT EXISTS public.company_settings (
	org_id TEXT PRIMARY KEY,
	currency TEXT NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
	fiscal_year_start_month SMALLINT NOT NULL DEFAULT 1
		CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
	sales_threshold NUMERIC(12, 2) NOT NULL DEFAULT 1000.00
		CHECK (sales_threshold >= 0),
	updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.company_settings;
CREATE POLICY tenant_isolation ON public.company_settings
	FOR ALL
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.company_settings TO stockroom_app;
REVOKE TRUNCATE, REFERENCES, TRIGGER ON TABLE public.company_settings
	FROM stockroom_app, PUBLIC, CURRENT_USER;
