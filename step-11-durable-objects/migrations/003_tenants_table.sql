-- Migration 003: Tenant registry table (Step 07)
-- Maps each company (org_id) to its isolation tier and Hyperdrive binding name.
-- Tool code never reads this table or branches on tier; only the tenant router does.

CREATE TABLE IF NOT EXISTS "tenants" (
	"orgId" TEXT PRIMARY KEY REFERENCES "organization" ("id") ON DELETE CASCADE,
	"tier" TEXT NOT NULL DEFAULT 'shared' CHECK ("tier" IN ('shared', 'dedicated')),
	"databaseBinding" TEXT NOT NULL DEFAULT 'HYPERDRIVE'
		CHECK ("databaseBinding" IN ('HYPERDRIVE', 'HYPERDRIVE_ENTERPRISE')),
	"updatedAt" TEXT NOT NULL
);

-- Keep tier and databaseBinding consistent for every existing organization.
INSERT OR IGNORE INTO "tenants" ("orgId", "tier", "databaseBinding", "updatedAt")
SELECT
	"id",
	"tier",
	CASE WHEN "tier" = 'dedicated' THEN 'HYPERDRIVE_ENTERPRISE' ELSE 'HYPERDRIVE' END,
	"createdAt"
FROM "organization";
