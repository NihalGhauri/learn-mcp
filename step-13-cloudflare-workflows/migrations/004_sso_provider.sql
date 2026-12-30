-- Migration 004: Better Auth SSO provider table (Step 07)
-- Links a company's OIDC (or SAML) identity provider to its organizationId.
-- Staff who sign in through a linked provider are provisioned into that
-- organization with the "member" role by default.

CREATE TABLE IF NOT EXISTS "ssoProvider" (
	"id" TEXT NOT NULL PRIMARY KEY,
	"issuer" TEXT NOT NULL,
	"oidcConfig" TEXT,
	"samlConfig" TEXT,
	"userId" TEXT REFERENCES "user" ("id") ON DELETE CASCADE,
	"providerId" TEXT NOT NULL UNIQUE,
	"organizationId" TEXT REFERENCES "organization" ("id") ON DELETE CASCADE,
	"domain" TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS "ssoProvider_organizationId_idx" ON "ssoProvider" ("organizationId");
CREATE INDEX IF NOT EXISTS "ssoProvider_domain_idx" ON "ssoProvider" ("domain");
