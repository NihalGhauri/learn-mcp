import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import authMigrationSql from "../../migrations/001_auth.sql?raw";
import tierMigrationSql from "../../migrations/002_tenant_tier.sql?raw";
import tenantsMigrationSql from "../../migrations/003_tenants_table.sql?raw";
import ssoMigrationSql from "../../migrations/004_sso_provider.sql?raw";
import { createAuth } from "../../src/auth.ts";
import { listMyCompanies } from "../../src/company-tools.ts";
import { resolveTenantContext } from "../../src/tenant.ts";

async function applySql(sql: string) {
	const statements = sql
		.split(/\r?\n/)
		.filter((line) => !line.trim().startsWith("--"))
		.join("\n")
		.split(";")
		.map((s) => s.trim())
		.filter((s) => s.length > 0);
	for (const statement of statements) {
		await env.AUTH_DB.prepare(statement).run();
	}
}

function makeAuth(trustedIdpOrigins?: string) {
	return createAuth({
		AUTH_DB: env.AUTH_DB,
		BETTER_AUTH_SECRET: "test-secret-for-unit-tests-at-least-32-chars",
		BETTER_AUTH_URL: "http://localhost:8787",
		SSO_TRUSTED_IDP_ORIGINS: trustedIdpOrigins,
	});
}

afterEach(() => {
	vi.restoreAllMocks();
});

beforeAll(async () => {
	await applySql(authMigrationSql);
	try {
		await applySql(tierMigrationSql);
	} catch {
		// Already applied in this isolate.
	}
	await applySql(tenantsMigrationSql);
	await applySql(ssoMigrationSql);
});

describe("Per-company OIDC SSO linked to an organization (@better-auth/sso)", () => {
	it("registers an OIDC provider linked to an organizationId only for its admin and keeps member provisioning least-privilege", async () => {
		const untrustedAuth = makeAuth();
		const auth = makeAuth("https://idp.acme-sso.example");
		const orgId = `org-sso-${crypto.randomUUID().slice(0, 8)}`;
		const email = `sso-admin-${crypto.randomUUID().slice(0, 8)}@acme-sso.example`;

		const signup = await auth.handler(
			new Request("http://localhost:8787/api/auth/sign-up/email", {
				method: "POST",
				headers: { "Content-Type": "application/json", Origin: "http://localhost:8787" },
				body: JSON.stringify({ name: "SSO Admin", email, password: "StrongPassword123!" }),
			}),
		);
		expect(signup.status).toBe(200);
		const body = (await signup.json()) as { user: { id: string } };
		const adminCookie = (signup.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

		const now = new Date().toISOString();
		await env.AUTH_DB.batch([
			env.AUTH_DB.prepare(
				'INSERT INTO "organization" ("id", "name", "slug", "createdAt", "tier") VALUES (?, ?, ?, ?, ?)',
			).bind(orgId, "Acme Enterprise", `acme-sso-${orgId}`, now, "dedicated"),
			env.AUTH_DB.prepare(
				'INSERT INTO "tenants" ("orgId", "tier", "databaseBinding", "updatedAt") VALUES (?, ?, ?, ?)',
			).bind(orgId, "dedicated", "HYPERDRIVE_ENTERPRISE", now),
			env.AUTH_DB.prepare(
				'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
			).bind(crypto.randomUUID(), orgId, body.user.id, "admin", now),
		]);

		// Untrusted IdP discovery origin MUST be refused (SSRF protection).
		const providerId = `acme-oidc-${crypto.randomUUID().slice(0, 8)}`;
		const registerPayload = JSON.stringify({
			providerId,
			issuer: "https://idp.acme-sso.example",
			domain: "acme-sso.example",
			organizationId: orgId,
			oidcConfig: {
				clientId: "acme-client-id",
				clientSecret: "acme-client-secret-placeholder",
				authorizationEndpoint: "https://idp.acme-sso.example/authorize",
				tokenEndpoint: "https://idp.acme-sso.example/token",
				jwksEndpoint: "https://idp.acme-sso.example/.well-known/jwks.json",
				discoveryEndpoint: "https://idp.acme-sso.example/.well-known/openid-configuration",
				scopes: ["openid", "email", "profile"],
				pkce: true,
			},
		});

		const untrustedRes = await untrustedAuth.handler(
			new Request("http://localhost:8787/api/auth/sso/register", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: "http://localhost:8787",
					Cookie: adminCookie,
				},
				body: registerPayload,
			}),
		);
		expect(untrustedRes.status).toBe(400);
		expect(await untrustedRes.text()).toContain("discovery_untrusted_origin");

		// Mock OIDC discovery response so unit tests need no external IdP.
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(
				JSON.stringify({
					issuer: "https://idp.acme-sso.example",
					authorization_endpoint: "https://idp.acme-sso.example/authorize",
					token_endpoint: "https://idp.acme-sso.example/token",
					jwks_uri: "https://idp.acme-sso.example/.well-known/jwks.json",
					userinfo_endpoint: "https://idp.acme-sso.example/userinfo",
					response_types_supported: ["code"],
					id_token_signing_alg_values_supported: ["RS256"],
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			),
		);

		// Trusted IdP origin succeeds and links providerId -> organizationId.
		const regRes = await auth.handler(
			new Request("http://localhost:8787/api/auth/sso/register", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: "http://localhost:8787",
					Cookie: adminCookie,
				},
				body: registerPayload,
			}),
		);

		const regText = await regRes.text();
		expect(regRes.status, regText).toBe(200);
		const regData = JSON.parse(regText) as {
			providerId: string;
			organizationId: string;
			redirectURI: string;
		};
		expect(regData.providerId).toBe(providerId);
		expect(regData.organizationId).toBe(orgId);
		expect(regData.redirectURI).toContain(`/api/auth/sso/callback/${providerId}`);

		// Confirm persisted row in D1 ssoProvider links to the exact organizationId.
		const saved = await env.AUTH_DB.prepare(
			'SELECT "providerId", "organizationId", "domain" FROM "ssoProvider" WHERE "providerId" = ?',
		)
			.bind(providerId)
			.first<{ providerId: string; organizationId: string; domain: string }>();
		expect(saved).toEqual({
			providerId,
			organizationId: orgId,
			domain: "acme-sso.example",
		});

		// Confirm a non-member cannot register an SSO provider for another company's orgId.
		const outsiderEmail = `outsider-${crypto.randomUUID().slice(0, 8)}@evil.example`;
		const outsiderSignup = await auth.handler(
			new Request("http://localhost:8787/api/auth/sign-up/email", {
				method: "POST",
				headers: { "Content-Type": "application/json", Origin: "http://localhost:8787" },
				body: JSON.stringify({
					name: "Outsider",
					email: outsiderEmail,
					password: "StrongPassword123!",
				}),
			}),
		);
		const outsiderCookie = (outsiderSignup.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
		const hijacked = await auth.handler(
			new Request("http://localhost:8787/api/auth/sso/register", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: "http://localhost:8787",
					Cookie: outsiderCookie,
				},
				body: JSON.stringify({
					providerId: `evil-${crypto.randomUUID().slice(0, 8)}`,
					issuer: "https://idp.evil.example",
					domain: "evil.example",
					organizationId: orgId,
					oidcConfig: {
						clientId: "evil-id",
						clientSecret: "evil-secret",
						authorizationEndpoint: "https://idp.evil.example/authorize",
						tokenEndpoint: "https://idp.evil.example/token",
						jwksEndpoint: "https://idp.evil.example/.well-known/jwks.json",
						discoveryEndpoint: "https://idp.evil.example/.well-known/openid-configuration",
						scopes: ["openid", "email", "profile"],
						pkce: true,
					},
				}),
			}),
		);
		expect(hijacked.status).toBeGreaterThanOrEqual(400);
	});

	it("keeps a user belonging to two companies strictly scoped to the token's org_id", async () => {
		const userId = `dual-${crypto.randomUUID().slice(0, 8)}`;
		const orgA = `org-a-${crypto.randomUUID().slice(0, 8)}`;
		const orgB = `org-b-${crypto.randomUUID().slice(0, 8)}`;
		const now = new Date().toISOString();

		await env.AUTH_DB.batch([
			env.AUTH_DB.prepare(
				'INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 1, ?, ?)',
			).bind(userId, "Dual User", `${userId}@example.com`, now, now),
			env.AUTH_DB.prepare(
				'INSERT INTO "organization" ("id", "name", "slug", "createdAt", "tier") VALUES (?, ?, ?, ?, ?)',
			).bind(orgA, "Personal Workspace", `pers-${orgA}`, now, "shared"),
			env.AUTH_DB.prepare(
				'INSERT INTO "organization" ("id", "name", "slug", "createdAt", "tier") VALUES (?, ?, ?, ?, ?)',
			).bind(orgB, "Acme SSO Org", `acme-${orgB}`, now, "dedicated"),
			env.AUTH_DB.prepare(
				'INSERT INTO "tenants" ("orgId", "tier", "databaseBinding", "updatedAt") VALUES (?, ?, ?, ?)',
			).bind(orgA, "shared", "HYPERDRIVE", now),
			env.AUTH_DB.prepare(
				'INSERT INTO "tenants" ("orgId", "tier", "databaseBinding", "updatedAt") VALUES (?, ?, ?, ?)',
			).bind(orgB, "dedicated", "HYPERDRIVE_ENTERPRISE", now),
			env.AUTH_DB.prepare(
				'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
			).bind(crypto.randomUUID(), orgA, userId, "admin", now),
			env.AUTH_DB.prepare(
				'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
			).bind(crypto.randomUUID(), orgB, userId, "member", now),
		]);

		// Token issued for orgB (SSO company) -> role=member, tier=dedicated.
		const ctxB = await resolveTenantContext(env.AUTH_DB, { sub: userId, org_id: orgB });
		expect(ctxB.ok).toBe(true);
		if (ctxB.ok) {
			expect(ctxB.ctx.orgId).toBe(orgB);
			expect(ctxB.ctx.role).toBe("member");
			expect(ctxB.ctx.tier).toBe("dedicated");
			expect(ctxB.ctx.databaseBinding).toBe("HYPERDRIVE_ENTERPRISE");

			const companies = await listMyCompanies(env.AUTH_DB, ctxB.ctx);
			expect(companies.companies).toHaveLength(2);
			expect(companies.companies.find((c) => c.organizationId === orgB)?.isActive).toBe(true);
			expect(companies.companies.find((c) => c.organizationId === orgA)?.isActive).toBe(false);
		}
	});
});
