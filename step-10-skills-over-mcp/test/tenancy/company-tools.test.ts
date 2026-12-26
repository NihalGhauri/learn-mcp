import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import authMigrationSql from "../../migrations/001_auth.sql?raw";
import tierMigrationSql from "../../migrations/002_tenant_tier.sql?raw";
import tenantsMigrationSql from "../../migrations/003_tenants_table.sql?raw";
import ssoMigrationSql from "../../migrations/004_sso_provider.sql?raw";
import { createAuth } from "../../src/auth.ts";
import {
	acceptInvitationForSession,
	CompanyToolError,
	inviteMember,
	listMyCompanies,
	removeMember,
	type SettingsKvLike,
	updateCompanySettings,
	UpdateCompanySettingsInput,
	upsertCompanySettingsInDb,
} from "../../src/company-tools.ts";
import { resolveTenantContext, type TenantContext, tenantKey } from "../../src/tenant.ts";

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

function makeKv(): SettingsKvLike & { store: Map<string, string> } {
	const store = new Map<string, string>();
	return {
		store,
		async get(key: string, type: "json") {
			if (type !== "json") return null;
			const raw = store.get(key);
			return raw ? JSON.parse(raw) : null;
		},
		async put(key: string, value: string) {
			store.set(key, value);
		},
		async delete(key: string) {
			store.delete(key);
		},
	};
}

function makeAuth() {
	return createAuth({
		AUTH_DB: env.AUTH_DB,
		BETTER_AUTH_SECRET: "test-secret-for-unit-tests-at-least-32-chars",
		BETTER_AUTH_URL: "http://localhost:8787",
	});
}

async function seedOrgAndUser(opts: {
	orgId: string;
	orgName: string;
	userId: string;
	email: string;
	role: "admin" | "member";
	emailVerified?: boolean;
}) {
	const now = new Date().toISOString();
	await env.AUTH_DB.batch([
		env.AUTH_DB.prepare(
			'INSERT OR IGNORE INTO "organization" ("id", "name", "slug", "createdAt", "tier") VALUES (?, ?, ?, ?, ?)',
		).bind(opts.orgId, opts.orgName, `slug-${opts.orgId}`, now, "shared"),
		env.AUTH_DB.prepare(
			'INSERT OR IGNORE INTO "tenants" ("orgId", "tier", "databaseBinding", "updatedAt") VALUES (?, ?, ?, ?)',
		).bind(opts.orgId, "shared", "HYPERDRIVE", now),
		env.AUTH_DB.prepare(
			'INSERT OR IGNORE INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?, ?)',
		).bind(
			opts.userId,
			opts.email.split("@")[0] ?? "User",
			opts.email,
			opts.emailVerified ? 1 : 0,
			now,
			now,
		),
		env.AUTH_DB.prepare(
			'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
		).bind(crypto.randomUUID(), opts.orgId, opts.userId, opts.role, now),
	]);
}

async function createSessionCookie(
	email: string,
	password: string,
	name: string,
	verified: boolean,
) {
	const auth = makeAuth();
	const signup = await auth.handler(
		new Request("http://localhost:8787/api/auth/sign-up/email", {
			method: "POST",
			headers: { "Content-Type": "application/json", Origin: "http://localhost:8787" },
			body: JSON.stringify({ name, email, password }),
		}),
	);
	expect(signup.status).toBe(200);
	const body = (await signup.json()) as { user: { id: string } };
	if (verified) {
		await env.AUTH_DB.prepare('UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?')
			.bind(body.user.id)
			.run();
	}
	const cookie = signup.headers.get("set-cookie") ?? "";
	return { userId: body.user.id, cookie: cookie.split(";")[0] ?? "" };
}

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

describe("list_my_companies", () => {
	it("lists only the signed-in user's companies and tells them to reconnect", async () => {
		const userId = `u-${crypto.randomUUID().slice(0, 8)}`;
		const org1 = `o1-${crypto.randomUUID().slice(0, 8)}`;
		const org2 = `o2-${crypto.randomUUID().slice(0, 8)}`;
		await seedOrgAndUser({
			orgId: org1,
			orgName: "First Co",
			userId,
			email: `${userId}@example.com`,
			role: "admin",
		});
		await seedOrgAndUser({
			orgId: org2,
			orgName: "Second Co",
			userId,
			email: `${userId}@example.com`,
			role: "member",
		});

		const result = await listMyCompanies(env.AUTH_DB, { userId, orgId: org1 });
		expect(result.companies).toHaveLength(2);
		expect(result.companies.find((c) => c.organizationId === org1)?.isActive).toBe(true);
		expect(result.companies.find((c) => c.organizationId === org2)?.isActive).toBe(false);
		expect(result.note).toMatch(/reconnect/i);
	});
});

describe("company settings validation, RBAC, and KV cache key", () => {
	it("validates currency, fiscal_year_start_month, and forbids org_id", () => {
		expect(UpdateCompanySettingsInput.safeParse({ currency: "pkr" }).success).toBe(true);
		expect(UpdateCompanySettingsInput.safeParse({ currency: "US" }).success).toBe(false);
		expect(UpdateCompanySettingsInput.safeParse({ fiscal_year_start_month: 13 }).success).toBe(
			false,
		);
		expect(UpdateCompanySettingsInput.safeParse({}).success).toBe(false);
		expect(
			UpdateCompanySettingsInput.safeParse({ currency: "USD", org_id: "org-evil" }).success,
		).toBe(false);
	});

	it("returns 403 when a member calls update_company_settings", async () => {
		const memberCtx: TenantContext = {
			orgId: "org-set-1",
			userId: "user-mem",
			role: "member",
			tier: "shared",
			databaseBinding: "HYPERDRIVE",
			clientId: "https://claude.ai/oauth/client.json",
			requestId: "req-set-1",
		};
		await expect(
			updateCompanySettings(memberCtx, {}, makeKv(), { currency: "PKR" }),
		).rejects.toMatchObject({ status: 403 });
	});

	it("upserts settings with org_id and keeps tenantKey isolated", async () => {
		const sqlSeen: Array<string> = [];
		const mockClient = {
			async query<T>(sql: string) {
				sqlSeen.push(sql);
				return {
					rows: [
						{ currency: "PKR", fiscal_year_start_month: 7, sales_threshold: "5000.00" },
					] as Array<T>,
				};
			},
		};
		const updated = await upsertCompanySettingsInDb(mockClient, "org-set-2", {
			currency: "PKR",
			fiscal_year_start_month: 7,
			sales_threshold: 5000,
		});
		expect(updated).toEqual({
			currency: "PKR",
			fiscal_year_start_month: 7,
			sales_threshold: 5000,
		});
		expect(sqlSeen.every((s) => s.includes("org_id"))).toBe(true);
		expect(tenantKey({ orgId: "org-set-2" }, "settings")).toBe("org:org-set-2:settings");
	});
});

describe("invite_member, verified-email accept, and remove_member", () => {
	it("denies member role on invite_member and remove_member with 403", async () => {
		const auth = makeAuth();
		const memberCtx: TenantContext = {
			orgId: "org-mem-1",
			userId: "user-mem-1",
			role: "member",
			tier: "shared",
			databaseBinding: "HYPERDRIVE",
			clientId: "https://claude.ai/oauth/client.json",
			requestId: "req-mem-1",
		};
		await expect(
			inviteMember(auth, env.AUTH_DB, memberCtx, "http://localhost:8787", {
				email: "new@example.com",
				role: "member",
			}),
		).rejects.toMatchObject({ status: 403 });
		await expect(
			removeMember(auth, env.AUTH_DB, memberCtx, { member_email: "other@example.com" }),
		).rejects.toMatchObject({ status: 403 });
	});

	it("accepts an invitation ONLY for a signed-in user whose verified email matches, then revokes on remove_member", async () => {
		const auth = makeAuth();
		const orgId = `org-inv-${crypto.randomUUID().slice(0, 8)}`;
		const adminId = `adm-${crypto.randomUUID().slice(0, 8)}`;
		await seedOrgAndUser({
			orgId,
			orgName: "Invite Co",
			userId: adminId,
			email: `${adminId}@invite.example`,
			role: "admin",
			emailVerified: true,
		});

		const adminCtx: TenantContext = {
			orgId,
			userId: adminId,
			role: "admin",
			tier: "shared",
			databaseBinding: "HYPERDRIVE",
			clientId: "https://claude.ai/oauth/client.json",
			requestId: "req-inv-1",
		};

		const inviteeEmail = `new-${crypto.randomUUID().slice(0, 8)}@invite.example`;
		const created = await inviteMember(auth, env.AUTH_DB, adminCtx, "http://localhost:8787", {
			email: inviteeEmail,
			role: "member",
		});
		expect(created.acceptUrl).toContain(`/accept-invitation?id=${created.invitationId}`);
		expect(created.note).toMatch(/no email/i);

		// 1. Signed-out request -> 401
		await expect(
			acceptInvitationForSession(auth, env.AUTH_DB, new Headers(), created.invitationId),
		).rejects.toMatchObject({ status: 401 });

		// 2. Mismatched email -> uniform 404 (prevents invitation ID/state enumeration, Lesson 19.10)
		const wrongUser = await createSessionCookie(
			`wrong-${crypto.randomUUID().slice(0, 8)}@invite.example`,
			"StrongPass123!",
			"Wrong User",
			true,
		);
		await expect(
			acceptInvitationForSession(
				auth,
				env.AUTH_DB,
				new Headers({ Cookie: wrongUser.cookie }),
				created.invitationId,
			),
		).rejects.toMatchObject({ status: 404 });

		// 3. Matching email but NOT verified -> 403
		const invitee = await createSessionCookie(inviteeEmail, "StrongPass123!", "Invitee", false);
		await expect(
			acceptInvitationForSession(
				auth,
				env.AUTH_DB,
				new Headers({ Cookie: invitee.cookie }),
				created.invitationId,
			),
		).rejects.toThrow(CompanyToolError);

		// 4. Mark email verified -> accepted!
		await env.AUTH_DB.prepare('UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?')
			.bind(invitee.userId)
			.run();
		const accepted = await acceptInvitationForSession(
			auth,
			env.AUTH_DB,
			new Headers({ Cookie: invitee.cookie }),
			created.invitationId,
		);
		expect(accepted).toEqual({ organizationId: orgId, role: "member", status: "accepted" });

		// 5. Invitee can now resolve tenant context for orgId.
		const beforeRemove = await resolveTenantContext(env.AUTH_DB, {
			sub: invitee.userId,
			org_id: orgId,
		});
		expect(beforeRemove.ok).toBe(true);

		// 6. Admin removes invitee -> next request immediately returns 403.
		const removed = await removeMember(auth, env.AUTH_DB, adminCtx, {
			member_email: inviteeEmail,
		});
		expect(removed.removedEmail).toBe(inviteeEmail);

		const afterRemove = await resolveTenantContext(env.AUTH_DB, {
			sub: invitee.userId,
			org_id: orgId,
		});
		expect(afterRemove.ok).toBe(false);
		if (!afterRemove.ok) {
			expect(afterRemove.status).toBe(403);
		}
	});
});
