import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import authMigrationSql from "../../migrations/001_auth.sql?raw";
import tierMigrationSql from "../../migrations/002_tenant_tier.sql?raw";
import tenantsMigrationSql from "../../migrations/003_tenants_table.sql?raw";
import ssoMigrationSql from "../../migrations/004_sso_provider.sql?raw";
import { assertQueryHasOrgIdFilter } from "../../scripts/check-queries.ts";
import { createAuth } from "../../src/auth.ts";
import {
	getCompanySettings,
	listMyCompanies,
	removeMember,
	type SettingsKvLike,
	updateCompanySettings,
} from "../../src/company-tools.ts";
import { createMcpServer } from "../../src/index.ts";
import {
	createOrder,
	getSalesSummary,
	listOrders,
	OrderValidationError,
	runBusinessQuestion,
} from "../../src/sales-queries.ts";
import { resolveTenantContext, type TenantContext, tenantKey } from "../../src/tenant.ts";
import { resolveTenantConnectionString } from "../../src/tenant-router.ts";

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

interface FakeRow {
	org_id: string;
	order_id: string;
	order_date: string;
	status: string;
	customer_id: string;
	customer_name: string;
	product_id: string;
	item_count: number;
	order_total: string;
	currency: string;
	fiscal_year_start_month: number;
	sales_threshold: string;
}

/**
 * In-memory RLS-enforcing Postgres simulator for running the full cross-tenant
 * matrix inside `npm test` (no live credentials required). Enforces:
 *   - transaction-local `set_config('app.tenant_id', $1, true)`
 *   - fail-closed reads when `app.tenant_id` is unset (returns 0 rows)
 *   - strict filtering to `row.org_id === activeTenant` even when SQL has no WHERE clause
 */
function makeRlsDb(initialRows: Array<FakeRow>) {
	const rows = [...initialRows];
	let activeTenant: string | null = null;

	return {
		rows,
		async query<T = Record<string, unknown>>(sql: string, params: Array<unknown> = []) {
			const normalized = sql.replaceAll(/\s+/g, " ").trim();
			if (normalized === "BEGIN" || normalized === "COMMIT" || normalized === "ROLLBACK") {
				if (normalized === "COMMIT" || normalized === "ROLLBACK") {
					activeTenant = null;
				}
				return { rows: [] as Array<T>, rowCount: 0 };
			}
			if (normalized.includes("set_config('app.tenant_id'")) {
				activeTenant = typeof params[0] === "string" ? params[0] : null;
				return { rows: [{ set_config: activeTenant ?? "" }] as Array<T>, rowCount: 1 };
			}

			// Fail closed when app.tenant_id is not set (mirrors FORCE RLS + missing_ok=true).
			const visible = activeTenant ? rows.filter((r) => r.org_id === activeTenant) : [];

			if (normalized.includes("FROM public.customers")) {
				const cid = String(params[1] ?? "");
				const match = visible.filter((r) => r.customer_id === cid);
				return {
					rows: match.map((r) => ({
						customer_id: r.customer_id,
						name: r.customer_name,
					})) as Array<T>,
					rowCount: match.length,
				};
			}
			if (normalized.includes("FROM public.products")) {
				const pids = Array.isArray(params[1]) ? (params[1] as Array<string>) : [];
				const match = visible.filter((r) => pids.includes(r.product_id));
				return {
					rows: match.map((r) => ({
						product_id: r.product_id,
						sku: r.product_id,
						name: `Product ${r.product_id}`,
						catalog_price: "100.00",
					})) as Array<T>,
					rowCount: match.length,
				};
			}
			if (normalized.includes("FROM public.company_settings")) {
				return {
					rows: visible.slice(0, 1).map((r) => ({
						currency: r.currency,
						fiscal_year_start_month: r.fiscal_year_start_month,
						sales_threshold: r.sales_threshold,
					})) as Array<T>,
					rowCount: Math.min(visible.length, 1),
				};
			}
			if (normalized.includes("FROM public.orders")) {
				// Even if a query has NO WHERE org_id clause, RLS still restricts to `visible`.
				const filtered =
					params.length >= 2 && normalized.includes("o.customer_id =")
						? visible.filter((r) => r.customer_id === String(params[1]))
						: visible;
				return {
					rows: filtered.map((r) => ({
						org_id: r.org_id,
						order_id: r.order_id,
						order_date: r.order_date,
						status: r.status,
						customer_id: r.customer_id,
						customer_name: r.customer_name,
						item_count: r.item_count,
						order_total: r.order_total,
					})) as Array<T>,
					rowCount: filtered.length,
				};
			}
			return { rows: visible as unknown as Array<T>, rowCount: visible.length };
		},
	};
}

async function callMcp(ctx: TenantContext, method: string, params: Record<string, unknown> = {}) {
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
	return contentType.includes("text/event-stream")
		? (JSON.parse(
				raw
					.split(/\r?\n/)
					.find((l) => l.startsWith("data:"))!
					.slice(5)
					.trim(),
			) as Record<string, unknown>)
		: (JSON.parse(raw) as Record<string, unknown>);
}

function makeAuth() {
	return createAuth({
		AUTH_DB: env.AUTH_DB,
		BETTER_AUTH_SECRET: "test-secret-for-unit-tests-at-least-32-chars",
		BETTER_AUTH_URL: TEST_BASE_URL,
	});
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

describe("Cross-tenant isolation suite (shared Company A vs dedicated Company B)", () => {
	const orgA = "org-shared-a";
	const orgB = "org-enterprise-b";
	const orgC = "org-shared-c";

	const sharedDb = makeRlsDb([
		{
			org_id: orgA,
			order_id: "ORD-A-1001",
			order_date: "2026-12-01",
			status: "paid",
			customer_id: "C-A-1",
			customer_name: "Alpha Distributor",
			product_id: "SKU-A-1",
			item_count: 2,
			order_total: "200.00",
			currency: "USD",
			fiscal_year_start_month: 1,
			sales_threshold: "1000.00",
		},
		{
			org_id: orgC,
			order_id: "ORD-C-9999",
			order_date: "2026-12-02",
			status: "paid",
			customer_id: "C-C-9",
			customer_name: "Secret Shared Co",
			product_id: "SKU-C-9",
			item_count: 9,
			order_total: "9999.00",
			currency: "EUR",
			fiscal_year_start_month: 4,
			sales_threshold: "5000.00",
		},
	]);

	const dedicatedDb = makeRlsDb([
		{
			org_id: orgB,
			order_id: "ORD-B-SECRET",
			order_date: "2026-12-03",
			status: "paid",
			customer_id: "C-B-SECRET",
			customer_name: "Enterprise Retailer B",
			product_id: "SKU-B-SECRET",
			item_count: 5,
			order_total: "50000.00",
			currency: "PKR",
			fiscal_year_start_month: 7,
			sales_threshold: "25000.00",
		},
	]);

	const ctxA: TenantContext = {
		orgId: orgA,
		userId: `user-a-${crypto.randomUUID().slice(0, 8)}`,
		role: "admin",
		tier: "shared",
		databaseBinding: "HYPERDRIVE",
		clientId: "https://claude.ai/oauth/client.json",
		requestId: "req-matrix-a",
	};

	const ctxB: TenantContext = {
		orgId: orgB,
		userId: `user-b-${crypto.randomUUID().slice(0, 8)}`,
		role: "admin",
		tier: "dedicated",
		databaseBinding: "HYPERDRIVE_ENTERPRISE",
		clientId: "https://chatgpt.com/oauth/client.json",
		requestId: "req-matrix-b",
	};

	it("routes Company A (shared) and Company B (dedicated) to separate databases", () => {
		const bindings = {
			HYPERDRIVE: { connectionString: "postgresql://app:pw@shared/neondb" },
			HYPERDRIVE_ENTERPRISE: {
				connectionString: "postgresql://app:pw@enterprise/stockroom_enterprise",
			},
		};
		expect(resolveTenantConnectionString(ctxA, bindings).bindingName).toBe("HYPERDRIVE");
		expect(resolveTenantConnectionString(ctxB, bindings).bindingName).toBe("HYPERDRIVE_ENTERPRISE");
	});

	it("blocks Company A from reaching Company B via guessed customer/product/order IDs", async () => {
		await sharedDb.query("BEGIN");
		await sharedDb.query("SELECT set_config('app.tenant_id', $1, true)", [orgA]);

		// Guessed Company B customer_id in list_orders returns 0 rows.
		const guessedList = await listOrders(sharedDb, orgA, {
			customer_id: "C-B-SECRET",
			limit: 10,
		});
		expect(guessedList.items).toHaveLength(0);

		// Guessed Company B customer_id in create_order fails with identical "Customer not found".
		await expect(
			createOrder(
				sharedDb,
				orgA,
				{
					customer_id: "C-B-SECRET",
					status: "pending",
					items: [{ product_id: "SKU-A-1", quantity: 1 }],
				},
				{ manageTransaction: false },
			),
		).rejects.toThrow(OrderValidationError);

		// Guessed Company B product_id in create_order fails with identical "Product not found".
		await expect(
			createOrder(
				sharedDb,
				orgA,
				{
					customer_id: "C-A-1",
					status: "pending",
					items: [{ product_id: "SKU-B-SECRET", quantity: 1 }],
				},
				{ manageTransaction: false },
			),
		).rejects.toThrow(/Product not found/i);

		// Summaries and business questions see ONLY Company A's rows.
		const summary = await getSalesSummary(sharedDb, orgA, { group_by: "customer", limit: 10 });
		const summaryJson = JSON.stringify(summary);
		for (const forbidden of [
			"ORD-B-SECRET",
			"ORD-C-9999",
			"C-B-SECRET",
			"C-C-9",
			"Enterprise Retailer B",
			"Secret Shared Co",
		]) {
			expect(summaryJson).not.toContain(forbidden);
		}
		const q = await runBusinessQuestion(sharedDb, orgA, "order_status_summary", 10);
		const questionJson = JSON.stringify(q);
		for (const forbidden of [
			"ORD-B-SECRET",
			"ORD-C-9999",
			"C-B-SECRET",
			"C-C-9",
			"Enterprise Retailer B",
			"Secret Shared Co",
		]) {
			expect(questionJson).not.toContain(forbidden);
		}

		// Also confirm list_orders never leaks Company B/C rows without a filter.
		const allOrders = await listOrders(sharedDb, orgA, { limit: 10 });
		expect(allOrders.items.map((o) => o.order_id)).toEqual(["ORD-A-1001"]);

		await sharedDb.query("COMMIT");
	});

	it("blocks a query with its WHERE clause removed via RLS AND fails closed when unset", async () => {
		// Unset app.tenant_id (outside forTenant) -> 0 rows.
		const unset = await sharedDb.query<{ org_id: string }>("SELECT org_id FROM public.orders");
		expect(unset.rows).toHaveLength(0);

		// Query with NO WHERE clause while acting as Company A -> RLS hides org-shared-c!
		await sharedDb.query("BEGIN");
		await sharedDb.query("SELECT set_config('app.tenant_id', $1, true)", [orgA]);
		const noWhere = await sharedDb.query<{ org_id: string; order_id: string }>(
			"SELECT org_id, order_id FROM public.orders",
		);
		expect(noWhere.rows.length).toBe(1);
		expect(noWhere.rows[0]?.org_id).toBe(orgA);
		expect(noWhere.rows.some((r) => r.org_id === orgC || r.org_id === orgB)).toBe(false);
		await sharedDb.query("COMMIT");

		// Confirm query-level static check DOES catch the missing WHERE clause.
		expect(() =>
			assertQueryHasOrgIdFilter({
				source: "missing-where",
				sql: "SELECT org_id, order_id FROM public.orders",
				params: [],
			}),
		).toThrow(/missing an explicit org_id/i);
	});

	it("blocks legacy note/resource URIs, prompts, and cross-tenant KV key escapes", async () => {
		const listed = (await callMcp(ctxA, "tools/list")) as {
			result: { tools: Array<{ name: string }> };
		};
		const names = listed.result.tools.map((t) => t.name);
		expect(names).not.toContain("get_note");
		expect(names).not.toContain("list_notes");
		expect(names).not.toContain("create_note");
		expect(names).not.toContain("delete_note");

		// No resources or prompts expose Company B's URIs.
		const resourcesRes = (await callMcp(ctxA, "resources/read", {
			uri: `note://${orgB}/secret-note`,
		})) as { error?: unknown; result?: { isError?: boolean } };
		expect(Boolean(resourcesRes.error) || resourcesRes.result?.isError === true).toBe(true);

		const promptRes = (await callMcp(ctxA, "prompts/get", {
			name: "summarize_notes",
			arguments: { org_id: orgB },
		})) as { error?: unknown; result?: { isError?: boolean } };
		expect(Boolean(promptRes.error) || promptRes.result?.isError === true).toBe(true);

		// KV keys are strictly prefixed with org:<orgId> and block delimiter/traversal escape.
		const kv = makeKv();
		await kv.put(
			tenantKey(ctxB, "settings"),
			JSON.stringify({
				currency: "PKR",
				fiscal_year_start_month: 7,
				sales_threshold: 25000,
			}),
		);
		expect(tenantKey(ctxA, "settings")).toBe(`org:${orgA}:settings`);
		expect(() => tenantKey(ctxA, `settings:${orgB}`)).toThrow(/invalid characters/i);
		expect(() => tenantKey(ctxA, `../${orgB}/settings`)).toThrow(/invalid characters/i);

		// Reading Company B settings via getCompanySettings hits B's cache; A's cache key misses B's entry.
		const settingsB = await getCompanySettings(ctxB, {}, kv);
		expect(settingsB.source).toBe("cache");
		expect(settingsB.cacheKey).toBe(`org:${orgB}:settings`);
		expect(settingsB.settings.currency).toBe("PKR");

		expect(await kv.get(tenantKey(ctxA, "settings"), "json")).toBeNull();
		await expect(getCompanySettings(ctxA, {}, kv)).rejects.toThrow();
		await updateCompanySettings(ctxA, {}, kv, { currency: "USD" }).catch(() => {
			// No live Hyperdrive binding in unit test — verify Company B's cache was untouched.
		});
		expect(await kv.get(tenantKey(ctxB, "settings"), "json")).toEqual({
			currency: "PKR",
			fiscal_year_start_month: 7,
			sales_threshold: 25000,
		});
		expect(dedicatedDb.rows[0]?.org_id).toBe(orgB);
	});

	it("blocks switching to a company user A does not belong to, cross-org member removal, and access after removal", async () => {
		const auth = makeAuth();
		const now = new Date().toISOString();
		const userA = `ua-${crypto.randomUUID().slice(0, 8)}`;
		const userA2 = `ua2-${crypto.randomUUID().slice(0, 8)}`;
		const userB = `ub-${crypto.randomUUID().slice(0, 8)}`;
		const orgAId = `oa-${crypto.randomUUID().slice(0, 8)}`;
		const orgBId = `ob-${crypto.randomUUID().slice(0, 8)}`;

		await env.AUTH_DB.batch([
			env.AUTH_DB.prepare(
				'INSERT INTO "organization" ("id", "name", "slug", "createdAt", "tier") VALUES (?, ?, ?, ?, ?)',
			).bind(orgAId, "Shared A", `sa-${orgAId}`, now, "shared"),
			env.AUTH_DB.prepare(
				'INSERT INTO "organization" ("id", "name", "slug", "createdAt", "tier") VALUES (?, ?, ?, ?, ?)',
			).bind(orgBId, "Enterprise B", `eb-${orgBId}`, now, "dedicated"),
			env.AUTH_DB.prepare(
				'INSERT INTO "tenants" ("orgId", "tier", "databaseBinding", "updatedAt") VALUES (?, ?, ?, ?)',
			).bind(orgAId, "shared", "HYPERDRIVE", now),
			env.AUTH_DB.prepare(
				'INSERT INTO "tenants" ("orgId", "tier", "databaseBinding", "updatedAt") VALUES (?, ?, ?, ?)',
			).bind(orgBId, "dedicated", "HYPERDRIVE_ENTERPRISE", now),
			env.AUTH_DB.prepare(
				'INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 1, ?, ?)',
			).bind(userA, "Admin A", `${userA}@a.example`, now, now),
			env.AUTH_DB.prepare(
				'INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 1, ?, ?)',
			).bind(userA2, "Member A2", `${userA2}@a.example`, now, now),
			env.AUTH_DB.prepare(
				'INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 1, ?, ?)',
			).bind(userB, "Admin B", `${userB}@b.example`, now, now),
			env.AUTH_DB.prepare(
				'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
			).bind(crypto.randomUUID(), orgAId, userA, "admin", now),
			env.AUTH_DB.prepare(
				'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
			).bind(crypto.randomUUID(), orgAId, userA2, "member", now),
			env.AUTH_DB.prepare(
				'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
			).bind(crypto.randomUUID(), orgBId, userB, "admin", now),
		]);

		// 1. User A tries a forged token claiming Company B -> 403.
		const switchAttempt = await resolveTenantContext(env.AUTH_DB, {
			sub: userA,
			org_id: orgBId,
		});
		expect(switchAttempt.ok).toBe(false);
		if (!switchAttempt.ok) {
			expect(switchAttempt.status).toBe(403);
		}

		// 2. list_my_companies shows only Company A for User A.
		const myCompanies = await listMyCompanies(env.AUTH_DB, { userId: userA, orgId: orgAId });
		expect(myCompanies.companies.map((c) => c.organizationId)).toEqual([orgAId]);

		// 3. list_company_members for Company A admin never exposes Company B's member.
		const adminACtx: TenantContext = {
			orgId: orgAId,
			userId: userA,
			role: "admin",
			tier: "shared",
			databaseBinding: "HYPERDRIVE",
			clientId: "https://claude.ai/oauth/client.json",
			requestId: "req-cross-rem",
		};
		const membersRes = await callMcp(adminACtx, "tools/call", {
			name: "list_company_members",
			arguments: {},
		});
		const membersJson = JSON.stringify(membersRes);
		expect(membersJson).not.toContain(`${userB}@b.example`);
		expect(membersJson).not.toContain(orgBId);

		// 4. Company A admin tries removing Company B's member -> 404, B stays intact.
		await expect(
			removeMember(auth, env.AUTH_DB, adminACtx, { member_email: `${userB}@b.example` }),
		).rejects.toMatchObject({ status: 404 });

		const stillMemberB = await resolveTenantContext(env.AUTH_DB, {
			sub: userB,
			org_id: orgBId,
		});
		expect(stillMemberB.ok).toBe(true);

		// 5. Access after removal: remove userA2 from Company A -> next call returns 403.
		expect((await resolveTenantContext(env.AUTH_DB, { sub: userA2, org_id: orgAId })).ok).toBe(
			true,
		);
		await removeMember(auth, env.AUTH_DB, adminACtx, { member_email: `${userA2}@a.example` });
		const afterRemoval = await resolveTenantContext(env.AUTH_DB, {
			sub: userA2,
			org_id: orgAId,
		});
		expect(afterRemoval.ok).toBe(false);
		if (!afterRemoval.ok) {
			expect(afterRemoval.status).toBe(403);
		}
	});
});
