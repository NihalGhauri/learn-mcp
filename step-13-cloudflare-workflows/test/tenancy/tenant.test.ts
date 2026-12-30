import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import authMigrationSql from "../../migrations/001_auth.sql?raw";
import tierMigrationSql from "../../migrations/002_tenant_tier.sql?raw";
import tenantsMigrationSql from "../../migrations/003_tenants_table.sql?raw";
import { createMcpServer } from "../../src/index.ts";
import {
	createTenantEnvelope,
	resolveTenantContext,
	type TenantContext,
	tenantKey,
	tenantObjectName,
} from "../../src/tenant.ts";

const TEST_BASE_URL = "http://localhost:8787";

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

async function callWithContext(
	ctx: TenantContext,
	method: string,
	params: Record<string, unknown> = {},
) {
	const handler = createMcpHandler(() => createMcpServer(ctx), { route: "/mcp" });
	const req = new Request(`${TEST_BASE_URL}/mcp`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			Host: "localhost:8787",
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
	});
	const res = await handler.fetch(req, {
		authInfo: {
			token: "test-token",
			clientId: ctx.clientId,
			scopes: ["openid"],
			extra: { ...ctx },
		},
	});
	const raw = await res.text();
	const contentType = res.headers.get("content-type") ?? "";
	const body = contentType.includes("text/event-stream")
		? (JSON.parse(
				raw
					.split(/\r?\n/)
					.find((l) => l.startsWith("data:"))!
					.slice(5)
					.trim(),
			) as Record<string, unknown>)
		: (JSON.parse(raw) as Record<string, unknown>);
	return body;
}

beforeAll(async () => {
	await applySql(authMigrationSql);
	try {
		await applySql(tierMigrationSql);
	} catch {
		// Ignore if another test file already added the `tier` column in this isolate.
	}
	await applySql(tenantsMigrationSql);
});

describe("Tenant helpers (tenantKey, tenantObjectName, TenantEnvelope)", () => {
	const ctx: TenantContext = {
		orgId: "org-acme-01",
		userId: "user-ada-01",
		role: "admin",
		tier: "shared",
		databaseBinding: "HYPERDRIVE",
		clientId: "https://claude.ai/oauth/client.json",
		requestId: "req-123",
	};

	it("builds tenant-scoped KV keys and rejects delimiter/traversal attacks", () => {
		expect(tenantKey(ctx, "settings")).toBe("org:org-acme-01:settings");
		expect(tenantKey(ctx, "cache", "limits")).toBe("org:org-acme-01:cache:limits");

		expect(() => tenantKey(ctx)).toThrow(/at least one key segment/i);
		expect(() => tenantKey(ctx, "settings:org-evil")).toThrow(/invalid characters/i);
		expect(() => tenantKey(ctx, "../other")).toThrow(/invalid characters/i);
		expect(() => tenantKey(ctx, "   ")).toThrow(/cannot be empty/i);
		expect(() => tenantKey({ orgId: "org:evil" }, "settings")).toThrow(/invalid characters/i);
	});

	it("builds per-user and company-scoped Durable Object names", () => {
		expect(tenantObjectName(ctx)).toBe("org:org-acme-01:user:user-ada-01");
		expect(tenantObjectName(ctx, "rate-limits")).toBe("org:org-acme-01:rate-limits");

		expect(() => tenantObjectName(ctx, "user:other")).toThrow(/invalid characters/i);
		expect(() => tenantObjectName({ orgId: "org-acme", userId: "a:b" })).toThrow(
			/invalid characters/i,
		);
	});

	it("creates a minimal TenantEnvelope for background work", () => {
		expect(createTenantEnvelope(ctx)).toEqual({
			orgId: "org-acme-01",
			userId: "user-ada-01",
			requestId: "req-123",
		});
	});
});

describe("Per-request tenant context resolution and negative security tests", () => {
	it("resolves live role and tier from D1 and ignores spoofed JWT role/tier claims", async () => {
		const orgId = `org-ent-${crypto.randomUUID().slice(0, 8)}`;
		const userId = `usr-${crypto.randomUUID().slice(0, 8)}`;
		const now = new Date().toISOString();

		await env.AUTH_DB.batch([
			env.AUTH_DB.prepare(
				'INSERT INTO "organization" ("id", "name", "slug", "createdAt", "tier") VALUES (?, ?, ?, ?, ?)',
			).bind(orgId, "Enterprise Retail", `ent-${orgId}`, now, "dedicated"),
			env.AUTH_DB.prepare(
				'INSERT INTO "tenants" ("orgId", "tier", "databaseBinding", "updatedAt") VALUES (?, ?, ?, ?)',
			).bind(orgId, "dedicated", "HYPERDRIVE_ENTERPRISE", now),
			env.AUTH_DB.prepare(
				'INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 1, ?, ?)',
			).bind(userId, "Dana", `${userId}@ent.example`, now, now),
			env.AUTH_DB.prepare(
				'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
			).bind(crypto.randomUUID(), orgId, userId, "member", now),
		]);

		const resolved = await resolveTenantContext(
			env.AUTH_DB,
			{
				sub: userId,
				org_id: orgId,
				azp: "https://claude.ai/oauth/client.json",
				// Spoofed claims inside token MUST be ignored.
				role: "owner",
				tier: "shared",
			},
			"req-tier-1",
		);

		expect(resolved.ok).toBe(true);
		if (resolved.ok) {
			expect(resolved.ctx).toEqual({
				orgId,
				userId,
				role: "member",
				tier: "dedicated",
				databaseBinding: "HYPERDRIVE_ENTERPRISE",
				clientId: "https://claude.ai/oauth/client.json",
				requestId: "req-tier-1",
			});
		}
	});

	it("NEGATIVE TEST: rejects a removed member's still-valid token on the very next call", async () => {
		const orgId = `org-rem-${crypto.randomUUID().slice(0, 8)}`;
		const userId = `usr-${crypto.randomUUID().slice(0, 8)}`;
		const memberId = crypto.randomUUID();
		const now = new Date().toISOString();

		await env.AUTH_DB.batch([
			env.AUTH_DB.prepare(
				'INSERT INTO "organization" ("id", "name", "slug", "createdAt", "tier") VALUES (?, ?, ?, ?, ?)',
			).bind(orgId, "Shared Co", `shared-${orgId}`, now, "shared"),
			env.AUTH_DB.prepare(
				'INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 1, ?, ?)',
			).bind(userId, "Sam", `${userId}@shared.example`, now, now),
			env.AUTH_DB.prepare(
				'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
			).bind(memberId, orgId, userId, "member", now),
		]);

		const claims = { sub: userId, org_id: orgId, azp: "https://claude.ai/oauth/client.json" };

		// Before removal: allowed.
		const before = await resolveTenantContext(env.AUTH_DB, claims);
		expect(before.ok).toBe(true);

		// Remove user from the company (token is still unexpired).
		await env.AUTH_DB.prepare('DELETE FROM "member" WHERE "id" = ?').bind(memberId).run();

		// Next request with the exact same token claims: denied with 403.
		const after = await resolveTenantContext(env.AUTH_DB, claims);
		expect(after.ok).toBe(false);
		if (!after.ok) {
			expect(after.status).toBe(403);
			expect(after.message).toMatch(/no longer a member/i);
		}
	});

	it("NEGATIVE TEST: denies a demoted admin calling an admin tool on the next request", async () => {
		const orgId = `org-dem-${crypto.randomUUID().slice(0, 8)}`;
		const userId = `usr-${crypto.randomUUID().slice(0, 8)}`;
		const memberId = crypto.randomUUID();
		const now = new Date().toISOString();

		await env.AUTH_DB.batch([
			env.AUTH_DB.prepare(
				'INSERT INTO "organization" ("id", "name", "slug", "createdAt", "tier") VALUES (?, ?, ?, ?, ?)',
			).bind(orgId, "Demote Co", `demote-${orgId}`, now, "shared"),
			env.AUTH_DB.prepare(
				'INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 1, ?, ?)',
			).bind(userId, "Morgan", `${userId}@demote.example`, now, now),
			env.AUTH_DB.prepare(
				'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
			).bind(memberId, orgId, userId, "admin", now),
		]);

		// Demote admin -> member in D1.
		await env.AUTH_DB.prepare('UPDATE "member" SET "role" = ? WHERE "id" = ?')
			.bind("member", memberId)
			.run();

		// Resolve context with a token that still carries a spoofed "admin" claim.
		const resolved = await resolveTenantContext(env.AUTH_DB, {
			sub: userId,
			org_id: orgId,
			role: "admin",
		});
		expect(resolved.ok).toBe(true);
		if (!resolved.ok) {
			return;
		}
		expect(resolved.ctx.role).toBe("member");

		// Calling list_company_members with the refreshed context must fail with 403.
		const callRes = (await callWithContext(resolved.ctx, "tools/call", {
			name: "list_company_members",
			arguments: {},
		})) as { result?: { isError?: boolean; content?: Array<{ text: string }> } };

		expect(callRes.result?.isError).toBe(true);
		expect(callRes.result?.content?.[0]?.text).toContain("403");
	});

	it("NEGATIVE TEST: rejects any tool argument naming org_id, orgId, user_id, or userId", async () => {
		const ctx: TenantContext = {
			orgId: "org-a",
			userId: "user-a",
			role: "admin",
			tier: "shared",
			databaseBinding: "HYPERDRIVE",
			clientId: "https://claude.ai/oauth/client.json",
			requestId: "req-neg-3",
		};

		const listed = (await callWithContext(ctx, "tools/list")) as {
			result: {
				tools: Array<{ name: string; inputSchema?: { properties?: Record<string, unknown> } }>;
			};
		};
		const tools = listed.result.tools;
		// 24 tools from Step 12 + start_sales_report, get_report_status, approve_report from Step 13.
		expect(tools.length).toBe(27);

		for (const tool of tools) {
			const props = Object.keys(tool.inputSchema?.properties ?? {});
			expect(props).not.toContain("org_id");
			expect(props).not.toContain("orgId");
			expect(props).not.toContain("user_id");
			expect(props).not.toContain("userId");
		}

		// Actually invoke list_orders, list_company_members, and create_order with org_id targeting another company.
		const attempts = [
			{ name: "list_orders", arguments: { org_id: "org-other" } },
			{ name: "show_order_form", arguments: { org_id: "org-other" } },
			{ name: "search_sales_policy", arguments: { question: "discount limit?", org_id: "org-other" } },
			{ name: "find_products", arguments: { query: "barcode scanner", org_id: "org-other" } },
			{
				name: "add_policy_document",
				arguments: {
					documentId: "discounts.md",
					content: "# Discounts\n\n1. Up to 10 percent.",
					org_id: "org-other",
				},
			},
			{ name: "list_company_members", arguments: { orgId: "org-other" } },
			{
				name: "create_order",
				arguments: {
					org_id: "org-other",
					customer_id: "C-101",
					items: [{ product_id: "SKU-101", quantity: 1 }],
				},
			},
			{ name: "start_sales_report", arguments: { year: 2026, org_id: "org-other" } },
			{ name: "get_report_status", arguments: { report_id: "RPT-2026-test", org_id: "org-other" } },
			{ name: "approve_report", arguments: { report_id: "RPT-2026-test", org_id: "org-other" } },
		];

		for (const attempt of attempts) {
			const res = (await callWithContext(ctx, "tools/call", attempt)) as {
				error?: unknown;
				result?: { isError?: boolean };
			};
			expect(Boolean(res.error) || res.result?.isError === true).toBe(true);
		}
	});
});
