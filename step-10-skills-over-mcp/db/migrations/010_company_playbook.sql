-- Migration 010: Per-company playbook table with forced RLS (Step 10)
--
-- Stores each company's plain-data playbook fields (sales targets, product terms,
-- and sign-off steps) used to render the per-company `company-playbook` skill.
-- Every read and write goes through `withTenantDb(ctx, env, ...)` so RLS scopes
-- access strictly to the verified company (`app.tenant_id`).

CREATE TABLE IF NOT EXISTS public.company_playbooks (
	org_id TEXT PRIMARY KEY,
	sales_targets TEXT NOT NULL DEFAULT ''
		CHECK (char_length(sales_targets) <= 1000),
	product_terms TEXT NOT NULL DEFAULT ''
		CHECK (char_length(product_terms) <= 1500),
	sign_off_steps TEXT NOT NULL DEFAULT ''
		CHECK (char_length(sign_off_steps) <= 1000),
	updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_playbooks FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.company_playbooks;
CREATE POLICY tenant_isolation ON public.company_playbooks
	FOR ALL
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.company_playbooks TO stockroom_app;
REVOKE TRUNCATE, REFERENCES, TRIGGER ON TABLE public.company_playbooks
	FROM stockroom_app, PUBLIC, CURRENT_USER;
