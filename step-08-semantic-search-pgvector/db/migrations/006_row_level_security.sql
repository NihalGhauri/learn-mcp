-- Migration 006: Forced Row-Level Security (Lessons 19.8, 19.9, 19.10)
--
-- Runs AFTER migration 004 (which seeded 'demo-org' before RLS was turned on)
-- and migration 005 (which created the least-privilege connector role `stockroom_app`).
--
-- Key rules:
--   1. ENABLE + FORCE ROW LEVEL SECURITY on every business table so policies
--      apply to the table owner too — no role can skip them by accident.
--   2. Policy applies FOR ALL roles (not only `stockroom_app`), so owner scripts
--      (migrations, seed-company.ts) must also call set_config('app.tenant_id', $1, true).
--   3. current_setting('app.tenant_id', true) uses missing_ok = true, returning NULL
--      when no company is set. Both USING and WITH CHECK compare org_id to it, so
--      a missing setting FAILS CLOSED (0 rows visible, all writes refused).
--   4. TRUNCATE bypasses RLS in PostgreSQL, so revoke TRUNCATE from BOTH roles.

-- Supporting index for list_orders keyset cursor pagination (ORDER BY order_date DESC, order_id DESC).
CREATE INDEX IF NOT EXISTS orders_org_date_id_idx
	ON public.orders (org_id, order_date DESC, order_id DESC);

-- Enable & force RLS + tenant_isolation policy on every business table.
ALTER TABLE public.customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customers FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.customers;
CREATE POLICY tenant_isolation ON public.customers
	FOR ALL
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.categories FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.categories;
CREATE POLICY tenant_isolation ON public.categories
	FOR ALL
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.products FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.products;
CREATE POLICY tenant_isolation ON public.products
	FOR ALL
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.orders FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.orders;
CREATE POLICY tenant_isolation ON public.orders
	FOR ALL
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_items FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.order_items;
CREATE POLICY tenant_isolation ON public.order_items
	FOR ALL
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Lesson 19.10: RLS does not apply to TRUNCATE. Revoke TRUNCATE from BOTH
-- the connector role (`stockroom_app`) and the table owner (CURRENT_USER).
REVOKE TRUNCATE ON TABLE
	public.customers,
	public.categories,
	public.products,
	public.orders,
	public.order_items
FROM stockroom_app, PUBLIC, CURRENT_USER;
