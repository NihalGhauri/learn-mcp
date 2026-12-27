-- Migration 005: Least-privilege connector role for the MCP Worker
--
-- Why created in SQL (NOT in the Neon Console or API):
--   Roles created in the Neon Console or API automatically join `neon_superuser`,
--   which carries BYPASSRLS and silently skips every row-level security policy.
--   Creating the role in SQL gives it no superuser membership and NOBYPASSRLS.
--
-- Two roles in this bootcamp:
--   1. Owner role (`neondb_owner`): runs migrations and seed scripts only.
--   2. Connector role (`stockroom_app`): used by the Cloudflare Worker via Hyperdrive.
--      Can SELECT/INSERT/UPDATE/DELETE business rows only — no DDL, no TRUNCATE,
--      no schema_migrations, no staging schema, and NO BYPASSRLS.
--
-- Password policy:
--   Set the password out-of-band in the Neon SQL Editor or psql (never commit a
--   password in a migration file or share it in chat):
--     ALTER ROLE stockroom_app WITH PASSWORD '<strong-random-password>';

DO $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
		CREATE ROLE stockroom_app
			LOGIN
			NOSUPERUSER
			NOCREATEDB
			NOCREATEROLE
			NOREPLICATION
			NOBYPASSRLS;
	ELSE
		ALTER ROLE stockroom_app
			LOGIN
			NOSUPERUSER
			NOCREATEDB
			NOCREATEROLE
			NOREPLICATION
			NOBYPASSRLS;
	END IF;
END
$$;

-- Allow the connector role to resolve objects in `public`, but never create objects there.
GRANT USAGE ON SCHEMA public TO stockroom_app;
REVOKE CREATE ON SCHEMA public FROM stockroom_app;

-- Keep internal migration tracking and un-scoped staging tables completely off-limits.
REVOKE ALL ON TABLE public.schema_migrations FROM stockroom_app;
REVOKE ALL ON SCHEMA staging FROM stockroom_app;

-- Least-privilege DML only on the 3NF business tables (no DDL, no TRUNCATE).
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
	public.customers,
	public.categories,
	public.products,
	public.orders,
	public.order_items
TO stockroom_app;

REVOKE TRUNCATE, REFERENCES, TRIGGER ON TABLE
	public.customers,
	public.categories,
	public.products,
	public.orders,
	public.order_items
FROM stockroom_app, PUBLIC;
