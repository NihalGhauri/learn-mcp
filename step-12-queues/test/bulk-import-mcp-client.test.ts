import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
	GetImportStatusOutput,
	type GetImportStatusResult,
	type RunWithTenantDb,
} from "../src/bulk-import.ts";
import { createMcpServer } from "../src/index.ts";
import type { TenantContext } from "../src/tenant.ts";

function makeCtx(overrides: Partial<TenantContext> = {}): TenantContext {
	return {
		orgId: "org-mcp-client",
		userId: "usr-mcp-client",
		role: "admin",
		tier: "shared",
		databaseBinding: "HYPERDRIVE",
		clientId: "test-mcp-client",
		requestId: "req-mcp-client",
		...overrides,
	};
}

function makeStatusDb(seed: {
	orgId: string;
	importId: string;
	createdBy: string;
	status: string;
	totalRows: number;
	rowsDone: number;
	errors: Array<{ row_number: number; reason: string }>;
}): RunWithTenantDb {
	return async (fn) =>
		fn({
			async query(sql: string, params: Array<unknown> = []) {
				const norm = sql.replace(/\s+/g, " ").trim();
				if (norm.startsWith("SELECT import_id, status, total_rows")) {
					const [orgId, importId, createdBy] = params;
					if (orgId === seed.orgId && importId === seed.importId && createdBy === seed.createdBy) {
						return {
							rows: [
								{
									import_id: seed.importId,
									status: seed.status,
									total_rows: seed.totalRows,
									failure_reason: null,
									created_at: "2026-12-27T20:00:00.000Z",
									updated_at: "2026-12-27T20:01:00.000Z",
									finished_at: "2026-12-27T20:01:00.000Z",
								},
							],
						};
					}
					return { rows: [] };
				}
				if (norm.startsWith("SELECT (SELECT COUNT(*)")) {
					return {
						rows: [{ rows_done: seed.rowsDone, rows_failed: seed.errors.length }],
					};
				}
				if (norm.startsWith("SELECT COUNT(DISTINCT reason)")) {
					return { rows: [{ total_reasons: new Set(seed.errors.map((e) => e.reason)).size }] };
				}
				if (norm.includes("GROUP BY reason")) {
					const groups = new Map<string, Array<number>>();
					for (const e of seed.errors) {
						const list = groups.get(e.reason) ?? [];
						list.push(e.row_number);
						groups.set(e.reason, list);
					}
					const rows = Array.from(groups.entries())
						.map(([reason, nums]) => ({
							reason,
							count: nums.length,
							sample_rows: nums.sort((a, b) => a - b).slice(0, 3),
						}))
						.sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason))
						.slice(0, Number(params[2] ?? 10));
					return { rows };
				}
				if (norm.startsWith("SELECT row_number, reason FROM public.import_errors")) {
					const limit = Number(params[2] ?? 10);
					const offset = Number(params[3] ?? 0);
					const slice = [...seed.errors]
						.sort((a, b) => a.row_number - b.row_number)
						.slice(offset, offset + limit);
					return { rows: slice };
				}
				throw new Error(`Unexpected SQL: ${norm}`);
			},
		});
}

async function callViaRealMcpClient(
	ctx: TenantContext,
	runImportWithTenantDb: RunWithTenantDb,
	args: Record<string, unknown>,
) {
	const server = createMcpServer(ctx, "https://learn-mcp-step-12.example.workers.dev", {
		userStateNamespaces: exports,
		runImportWithTenantDb,
	});
	const client = new Client({ name: "schema-validator-test", version: "1.0.0" });
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
	try {
		const listed = await client.listTools();
		const toolDef = listed.tools.find((t) => t.name === "get_import_status");
		const result = await client.callTool({ name: "get_import_status", arguments: args });
		return { toolDef, result };
	} finally {
		await Promise.all([client.close(), server.close()]);
	}
}

describe("get_import_status validated through a real MCP Client", () => {
	const ctx = makeCtx();

	it("advertises exact keys matching GetImportStatusOutput with no extra properties for: no errors", async () => {
		const db = makeStatusDb({
			orgId: ctx.orgId,
			importId: "IMP-no-err",
			createdBy: ctx.userId,
			status: "completed",
			totalRows: 5,
			rowsDone: 5,
			errors: [],
		});

		const { toolDef, result } = await callViaRealMcpClient(ctx, db, { import_id: "IMP-no-err" });
		expect(result.isError).toBeUndefined();
		const structured = result.structuredContent as GetImportStatusResult;
		expect(structured.rows_failed).toBe(0);
		expect(structured.error_summary).toEqual([]);
		expect(structured.errors).toEqual([]);
		expect(GetImportStatusOutput.parse(structured)).toEqual(structured);

		const advertisedProps = Object.keys(
			((toolDef?.outputSchema as { properties?: Record<string, unknown> })?.properties) ?? {},
		).sort();
		expect(Object.keys(structured).sort()).toEqual(advertisedProps);
	}, 30_000);

	it("passes real MCP Client validation for >10 failure reasons (52 failed rows across 13 reasons)", async () => {
		const errors: Array<{ row_number: number; reason: string }> = [];
		let rowNum = 1;
		for (let r = 1; r <= 9; r += 1) {
			for (let j = 0; j < 5; j += 1) {
				errors.push({ row_number: rowNum++, reason: `Reason ${String(r).padStart(2, "0")}` });
			}
		}
		for (let j = 0; j < 4; j += 1) {
			errors.push({ row_number: rowNum++, reason: "Reason 10" });
		}
		errors.push({ row_number: rowNum++, reason: "Invalid quantity \"0\"." });
		errors.push({ row_number: rowNum++, reason: "customer_id is required." });
		errors.push({ row_number: rowNum++, reason: "product_id is required." });

		const db = makeStatusDb({
			orgId: ctx.orgId,
			importId: "IMP-52",
			createdBy: ctx.userId,
			status: "completed_with_errors",
			totalRows: 52,
			rowsDone: 0,
			errors,
		});

		const { toolDef, result } = await callViaRealMcpClient(ctx, db, {
			import_id: "IMP-52",
			error_limit: 20,
			error_offset: 0,
		});
		expect(result.isError).toBeUndefined();
		const structured = result.structuredContent as GetImportStatusResult;
		expect(structured.error_summary).toHaveLength(10);
		expect(structured.error_summary_omitted_reasons).toBe(3);
		expect(structured.error_summary_omitted_rows).toBe(3);
		expect(structured.errors).toHaveLength(20);
		expect(structured.next_error_offset).toBe(20);
		expect(GetImportStatusOutput.parse(structured)).toEqual(structured);

		const advertisedProps = Object.keys(
			((toolDef?.outputSchema as { properties?: Record<string, unknown> })?.properties) ?? {},
		).sort();
		expect(Object.keys(structured).sort()).toEqual(advertisedProps);
	}, 30_000);

	it("passes real MCP Client validation for a wrong-column row", async () => {
		const db = makeStatusDb({
			orgId: ctx.orgId,
			importId: "IMP-wrong-col",
			createdBy: ctx.userId,
			status: "completed_with_errors",
			totalRows: 3,
			rowsDone: 2,
			errors: [
				{ row_number: 2, reason: "Row 2 has 3 column(s), expected 6. Quote any field that contains commas." },
			],
		});

		const { result } = await callViaRealMcpClient(ctx, db, { import_id: "IMP-wrong-col" });
		expect(result.isError).toBeUndefined();
		const structured = result.structuredContent as GetImportStatusResult;
		expect(structured.rows_done).toBe(2);
		expect(structured.rows_failed).toBe(1);
		expect(structured.errors).toEqual([
			{
				row_number: 2,
				reason: "Row 2 has 3 column(s), expected 6. Quote any field that contains commas.",
			},
		]);
		expect(GetImportStatusOutput.parse(structured)).toEqual(structured);
	}, 30_000);

	it("passes real MCP Client validation for an empty error page (error_offset past rows_failed)", async () => {
		const errors = Array.from({ length: 5 }, (_, i) => ({
			row_number: i + 1,
			reason: "Invalid order_date.",
		}));
		const db = makeStatusDb({
			orgId: ctx.orgId,
			importId: "IMP-empty-page",
			createdBy: ctx.userId,
			status: "completed_with_errors",
			totalRows: 5,
			rowsDone: 0,
			errors,
		});

		const { result } = await callViaRealMcpClient(ctx, db, {
			import_id: "IMP-empty-page",
			error_limit: 10,
			error_offset: 50,
		});
		expect(result.isError).toBeUndefined();
		const structured = result.structuredContent as GetImportStatusResult;
		expect(structured.errors).toEqual([]);
		expect(structured.error_offset).toBe(50);
		expect(structured.errors_truncated).toBe(false);
		expect(structured.next_error_offset).toBeNull();
		expect(GetImportStatusOutput.parse(structured)).toEqual(structured);
	}, 30_000);

	it("confirms generated JSON Schema matches every top-level and nested key strictly", () => {
		const schema = z.toJSONSchema(GetImportStatusOutput) as {
			additionalProperties?: boolean;
			properties: Record<string, { items?: { additionalProperties?: boolean; properties?: Record<string, unknown> } }>;
		};
		expect(schema.additionalProperties).toBe(false);
		expect(schema.properties.error_summary.items?.additionalProperties).toBe(false);
		expect(Object.keys(schema.properties.error_summary.items?.properties ?? {}).sort()).toEqual([
			"count",
			"reason",
			"sample_rows",
		]);
		expect(schema.properties.errors.items?.additionalProperties).toBe(false);
		expect(Object.keys(schema.properties.errors.items?.properties ?? {}).sort()).toEqual([
			"reason",
			"row_number",
		]);
	});

	it("reproduces the live error when a client holds a stale 15-field schema from before our fix", async () => {
		const staleSchema = GetImportStatusOutput.omit({
			error_summary_omitted_reasons: true,
			error_summary_omitted_rows: true,
			error_offset: true,
		});
		const server = new McpServer({ name: "stale-test", version: "1.0.0" });
		server.registerTool(
			"get_import_status",
			{ inputSchema: z.object({}), outputSchema: staleSchema },
			async () => ({
				content: [{ type: "text", text: "ok" }],
				structuredContent: {
					import_id: "IMP-1",
					status: "completed",
					finished: true,
					total_rows: 1,
					rows_done: 1,
					rows_failed: 0,
					rows_remaining: 0,
					failure_reason: null,
					created_at: "2026-12-27T20:00:00.000Z",
					updated_at: "2026-12-27T20:00:00.000Z",
					finished_at: "2026-12-27T20:00:00.000Z",
					error_summary: [],
					error_summary_omitted_reasons: 0,
					error_summary_omitted_rows: 0,
					errors: [],
					error_offset: 0,
					errors_truncated: false,
					next_error_offset: null,
				} as z.output<typeof staleSchema>,
			}),
		);
		const client = new Client({ name: "stale-client", version: "1.0.0" });
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
		try {
			await client.listTools();
			await expect(
				client.callTool({ name: "get_import_status", arguments: {} }),
			).rejects.toThrow(/Structured content does not match the tool's output schema/i);
		} finally {
			await Promise.all([client.close(), server.close()]);
		}
	});
});
