-- Migration 002: Add isolation tier column to organizations (tenants)
-- Defaults every company to "shared" (shared Neon tables + forced RLS).
-- Enterprise retailers requiring their own Neon database are set to "dedicated".

ALTER TABLE "organization"
	ADD COLUMN "tier" TEXT NOT NULL DEFAULT 'shared'
	CHECK ("tier" IN ('shared', 'dedicated'));
