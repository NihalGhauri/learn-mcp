import { createMcpHandler } from "agents/mcp/server";
import { describe, expect, it } from "vitest";
import companyACredit from "../policies/company-a/credit-terms.md?raw";
import companyADiscounts from "../policies/company-a/discounts.md?raw";
import companyAReturns from "../policies/company-a/returns.md?raw";
import companyBCredit from "../policies/company-b/credit-terms.md?raw";
import companyBDiscounts from "../policies/company-b/discounts.md?raw";
import companyBReturns from "../policies/company-b/returns.md?raw";
import { verifyAllToolQueriesHaveOrgIdFilter } from "../scripts/check-queries.ts";
import {
	cosineSimilarity,
	EMBEDDING_MODEL,
	embedWithTestModel,
	TEST_EMBEDDING_MODEL,
} from "../src/embeddings.ts";
import { createMcpServer } from "../src/index.ts";
import { parsePolicyDocument } from "../src/policy-parser.ts";
import {
	addPolicyDocument,
	DEFAULT_POLICY_THRESHOLD_TEST,
	DEFAULT_PRODUCT_THRESHOLD_TEST,
	PolicyDocumentError,
	queryPolicyPassages,
	queryProductsByMeaning,
	replacePolicyDocumentInDb,
} from "../src/retrieval.ts";
import type { TenantContext } from "../src/tenant.ts";

interface StoredPassage {
	org_id: string;
	document_id: string;
	title: string;
	line: number;
	content: string;
	embedding: number[];
	embedding_model: string;
}

interface StoredProduct {
	org_id: string;
	product_id: string;
	sku: string;
	name: string;
	category_name: string;
	catalog_price: string;
	description: string;
	description_embedding: number[];
}

function parseVectorLiteral(literal: string): number[] {
	return literal
		.replace(/^\[/, "")
		.replace(/\]$/, "")
		.split(",")
		.map((n) => Number(n));
}

function loadCompanyPassages(
	orgId: string,
	files: Array<{ documentId: string; raw: string }>,
	model: string = TEST_EMBEDDING_MODEL,
): StoredPassage[] {
	const rows: StoredPassage[] = [];
	for (const file of files) {
		const parsed = parsePolicyDocument(file.raw, file.documentId);
		const vectors = embedWithTestModel(parsed.passages.map((p) => p.content));
		for (let i = 0; i < parsed.passages.length; i += 1) {
			rows.push({
				org_id: orgId,
				document_id: file.documentId,
				title: parsed.title,
				line: parsed.passages[i].line,
				content: parsed.passages[i].content,
				embedding: vectors[i],
				embedding_model: model,
			});
		}
	}
	return rows;
}

/**
 * In-memory RLS-enforcing pgvector simulator:
 *   - enforces transaction-local `set_config('app.tenant_id', $1, true)`
 *   - fails closed (0 rows) when `app.tenant_id` is unset
 *   - ranks matches by real cosine distance (`1 - cosineSimilarity`)
 */
function makePgvectorRlsDb(passages: StoredPassage[], products: StoredProduct[]) {
	let activeTenant: string | null = null;
	const capturedSql: Array<{ sql: string; params: unknown[] }> = [];

	return {
		capturedSql,
		async query<T = Record<string, unknown>>(sql: string, params: Array<unknown> = []) {
			capturedSql.push({ sql, params });
			const normalized = sql.replaceAll(/\s+/g, " ").trim();

			if (normalized === "BEGIN" || normalized === "COMMIT" || normalized === "ROLLBACK") {
				if (normalized === "COMMIT" || normalized === "ROLLBACK") {
					activeTenant = null;
				}
				return { rows: [] as T[], rowCount: 0 };
			}
			if (normalized.includes("set_config('app.tenant_id'")) {
				activeTenant = typeof params[0] === "string" ? params[0] : null;
				return { rows: [{ set_config: activeTenant ?? "" }] as T[], rowCount: 1 };
			}

			// Fail closed when app.tenant_id is not set (mirrors FORCE RLS).
			if (!activeTenant) {
				return { rows: [] as T[], rowCount: 0 };
			}

			if (normalized.includes("FROM public.policy_passages")) {
				const queryVec = parseVectorLiteral(String(params[1]));
				const model = String(params[2]);
				const limit = Number(params[3]);

				const visible = passages
					.filter((p) => p.org_id === activeTenant && p.embedding_model === model)
					.map((p) => {
						const similarity = cosineSimilarity(queryVec, p.embedding);
						return {
							document_id: p.document_id,
							title: p.title,
							line: p.line,
							content: p.content,
							distance: 1 - similarity,
							similarity,
						};
					})
					.sort((a, b) => a.distance - b.distance)
					.slice(0, limit);

				return { rows: visible as T[], rowCount: visible.length };
			}

			if (normalized.includes("FROM public.products") && normalized.includes("exact_sku_match")) {
				const codes = Array.isArray(params[2]) ? (params[2] as string[]) : [];
				const limit = Number(params[3]);
				const visible = products
					.filter((p) => p.org_id === activeTenant && codes.includes(p.sku.toUpperCase()))
					.slice(0, limit)
					.map((p) => ({
						product_id: p.product_id,
						sku: p.sku,
						name: p.name,
						category_name: p.category_name,
						catalog_price: p.catalog_price,
						description: p.description,
						exact_sku_match: true,
						text_rank: 1,
					}));
				return { rows: visible as T[], rowCount: visible.length };
			}

			if (normalized.includes("FROM public.products")) {
				const queryVec = parseVectorLiteral(String(params[1]));
				const limit = Number(params[2]);

				const visible = products
					.filter((p) => p.org_id === activeTenant)
					.map((p) => {
						const similarity = cosineSimilarity(queryVec, p.description_embedding);
						return {
							product_id: p.product_id,
							sku: p.sku,
							name: p.name,
							category_name: p.category_name,
							catalog_price: p.catalog_price,
							description: p.description,
							distance: 1 - similarity,
							similarity,
						};
					})
					.sort((a, b) => a.distance - b.distance)
					.slice(0, limit);

				return { rows: visible as T[], rowCount: visible.length };
			}

			return { rows: [] as T[], rowCount: 0 };
		},
	};
}

function makeSampleProducts(orgId: string, extras: Array<{ sku: string; name: string; description: string }>): StoredProduct[] {
	return extras.map((item) => ({
		org_id: orgId,
		product_id: item.sku,
		sku: item.sku,
		name: item.name,
		category_name: "Hardware",
		catalog_price: "145.00",
		description: item.description,
		description_embedding: embedWithTestModel([`${item.name}. ${item.description}`])[0],
	}));
}

describe("search_sales_policy & find_products retrieval", () => {
	const passages = [
		...loadCompanyPassages("org-a", [
			{ documentId: "discounts.md", raw: companyADiscounts },
			{ documentId: "returns.md", raw: companyAReturns },
			{ documentId: "credit-terms.md", raw: companyACredit },
		]),
		...loadCompanyPassages("org-b", [
			{ documentId: "discounts.md", raw: companyBDiscounts },
			{ documentId: "returns.md", raw: companyBReturns },
			{ documentId: "credit-terms.md", raw: companyBCredit },
		]),
	];

	const products = [
		...makeSampleProducts("org-a", [
			{
				sku: "SKU-102",
				name: "Wireless QR Scanner",
				description: "Cordless wireless QR and 2D barcode scanner for roaming warehouse staff.",
			},
			{
				sku: "SKU-201",
				name: "Digital Counter Scale 30kg",
				description: "Digital counter weighing scale rated up to 30 kilograms for produce and parcels.",
			},
		]),
		...makeSampleProducts("org-b", [
			{
				sku: "SKU-999",
				name: "Secret Company B Chiller Sensor",
				description: "Wireless cold storage freezer sensor sold exclusively by Company B.",
			},
		]),
	];

	it("isolates policy search strictly per company — Company A never sees Company B's passages", async () => {
		const db = makePgvectorRlsDb(passages, products);
		const [questionVec] = embedWithTestModel([
			"What standard discount percent can sales reps approve without escalation?",
		]);

		// Simulate withTenantDb transaction for Company A.
		await db.query("BEGIN");
		await db.query("SELECT set_config('app.tenant_id', $1, true)", ["org-a"]);
		const resA = await queryPolicyPassages(db, "org-a", questionVec, {
			limit: 3,
			threshold: DEFAULT_POLICY_THRESHOLD_TEST,
			model: TEST_EMBEDDING_MODEL,
		});
		await db.query("COMMIT");

		// Simulate withTenantDb transaction for Company B.
		await db.query("BEGIN");
		await db.query("SELECT set_config('app.tenant_id', $1, true)", ["org-b"]);
		const resB = await queryPolicyPassages(db, "org-b", questionVec, {
			limit: 3,
			threshold: DEFAULT_POLICY_THRESHOLD_TEST,
			model: TEST_EMBEDDING_MODEL,
		});
		await db.query("COMMIT");

		expect(resA.abstained).toBe(false);
		expect(resA.passages[0].documentId).toBe("discounts.md");
		expect(resA.passages[0].line).toBe(3);
		expect(resA.passages[0].content).toContain("15 percent");
		expect(resA.passages.some((p) => p.content.includes("8 percent"))).toBe(false);
		expect(resA.passages.some((p) => p.content.includes("company owner"))).toBe(false);

		expect(resB.abstained).toBe(false);
		expect(resB.passages[0].documentId).toBe("discounts.md");
		expect(resB.passages[0].line).toBe(3);
		expect(resB.passages[0].content).toContain("8 percent");
		expect(resB.passages.some((p) => p.content.includes("15 percent"))).toBe(false);
		expect(resB.passages.some((p) => p.content.includes("sales director"))).toBe(false);
	});

	it("fails closed when app.tenant_id is not set and refuses mismatched embedding models", async () => {
		const db = makePgvectorRlsDb(passages, products);
		const [questionVec] = embedWithTestModel(["What is the discount limit?"]);

		// Without set_config('app.tenant_id', ...), RLS returns 0 rows and tool abstains.
		const unset = await queryPolicyPassages(db, "org-a", questionVec, {
			limit: 3,
			threshold: DEFAULT_POLICY_THRESHOLD_TEST,
			model: TEST_EMBEDDING_MODEL,
		});
		expect(unset.abstained).toBe(true);
		expect(unset.passages).toEqual([]);

		// Searching with a different model name never mixes incompatible vector spaces.
		await db.query("BEGIN");
		await db.query("SELECT set_config('app.tenant_id', $1, true)", ["org-a"]);
		const mismatched = await queryPolicyPassages(db, "org-a", questionVec, {
			limit: 3,
			threshold: DEFAULT_POLICY_THRESHOLD_TEST,
			model: EMBEDDING_MODEL,
		});
		await db.query("COMMIT");
		expect(mismatched.abstained).toBe(true);
		expect(mismatched.passages).toEqual([]);
	});

	it("abstains on off-topic questions and tells the model to say policies don't cover it", async () => {
		const db = makePgvectorRlsDb(passages, products);
		const [offTopicVec] = embedWithTestModel(["What is the capital city of France?"]);

		await db.query("BEGIN");
		await db.query("SELECT set_config('app.tenant_id', $1, true)", ["org-a"]);
		const res = await queryPolicyPassages(db, "org-a", offTopicVec, {
			limit: 3,
			threshold: DEFAULT_POLICY_THRESHOLD_TEST,
			model: TEST_EMBEDDING_MODEL,
		});
		await db.query("COMMIT");

		expect(res.abstained).toBe(true);
		expect(res.passages).toEqual([]);
		expect(res.message).toMatch(/do not cover/i);
	});

	it("finds products by meaning inside the signed-in company only and abstains on misses", async () => {
		const db = makePgvectorRlsDb(passages, products);
		const [scannerQuery] = embedWithTestModel(["cordless device for scanning QR codes in warehouse"]);
		const [chillerQuery] = embedWithTestModel(["cold storage freezer sensor"]);

		await db.query("BEGIN");
		await db.query("SELECT set_config('app.tenant_id', $1, true)", ["org-a"]);
		const scannerRes = await queryProductsByMeaning(db, "org-a", scannerQuery, {
			limit: 3,
			threshold: DEFAULT_PRODUCT_THRESHOLD_TEST,
			model: TEST_EMBEDDING_MODEL,
		});
		// Company B's chiller sensor must NEVER appear in Company A's search.
		const chillerRes = await queryProductsByMeaning(db, "org-a", chillerQuery, {
			limit: 3,
			threshold: DEFAULT_PRODUCT_THRESHOLD_TEST,
			model: TEST_EMBEDDING_MODEL,
		});
		await db.query("COMMIT");

		expect(scannerRes.abstained).toBe(false);
		expect(scannerRes.products[0].sku).toBe("SKU-102");
		expect(chillerRes.abstained).toBe(true);
		expect(chillerRes.products).toEqual([]);

		// Exact SKU search (hybrid path) finds SKU-201 even when vector similarity is low,
		// and NEVER returns Company B's SKU-999.
		const [skuQuery] = embedWithTestModel(["Price and details for SKU-201"]);
		const [otherSkuQuery] = embedWithTestModel(["Price and details for SKU-999"]);
		await db.query("BEGIN");
		await db.query("SELECT set_config('app.tenant_id', $1, true)", ["org-a"]);
		const skuRes = await queryProductsByMeaning(db, "org-a", skuQuery, {
			limit: 3,
			threshold: DEFAULT_PRODUCT_THRESHOLD_TEST,
			model: TEST_EMBEDDING_MODEL,
			queryText: "Price and details for SKU-201",
		});
		const otherSkuRes = await queryProductsByMeaning(db, "org-a", otherSkuQuery, {
			limit: 3,
			threshold: DEFAULT_PRODUCT_THRESHOLD_TEST,
			model: TEST_EMBEDDING_MODEL,
			queryText: "Price and details for SKU-999",
		});
		await db.query("COMMIT");

		expect(skuRes.abstained).toBe(false);
		expect(skuRes.products[0].sku).toBe("SKU-201");
		expect(skuRes.products[0].matchedBy).toBe("words");
		expect(otherSkuRes.abstained).toBe(true);
		expect(otherSkuRes.products).toEqual([]);
	});

	it("registers read-only MCP tools with citation instructions and no org_id input", async () => {
		const ctx: TenantContext = {
			orgId: "org-a",
			userId: "user-1",
			role: "member",
			tier: "shared",
			databaseBinding: "HYPERDRIVE",
			clientId: "test-client",
			requestId: "req-1",
		};
		const handler = createMcpHandler(() => createMcpServer(ctx, "http://localhost:8787"), {
			route: "/mcp",
		});
		const res = await handler.fetch(
			new Request("http://localhost:8787/mcp", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Accept: "application/json, text/event-stream",
					Host: "localhost:8787",
				},
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
			}),
			{
				authInfo: {
					token: "test-token",
					clientId: ctx.clientId,
					scopes: ["openid"],
					extra: { ...ctx },
				},
			},
		);
		const raw = await res.text();
		const contentType = res.headers.get("content-type") ?? "";
		const payload = (
			contentType.includes("text/event-stream")
				? JSON.parse(
						raw
							.split(/\r?\n/)
							.find((l) => l.startsWith("data:"))!
							.slice(5)
							.trim(),
					)
				: JSON.parse(raw)
		) as {
			result: {
				tools: Array<{
					name: string;
					description: string;
					annotations?: { readOnlyHint?: boolean };
					inputSchema?: { properties?: Record<string, unknown> };
				}>;
			};
		};

		for (const name of ["search_sales_policy", "find_products"]) {
			const tool = payload.result.tools.find((t) => t.name === name);
			expect(tool).toBeDefined();
			expect(tool?.annotations?.readOnlyHint).toBe(true);
			expect(tool?.description.toLowerCase()).toContain("cite");
			expect(tool?.inputSchema?.properties?.org_id).toBeUndefined();
			expect(tool?.inputSchema?.properties?.user_id).toBeUndefined();
		}
	});

	it("passes the explicit org_id filter check across all tool queries including retrieval", async () => {
		const count = await verifyAllToolQueriesHaveOrgIdFilter();
		expect(count).toBeGreaterThan(10);
	});
});

describe("add_policy_document", () => {
	it("denies members with a clear 403 error without calling AI or touching the database", async () => {
		let aiCalled = false;
		const memberCtx: TenantContext = {
			orgId: "org-a",
			userId: "user-member",
			role: "member",
			tier: "shared",
			databaseBinding: "HYPERDRIVE",
			clientId: "test-client",
			requestId: "req-add-member",
		};

		await expect(
			addPolicyDocument(
				memberCtx,
				{
					AI: {
						async run() {
							aiCalled = true;
							return { data: [] };
						},
					},
					HYPERDRIVE: { connectionString: "postgresql://unused@127.0.0.1:5432/neondb" },
				},
				{
					documentId: "discounts.md",
					content: "# Discounts\n\n1. Up to 10 percent.",
				},
			),
		).rejects.toThrow(/403|admin/i);
		expect(aiCalled).toBe(false);
	});

	it("returns a clear error for documents that exceed byte size, rule count, or lack rules", async () => {
		let aiCalled = false;
		const adminCtx: TenantContext = {
			orgId: "org-a",
			userId: "user-admin",
			role: "admin",
			tier: "shared",
			databaseBinding: "HYPERDRIVE",
			clientId: "test-client",
			requestId: "req-add-large",
		};
		const env = {
			AI: {
				async run() {
					aiCalled = true;
					return { data: [] };
				},
			},
			HYPERDRIVE: { connectionString: "postgresql://unused@127.0.0.1:5432/neondb" },
		};

		const oversized = `# Huge Policy\n\n1. ${"A".repeat(20_100)}`;
		await expect(
			addPolicyDocument(adminCtx, env, { documentId: "huge.md", content: oversized }),
		).rejects.toThrow(PolicyDocumentError);
		await expect(
			addPolicyDocument(adminCtx, env, { documentId: "huge.md", content: oversized }),
		).rejects.toThrow(/too large/i);

		const tooManyRules = [
			"# Many Rules",
			"",
			...Array.from({ length: 51 }, (_, i) => `${i + 1}. Rule number ${i + 1}.`),
		].join("\n");
		await expect(
			addPolicyDocument(adminCtx, env, { documentId: "many.md", content: tooManyRules }),
		).rejects.toThrow(/51 rules/i);

		await expect(
			addPolicyDocument(adminCtx, env, {
				documentId: "empty.md",
				content: "# Empty\n\nNo numbered rules here.",
			}),
		).rejects.toThrow(/no numbered rules/i);

		expect(aiCalled).toBe(false);
	});

	it("replaces only the signed-in company's previous document version and passages", async () => {
		const docs = new Map<string, { title: string; version: number }>();
		const rows: Array<{ org_id: string; document_id: string; line: number; content: string }> = [
			{
				org_id: "org-b",
				document_id: "discounts.md",
				line: 3,
				content: "Company B 8 percent rule.",
			},
		];
		const mockClient = {
			async query<T = Record<string, unknown>>(sql: string, params: Array<unknown> = []) {
				const normalized = sql.replaceAll(/\s+/g, " ").trim();
				if (normalized.startsWith("INSERT INTO public.policy_documents")) {
					const key = `${String(params[0])}:${String(params[1])}`;
					const prev = docs.get(key);
					const version = prev ? prev.version + 1 : 1;
					docs.set(key, { title: String(params[2]), version });
					return { rows: [{ version }] as T[], rowCount: 1 };
				}
				if (normalized.startsWith("DELETE FROM public.policy_passages")) {
					const orgId = String(params[0]);
					const docId = String(params[1]);
					for (let i = rows.length - 1; i >= 0; i -= 1) {
						if (rows[i].org_id === orgId && rows[i].document_id === docId) {
							rows.splice(i, 1);
						}
					}
					return { rows: [] as T[], rowCount: 0 };
				}
				if (normalized.startsWith("INSERT INTO public.policy_passages")) {
					rows.push({
						org_id: String(params[0]),
						document_id: String(params[1]),
						line: Number(params[2]),
						content: String(params[3]),
					});
					return { rows: [] as T[], rowCount: 1 };
				}
				return { rows: [] as T[], rowCount: 0 };
			},
		};

		const vec = embedWithTestModel(["rule"])[0];
		const first = await replacePolicyDocumentInDb(mockClient, "org-a", "user-admin", {
			documentId: "discounts.md",
			title: "Company A Discounts v1",
			model: TEST_EMBEDDING_MODEL,
			passages: [
				{ line: 3, content: "Old rule 1", vector: vec },
				{ line: 4, content: "Old rule 2", vector: vec },
			],
		});
		expect(first).toEqual({ version: 1, replacedPrevious: false, passageCount: 2 });

		const second = await replacePolicyDocumentInDb(mockClient, "org-a", "user-admin", {
			documentId: "discounts.md",
			title: "Company A Discounts v2",
			model: TEST_EMBEDDING_MODEL,
			passages: [{ line: 3, content: "New rule 1", vector: vec }],
		});
		expect(second).toEqual({ version: 2, replacedPrevious: true, passageCount: 1 });

		// Company A has only the new rule; Company B's rule is completely untouched.
		expect(rows.filter((r) => r.org_id === "org-a")).toEqual([
			{ org_id: "org-a", document_id: "discounts.md", line: 3, content: "New rule 1" },
		]);
		expect(rows.filter((r) => r.org_id === "org-b")).toEqual([
			{
				org_id: "org-b",
				document_id: "discounts.md",
				line: 3,
				content: "Company B 8 percent rule.",
			},
		]);
	});

	it("registers add_policy_document with write/destructive/idempotent annotations and no org_id", async () => {
		const ctx: TenantContext = {
			orgId: "org-a",
			userId: "user-admin",
			role: "admin",
			tier: "shared",
			databaseBinding: "HYPERDRIVE",
			clientId: "test-client",
			requestId: "req-add-list",
		};
		const handler = createMcpHandler(() => createMcpServer(ctx, "http://localhost:8787"), {
			route: "/mcp",
		});
		const res = await handler.fetch(
			new Request("http://localhost:8787/mcp", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Accept: "application/json, text/event-stream",
					Host: "localhost:8787",
				},
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
			}),
			{
				authInfo: {
					token: "test-token",
					clientId: ctx.clientId,
					scopes: ["openid"],
					extra: { ...ctx },
				},
			},
		);
		const raw = await res.text();
		const contentType = res.headers.get("content-type") ?? "";
		const payload = (
			contentType.includes("text/event-stream")
				? JSON.parse(
						raw
							.split(/\r?\n/)
							.find((l) => l.startsWith("data:"))!
							.slice(5)
							.trim(),
					)
				: JSON.parse(raw)
		) as {
			result: {
				tools: Array<{
					name: string;
					description: string;
					annotations?: {
						readOnlyHint?: boolean;
						destructiveHint?: boolean;
						idempotentHint?: boolean;
						openWorldHint?: boolean;
					};
					inputSchema?: { properties?: Record<string, unknown> };
				}>;
			};
		};

		const tool = payload.result.tools.find((t) => t.name === "add_policy_document");
		expect(tool).toBeDefined();
		expect(tool?.annotations).toEqual({
			readOnlyHint: false,
			destructiveHint: true,
			idempotentHint: true,
			openWorldHint: false,
		});
		expect(tool?.inputSchema?.properties?.org_id).toBeUndefined();
		expect(tool?.inputSchema?.properties?.user_id).toBeUndefined();
	});
});
