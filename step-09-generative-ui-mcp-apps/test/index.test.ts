import { createMcpHandler } from "agents/mcp/server";
import { SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import migrationSql from "../migrations/001_auth.sql?raw";
import tierMigrationSql from "../migrations/002_tenant_tier.sql?raw";
import tenantsMigrationSql from "../migrations/003_tenants_table.sql?raw";
import ssoMigrationSql from "../migrations/004_sso_provider.sql?raw";
import { getDefaultMembership, getMemberRole, resolveBaseUrl } from "../src/auth.ts";
import { fetchClientMetadataResource } from "../src/cimd-fetch.ts";
import { createDbClient } from "../src/db.ts";
import { createMcpServer, type TenantContext } from "../src/index.ts";

const TEST_BASE_URL = "http://localhost:8787";

async function applyMigrations() {
	for (const sql of [migrationSql, tierMigrationSql, tenantsMigrationSql, ssoMigrationSql]) {
		const statements = sql
			.split(/\r?\n/)
			.filter((line) => !line.trim().startsWith("--"))
			.join("\n")
			.split(";")
			.map((s: string) => s.trim())
			.filter((s: string) => s.length > 0);
		for (const statement of statements) {
			try {
				await env.AUTH_DB.prepare(statement).run();
			} catch (error) {
				// Ignore duplicate column error if another test file already applied 002 in this isolate.
				if (!(sql === tierMigrationSql && String(error).includes("duplicate column"))) {
					throw error;
				}
			}
		}
	}
}

async function callMcpJsonRpc(
	user: TenantContext,
	method: string,
	params: Record<string, unknown> = {},
	id = 1,
): Promise<{ status: number; body: Record<string, any> }> {
	const handler = createMcpHandler(() => createMcpServer(user), { route: "/mcp" });
	const request = new Request(`${TEST_BASE_URL}/mcp`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			Host: "localhost:8787",
		},
		body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
	});
	const response = await handler.fetch(request, {
		authInfo: {
			token: "test-token",
			clientId: user.clientId,
			scopes: ["openid", "profile", "email"],
			extra: { ...user },
		},
	});
	const raw = await response.text();
	const contentType = response.headers.get("content-type") ?? "";
	let body: Record<string, any>;
	if (contentType.includes("text/event-stream")) {
		const dataLine = raw.split(/\r?\n/).find((line) => line.startsWith("data:"));
		if (!dataLine) {
			throw new Error(`Expected SSE data line in response: ${raw}`);
		}
		body = JSON.parse(dataLine.slice(5).trim()) as Record<string, any>;
	} else {
		body = JSON.parse(raw) as Record<string, any>;
	}
	return { status: response.status, body };
}

beforeAll(async () => {
	await applyMigrations();
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("OAuth discovery and protection", () => {
	it("serves server status info at /", async () => {
		const res = await SELF.fetch(`${TEST_BASE_URL}/`);
		expect(res.status).toBe(200);
		const data = (await res.json()) as Record<string, unknown>;
		expect(data.name).toBe("learn-mcp-step-09");
		expect(data.status).toBe("ok");
		expect(data.mcp_endpoint).toBe(`${TEST_BASE_URL}/mcp`);
		expect(data.protected_resource_metadata).toBe(
			`${TEST_BASE_URL}/.well-known/oauth-protected-resource/mcp`,
		);
	});

	it("serves RFC 9728 protected resource metadata", async () => {
		for (const path of [
			"/.well-known/oauth-protected-resource",
			"/.well-known/oauth-protected-resource/mcp",
		]) {
			const res = await SELF.fetch(`${TEST_BASE_URL}${path}`);
			expect(res.status).toBe(200);
			const data = (await res.json()) as {
				resource: string;
				authorization_servers: string[];
				bearer_methods_supported: string[];
			};
			expect(data.resource).toBe(`${TEST_BASE_URL}/mcp`);
			expect(data.authorization_servers).toEqual([`${TEST_BASE_URL}/api/auth`]);
			expect(data.bearer_methods_supported).toContain("header");
		}
	});

	it("serves RFC 8414 authorization server metadata at root and /api/auth paths", async () => {
		for (const path of [
			"/.well-known/oauth-authorization-server",
			"/.well-known/oauth-authorization-server/api/auth",
			"/api/auth/.well-known/oauth-authorization-server",
		]) {
			const res = await SELF.fetch(`${TEST_BASE_URL}${path}`);
			expect(res.status).toBe(200);
			const data = (await res.json()) as Record<string, unknown>;
			expect(data.issuer).toBe(`${TEST_BASE_URL}/api/auth`);
			expect(data.authorization_endpoint).toBe(`${TEST_BASE_URL}/api/auth/oauth2/authorize`);
			expect(data.token_endpoint).toBe(`${TEST_BASE_URL}/api/auth/oauth2/token`);
			expect(data.jwks_uri).toBe(`${TEST_BASE_URL}/api/auth/jwks`);
			expect(data.registration_endpoint).toBe(`${TEST_BASE_URL}/api/auth/oauth2/register`);
			expect(data.client_id_metadata_document_supported).toBe(true);
		}
	});

	it("serves OpenID configuration metadata at root and /api/auth paths", async () => {
		for (const path of [
			"/.well-known/openid-configuration",
			"/api/auth/.well-known/openid-configuration",
		]) {
			const res = await SELF.fetch(`${TEST_BASE_URL}${path}`);
			expect(res.status).toBe(200);
			const data = (await res.json()) as Record<string, unknown>;
			expect(data.issuer).toBe(`${TEST_BASE_URL}/api/auth`);
			expect(data.authorization_endpoint).toBe(`${TEST_BASE_URL}/api/auth/oauth2/authorize`);
		}
	});

	it("returns 401 with RFC 9728 WWW-Authenticate resource_metadata when /mcp has no token", async () => {
		for (const method of ["GET", "POST"]) {
			const res = await SELF.fetch(`${TEST_BASE_URL}/mcp`, {
				method,
				headers: method === "POST" ? { "Content-Type": "application/json" } : undefined,
				body:
					method === "POST"
						? JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
						: undefined,
			});
			expect(res.status).toBe(401);
			const wwwAuth = res.headers.get("WWW-Authenticate") ?? "";
			expect(wwwAuth).toContain("Bearer");
			expect(wwwAuth).toContain(
				`resource_metadata="${TEST_BASE_URL}/.well-known/oauth-protected-resource/mcp"`,
			);
			expect(res.headers.get("Access-Control-Expose-Headers") ?? "").toContain("WWW-Authenticate");
		}
	});

	it("returns 401 invalid_token with resource_metadata for a bogus bearer token", async () => {
		const res = await SELF.fetch(`${TEST_BASE_URL}/mcp`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer not-a-real-jwt",
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
		});
		expect(res.status).toBe(401);
		const wwwAuth = res.headers.get("WWW-Authenticate") ?? "";
		expect(wwwAuth).toContain("invalid_token");
		expect(wwwAuth).toContain(
			`resource_metadata="${TEST_BASE_URL}/.well-known/oauth-protected-resource/mcp"`,
		);
	});

	it("serves /sign-in and /consent pages with strict security headers and matching CSP nonce", async () => {
		for (const path of [
			"/sign-in?client_id=%3Cscript%3Ealert(1)%3C%2Fscript%3E",
			"/consent?client_id=%3Cscript%3Ealert(1)%3C%2Fscript%3E",
		]) {
			const res = await SELF.fetch(`${TEST_BASE_URL}${path}`);
			expect(res.status).toBe(200);
			expect(res.headers.get("Content-Type")).toContain("text/html");
			expect(res.headers.get("Cache-Control")).toBe("no-store");
			expect(res.headers.get("X-Frame-Options")).toBe("DENY");
			expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
			const csp = res.headers.get("Content-Security-Policy") ?? "";
			const nonceMatch = csp.match(/script-src 'nonce-([^']+)'/);
			expect(nonceMatch).not.toBeNull();
			const html = await res.text();
			expect(html).toContain(`<script nonce="${nonceMatch![1]}">`);
			expect(html).not.toContain("<script>alert(1)</script>");
			expect(html).not.toContain(".innerHTML");
		}
	});
});

describe("Better Auth signup and personal company creation", () => {
	it("creates a personal company with admin role on sign-up", async () => {
		const email = `owner-${crypto.randomUUID()}@example.com`;
		const res = await SELF.fetch(`${TEST_BASE_URL}/api/auth/sign-up/email`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Origin: TEST_BASE_URL,
			},
			body: JSON.stringify({
				name: "Ada Lovelace",
				email,
				password: "StrongPassword123!",
			}),
		});
		expect(res.status).toBe(200);
		const body = (await res.json()) as { user: { id: string; email: string } };
		expect(body.user.email).toBe(email);

		const membership = await getDefaultMembership(env.AUTH_DB, body.user.id);
		expect(membership).not.toBeNull();
		expect(membership?.role).toBe("admin");
		expect(membership?.organizationName).toContain("Ada Lovelace");

		const freshRole = await getMemberRole(env.AUTH_DB, membership!.organizationId, body.user.id);
		expect(freshRole).toBe("admin");
	});
});

describe("CIMD metadata fetcher security contract", () => {
	it("rejects non-HTTPS URLs", async () => {
		await expect(
			fetchClientMetadataResource("http://chatgpt.com/oauth/client.json"),
		).rejects.toThrow(/HTTPS/i);
	});

	it.each([
		"https://localhost/oauth/client.json",
		"https://127.0.0.1/oauth/client.json",
		"https://10.0.0.1/oauth/client.json",
		"https://172.16.0.1/oauth/client.json",
		"https://192.168.1.1/oauth/client.json",
		"https://169.254.169.254/latest/meta-data/",
	])("rejects non-public host %s", async (url) => {
		await expect(fetchClientMetadataResource(url)).rejects.toThrow();
	});

	it("rejects HTTP methods other than GET and HEAD", async () => {
		await expect(
			fetchClientMetadataResource("https://chatgpt.com/oauth/client.json", {
				method: "POST",
			}),
		).rejects.toThrow(/method/i);
	});

	it.each([301, 302, 303, 307, 308])("refuses redirect status %i", async (status) => {
		vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			new Response(null, {
				status,
				headers: { Location: "https://evil.example/client.json" },
			}),
		);
		await expect(
			fetchClientMetadataResource("https://chatgpt.com/oauth/client.json"),
		).rejects.toThrow(new RegExp(`redirect status ${status}`));
	});

	it("passes through 304 Not Modified for conditional revalidation", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			new Response(null, {
				status: 304,
				headers: { ETag: '"v1"' },
			}),
		);
		const res = await fetchClientMetadataResource("https://chatgpt.com/oauth/client.json", {
			headers: { "If-None-Match": '"v1"' },
		});
		expect(res.status).toBe(304);
		expect(res.headers.get("ETag")).toBe('"v1"');
	});

	it.each([204, 205])("returns empty body for status %i", async (status) => {
		vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(null, { status }));
		const res = await fetchClientMetadataResource("https://chatgpt.com/oauth/client.json");
		expect(res.status).toBe(status);
		expect(await res.text()).toBe("");
	});

	it("passes through 503 so Better Auth can handle stale-if-error", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			new Response("unavailable", { status: 503 }),
		);
		const res = await fetchClientMetadataResource("https://chatgpt.com/oauth/client.json");
		expect(res.status).toBe(503);
	});
});

describe("Production base URL resolution", () => {
	it("never leaks localhost when serving a deployed HTTPS origin", () => {
		const prodOrigin = "https://learn-mcp-step-09.nihalghouri321.workers.dev";
		expect(resolveBaseUrl({ BETTER_AUTH_URL: undefined }, prodOrigin)).toBe(prodOrigin);
		expect(resolveBaseUrl({ BETTER_AUTH_URL: "http://localhost:8787" }, prodOrigin)).toBe(
			prodOrigin,
		);
		expect(resolveBaseUrl({ BETTER_AUTH_URL: "http://127.0.0.1:8787/" }, prodOrigin)).toBe(
			prodOrigin,
		);
	});

	it("prefers an explicit non-localhost BETTER_AUTH_URL", () => {
		expect(
			resolveBaseUrl(
				{ BETTER_AUTH_URL: "https://mcp.example.com/" },
				"https://learn-mcp-step-09.nihalghouri321.workers.dev",
			),
		).toBe("https://mcp.example.com");
	});

	it("advertises deployed HTTPS origin in OAuth discovery endpoints", async () => {
		const prodOrigin = "https://learn-mcp-step-09.nihalghouri321.workers.dev";
		const res = await SELF.fetch(`${prodOrigin}/.well-known/oauth-authorization-server`);
		expect(res.status).toBe(200);
		const data = (await res.json()) as Record<string, unknown>;
		expect(data.issuer).toBe(`${prodOrigin}/api/auth`);
		expect(data.authorization_endpoint).toBe(`${prodOrigin}/api/auth/oauth2/authorize`);
		expect(data.token_endpoint).toBe(`${prodOrigin}/api/auth/oauth2/token`);
	});
});

describe("Postgres client safety", () => {
	it("rejects an empty connection string", () => {
		expect(() => createDbClient("   ")).toThrow(/connection string/i);
	});

	it("attaches an error listener so dropped connections are logged instead of crashing", () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const client = createDbClient("postgresql://user:pass@localhost:5432/testdb");
		expect(client.listenerCount("error")).toBeGreaterThanOrEqual(1);
		client.emit("error", new Error("connection terminated unexpectedly"));
		expect(errorSpy).toHaveBeenCalledWith(
			"Postgres client error:",
			"connection terminated unexpectedly",
		);
	});
});

describe("MCP tools and RBAC (notes removed, D1 kept for auth only)", () => {
	const orgA = `org-a-${crypto.randomUUID()}`;
	const user1: TenantContext = {
		userId: `user-1-${crypto.randomUUID()}`,
		orgId: orgA,
		role: "admin",
		tier: "shared",
		databaseBinding: "HYPERDRIVE",
		clientId: "https://claude.ai/oauth/client.json",
		requestId: "req-test-1",
	};
	const user2: TenantContext = {
		userId: `user-2-${crypto.randomUUID()}`,
		orgId: orgA,
		role: "member",
		tier: "shared",
		databaseBinding: "HYPERDRIVE",
		clientId: "https://chatgpt.com/oauth/client.json",
		requestId: "req-test-2",
	};

	it("exposes the three read-only sales tools, check_database, and list_company_members without KV notes tools", async () => {
		const listed = await callMcpJsonRpc(user1, "tools/list");
		expect(listed.status).toBe(200);
		const tools = listed.body.result.tools as Array<{
			name: string;
			annotations?: { readOnlyHint?: boolean };
			inputSchema?: { properties?: Record<string, unknown> };
		}>;
		const toolNames = tools.map((t) => t.name);
		expect(toolNames).toContain("describe_schema");
		expect(toolNames).toContain("answer_business_question");
		expect(toolNames).toContain("compare_designs");
		expect(toolNames).toContain("list_orders");
		expect(toolNames).toContain("get_sales_summary");
		expect(toolNames).toContain("create_order");
		expect(toolNames).toContain("check_database");
		expect(toolNames).toContain("list_company_members");
		expect(toolNames).not.toContain("list_notes");
		expect(toolNames).not.toContain("create_note");
		expect(toolNames).not.toContain("get_note");
		expect(toolNames).not.toContain("delete_note");

		for (const name of [
			"describe_schema",
			"answer_business_question",
			"compare_designs",
			"list_orders",
			"get_sales_summary",
		]) {
			const tool = tools.find((t) => t.name === name);
			expect(tool?.annotations?.readOnlyHint).toBe(true);
			// None of the tools may accept raw SQL or caller-supplied org_id/user_id.
			const props = Object.keys(tool?.inputSchema?.properties ?? {});
			expect(props).not.toContain("sql");
			expect(props).not.toContain("query");
			expect(props).not.toContain("org_id");
			expect(props).not.toContain("orgId");
		}

		const createOrderTool = tools.find((t) => t.name === "create_order");
		expect(createOrderTool?.annotations?.readOnlyHint).toBe(false);
		expect(
			(createOrderTool?.annotations as { destructiveHint?: boolean; idempotentHint?: boolean })
				?.destructiveHint,
		).toBe(false);
		expect(
			(createOrderTool?.annotations as { destructiveHint?: boolean; idempotentHint?: boolean })
				?.idempotentHint,
		).toBe(false);
		const createProps = Object.keys(createOrderTool?.inputSchema?.properties ?? {});
		expect(createProps).not.toContain("org_id");
		expect(createProps).not.toContain("orgId");
		expect(createProps).not.toContain("unit_price");
	});

	it("enforces admin role on list_company_members", async () => {
		const now = new Date().toISOString();
		await env.AUTH_DB.batch([
			env.AUTH_DB.prepare(
				'INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)',
			).bind(orgA, "Acme Inc", `acme-${orgA.slice(0, 8)}`, now),
			env.AUTH_DB.prepare(
				'INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 1, ?, ?)',
			).bind(user1.userId, "Alice Admin", `${user1.userId}@example.com`, now, now),
			env.AUTH_DB.prepare(
				'INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 1, ?, ?)',
			).bind(user2.userId, "Bob Member", `${user2.userId}@example.com`, now, now),
			env.AUTH_DB.prepare(
				'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
			).bind(crypto.randomUUID(), orgA, user1.userId, "admin", now),
			env.AUTH_DB.prepare(
				'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
			).bind(crypto.randomUUID(), orgA, user2.userId, "member", now),
		]);

		// Member is denied
		const memberRes = await callMcpJsonRpc(user2, "tools/call", {
			name: "list_company_members",
			arguments: {},
		});
		expect(memberRes.body.result.isError).toBe(true);
		expect(memberRes.body.result.content[0].text).toContain("403");

		// Admin succeeds and sees both members
		const adminRes = await callMcpJsonRpc(user1, "tools/call", {
			name: "list_company_members",
			arguments: {},
		});
		expect(adminRes.body.result.isError).toBeUndefined();
		expect(adminRes.body.result.structuredContent.count).toBe(2);
		expect(adminRes.body.result.structuredContent.organizationId).toBe(orgA);
	});
});
