import { exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { createMcpServer } from "../src/index.ts";
import {
	approveSalesReport,
	getSalesReportStatus,
	startSalesReport,
	type RunReportWithTenantDb,
	type SalesReportWorkflowBinding,
} from "../src/sales-report-tools.ts";
import { APPROVAL_EVENT_TYPE } from "../src/sales-report-workflow.ts";
import type { TenantContext } from "../src/tenant.ts";

interface FakeStoredReport {
	org_id: string;
	report_id: string;
	created_by: string;
	report_year: number;
	status: string;
	current_step: string;
	total_orders: number;
	total_revenue: string;
	summary_json: unknown;
	failure_reason: string | null;
}

class FakeReportStore {
	rows = new Map<string, FakeStoredReport>();

	runnerFor(orgId: string): RunReportWithTenantDb {
		return async (fn) => {
			return fn({
				query: async (sql, params = []) => {
					const norm = sql.replace(/\s+/g, " ").trim();
					if (norm.startsWith("INSERT INTO public.sales_reports")) {
						const [pOrg, reportId, createdBy, year] = params as [string, string, string, number];
						expect(pOrg).toBe(orgId);
						this.rows.set(`${pOrg}::${reportId}`, {
							org_id: pOrg,
							report_id: reportId,
							created_by: createdBy,
							report_year: year,
							status: "running",
							current_step: "queued",
							total_orders: 0,
							total_revenue: "0.00",
							summary_json: null,
							failure_reason: null,
						});
						return { rows: [] };
					}
					if (norm.startsWith("UPDATE public.sales_reports SET status = 'failed'")) {
						const [pOrg, reportId, reason] = params as [string, string, string];
						const row = this.rows.get(`${pOrg}::${reportId}`);
						if (row) {
							row.status = "failed";
							row.current_step = "start-workflow";
							row.failure_reason = reason;
						}
						return { rows: [] };
					}
					if (norm.includes("FROM public.sales_reports WHERE org_id = $1 AND report_id = $2")) {
						const [pOrg, reportId] = params as [string, string];
						expect(pOrg).toBe(orgId);
						const row = this.rows.get(`${pOrg}::${reportId}`);
						return { rows: row ? [row as unknown as Record<string, unknown>] : [] };
					}
					throw new Error(`Unhandled fake SQL: ${norm}`);
				},
			});
		};
	}
}

const CTX_ALPHA: TenantContext = {
	orgId: "org-alpha",
	userId: "user-alice",
	role: "member",
	tier: "shared",
	databaseBinding: "HYPERDRIVE",
	clientId: "client-alpha",
	requestId: "req-alpha-1",
};

const CTX_BETA: TenantContext = {
	orgId: "org-beta",
	userId: "user-bob",
	role: "admin",
	tier: "shared",
	databaseBinding: "HYPERDRIVE",
	clientId: "client-beta",
	requestId: "req-beta-1",
};

type RegisteredTool = {
	annotations?: Record<string, unknown>;
	inputSchema?: { shape?: Record<string, unknown> };
	handler: (input: Record<string, unknown>) => Promise<{
		isError?: boolean;
		content: Array<{ type: string; text: string }>;
		structuredContent?: Record<string, unknown>;
		_meta?: Record<string, unknown>;
	}>;
};

function getRegisteredTool(server: ReturnType<typeof createMcpServer>, name: string): RegisteredTool {
	const tools = (server as unknown as { _registeredTools: Record<string, RegisteredTool> })
		._registeredTools;
	const tool = tools[name];
	if (!tool) {
		throw new Error(`Tool "${name}" was not registered.`);
	}
	return tool;
}

function makeFakeWorkflow(overrides: Partial<SalesReportWorkflowBinding> = {}) {
	const created: Array<{ id: string; params: unknown }> = [];
	const getCalls: string[] = [];
	const sentEvents: Array<{ id: string; type: string; payload: unknown }> = [];
	const binding: SalesReportWorkflowBinding = {
		create: vi.fn(async (opts) => {
			created.push(opts);
			return { id: opts.id };
		}),
		get: vi.fn(async (id) => {
			getCalls.push(id);
			return {
				status: async () => ({ status: "running" }),
				sendEvent: async (event: { type: string; payload: unknown }) => {
					sentEvents.push({ id, ...event });
				},
			};
		}),
		...overrides,
	};
	return { binding, created, getCalls, sentEvents };
}

describe("start_sales_report and get_report_status helpers", () => {
	it("starts a Workflow with the Step 7 TenantEnvelope and returns its run ID right away", async () => {
		const store = new FakeReportStore();
		const { binding, created } = makeFakeWorkflow();

		const started = await startSalesReport({
			ctx: CTX_ALPHA,
			year: 2026,
			workflow: binding,
			runWithTenantDb: store.runnerFor("org-alpha"),
		});

		expect(started.report_id).toMatch(/^RPT-2026-/);
		expect(started.status).toBe("running");
		expect(started.current_step).toBe("queued");
		expect(created).toHaveLength(1);
		expect(created[0]?.id).toBe(started.report_id);
		expect(created[0]?.params).toEqual({
			envelope: { orgId: "org-alpha", userId: "user-alice", requestId: "req-alpha-1" },
			reportId: started.report_id,
			year: 2026,
			pageSize: 50,
		});
		expect(store.rows.get(`org-alpha::${started.report_id}`)?.created_by).toBe("user-alice");
	});

	it("marks the report failed with a redacted reason if workflow.create throws", async () => {
		const store = new FakeReportStore();
		const { binding } = makeFakeWorkflow({
			create: vi.fn(async () => {
				throw new Error("launch failed postgresql://u:pw@host/db");
			}),
		});

		await expect(
			startSalesReport({
				ctx: CTX_ALPHA,
				year: 2026,
				workflow: binding,
				runWithTenantDb: store.runnerFor("org-alpha"),
				reportId: "RPT-2026-fail",
			}),
		).rejects.toThrow(/launch failed/);

		const row = store.rows.get("org-alpha::RPT-2026-fail");
		expect(row?.status).toBe("failed");
		expect(row?.current_step).toBe("start-workflow");
		expect(row?.failure_reason).toContain("[redacted-url]");
		expect(row?.failure_reason).not.toContain("pw");
	});

	it("refuses another company's run ID without calling workflow.get()", async () => {
		const store = new FakeReportStore();
		const { binding, getCalls } = makeFakeWorkflow();

		const started = await startSalesReport({
			ctx: CTX_ALPHA,
			year: 2026,
			workflow: binding,
			runWithTenantDb: store.runnerFor("org-alpha"),
		});

		const betaView = await getSalesReportStatus({
			ctx: CTX_BETA,
			reportId: started.report_id,
			workflow: binding,
			runWithTenantDb: store.runnerFor("org-beta"),
		});

		expect(betaView).toBeNull();
		expect(getCalls).toEqual([]);
	});

	it("returns a compact capped summary when finished and reports errored Workflow status", async () => {
		const store = new FakeReportStore();
		const manyProducts = Array.from({ length: 8 }, (_, idx) => ({
			product_id: `P-${idx + 1}`,
			product_name: `Product ${idx + 1}`,
			sku: `SKU-${idx + 1}`,
			units_sold: 10 - idx,
			revenue_cents: (10 - idx) * 100,
			revenue: `${10 - idx}.00`,
		}));
		store.rows.set("org-alpha::RPT-2026-done", {
			org_id: "org-alpha",
			report_id: "RPT-2026-done",
			created_by: "user-alice",
			report_year: 2026,
			status: "completed",
			current_step: "completed",
			total_orders: 12,
			total_revenue: "240.50",
			failure_reason: null,
			summary_json: {
				year: 2026,
				total_orders: 12,
				cancelled_orders: 2,
				total_revenue_cents: 24050,
				total_revenue: "240.50",
				by_month: [{ month: "2026-01", orders_count: 12, revenue_cents: 24050, revenue: "240.50" }],
				by_product: manyProducts,
				by_customer: [
					{ customer_id: "C-1", customer_name: "Acme", orders_count: 12, revenue_cents: 24050, revenue: "240.50" },
				],
			},
		});

		const { binding } = makeFakeWorkflow({
			get: vi.fn(async () => ({
				status: async () => ({ status: "complete" }),
				sendEvent: async () => {},
			})),
		});

		const status = await getSalesReportStatus({
			ctx: CTX_ALPHA,
			reportId: "RPT-2026-done",
			workflow: binding,
			runWithTenantDb: store.runnerFor("org-alpha"),
		});

		expect(status?.finished).toBe(true);
		expect(status?.workflow_status).toBe("complete");
		expect(status?.summary?.products_count).toBe(8);
		expect(status?.summary?.top_products).toHaveLength(5);
		expect(status?.summary?.cancelled_orders).toBe(2);

		// Errored workflow while DB still says 'running' surfaces 'failed' + reason.
		store.rows.set("org-alpha::RPT-2026-err", {
			org_id: "org-alpha",
			report_id: "RPT-2026-err",
			created_by: "user-alice",
			report_year: 2026,
			status: "running",
			current_step: "read-orders-page-1",
			total_orders: 0,
			total_revenue: "0.00",
			failure_reason: null,
			summary_json: null,
		});
		const errBinding = makeFakeWorkflow({
			get: vi.fn(async () => ({
				status: async () => ({ status: "errored", error: { message: "Neon timeout" } }),
				sendEvent: async () => {},
			})),
		}).binding;
		const errStatus = await getSalesReportStatus({
			ctx: CTX_ALPHA,
			reportId: "RPT-2026-err",
			workflow: errBinding,
			runWithTenantDb: store.runnerFor("org-alpha"),
		});
		expect(errStatus?.status).toBe("failed");
		expect(errStatus?.finished).toBe(true);
		expect(errStatus?.failure_reason).toBe("Neon timeout");
	});
});

describe("MCP tool registrations for start_sales_report and get_report_status", () => {
	it("registers correct annotations, omits tenant inputs, and marks responses private", async () => {
		const store = new FakeReportStore();
		const { binding } = makeFakeWorkflow();
		const server = createMcpServer(CTX_ALPHA, "https://learn-mcp-step-13.example.workers.dev", {
			userStateNamespaces: exports,
			salesReportWorkflow: binding,
			runReportWithTenantDb: store.runnerFor("org-alpha"),
		});

		const startTool = getRegisteredTool(server, "start_sales_report");
		expect(startTool.annotations).toEqual({
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: false,
			openWorldHint: false,
		});
		expect(Object.keys(startTool.inputSchema?.shape ?? {})).toEqual(["year"]);

		const statusTool = getRegisteredTool(server, "get_report_status");
		expect(statusTool.annotations).toEqual({
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: false,
		});
		expect(Object.keys(statusTool.inputSchema?.shape ?? {})).toEqual(["report_id"]);

		const started = await startTool.handler({ year: 2026 });
		expect(started.isError).toBeUndefined();
		expect(started._meta).toEqual({ cacheScope: "private" });
		const reportId = String(started.structuredContent?.report_id);

		const status = await statusTool.handler({ report_id: reportId });
		expect(status.isError).toBeUndefined();
		expect(status._meta).toEqual({ cacheScope: "private" });
		expect(status.structuredContent?.report_id).toBe(reportId);

		// Cross-company call via beta server is refused cleanly.
		const betaServer = createMcpServer(CTX_BETA, "https://learn-mcp-step-13.example.workers.dev", {
			userStateNamespaces: exports,
			salesReportWorkflow: binding,
			runReportWithTenantDb: store.runnerFor("org-beta"),
		});
		const betaStatus = await getRegisteredTool(betaServer, "get_report_status").handler({
			report_id: reportId,
		});
		expect(betaStatus.isError).toBe(true);
		expect(betaStatus._meta).toEqual({ cacheScope: "private" });
	});

	it("approve_report enforces admin role, company isolation, awaiting_approval state, and sends the event", async () => {
		const store = new FakeReportStore();
		store.rows.set("org-alpha::RPT-2026-await", {
			org_id: "org-alpha",
			report_id: "RPT-2026-await",
			created_by: "user-alice",
			report_year: 2026,
			status: "awaiting_approval",
			current_step: "wait-for-approval",
			total_orders: 4,
			total_revenue: "68.99",
			failure_reason: null,
			summary_json: null,
		});
		store.rows.set("org-alpha::RPT-2026-run", {
			org_id: "org-alpha",
			report_id: "RPT-2026-run",
			created_by: "user-alice",
			report_year: 2026,
			status: "running",
			current_step: "read-orders-page-0",
			total_orders: 0,
			total_revenue: "0.00",
			failure_reason: null,
			summary_json: null,
		});

		const { binding, getCalls, sentEvents } = makeFakeWorkflow();

		// 1. Non-admin member in Company A is refused without calling workflow.get().
		const memberOutcome = await approveSalesReport({
			ctx: CTX_ALPHA,
			reportId: "RPT-2026-await",
			workflow: binding,
			runWithTenantDb: store.runnerFor("org-alpha"),
		});
		expect(memberOutcome.ok).toBe(false);
		if (!memberOutcome.ok) expect(memberOutcome.kind).toBe("forbidden");
		expect(getCalls).toEqual([]);
		expect(sentEvents).toEqual([]);

		// 2. Admin in Company B cannot approve Company A's report and never probes workflow.get().
		const crossCompanyOutcome = await approveSalesReport({
			ctx: CTX_BETA,
			reportId: "RPT-2026-await",
			workflow: binding,
			runWithTenantDb: store.runnerFor("org-beta"),
		});
		expect(crossCompanyOutcome.ok).toBe(false);
		if (!crossCompanyOutcome.ok) expect(crossCompanyOutcome.kind).toBe("not_found");
		expect(getCalls).toEqual([]);
		expect(sentEvents).toEqual([]);

		// 3. Company A admin cannot approve a report that is still running.
		const alphaAdminCtx: TenantContext = {
			...CTX_ALPHA,
			userId: "user-admin",
			role: "admin",
		};
		const wrongStateOutcome = await approveSalesReport({
			ctx: alphaAdminCtx,
			reportId: "RPT-2026-run",
			workflow: binding,
			runWithTenantDb: store.runnerFor("org-alpha"),
		});
		expect(wrongStateOutcome.ok).toBe(false);
		if (!wrongStateOutcome.ok) expect(wrongStateOutcome.kind).toBe("wrong_state");
		expect(sentEvents).toEqual([]);

		// 4. Company A admin approves awaiting_approval report via MCP tool registration.
		const adminServer = createMcpServer(
			alphaAdminCtx,
			"https://learn-mcp-step-13.example.workers.dev",
			{
				userStateNamespaces: exports,
				salesReportWorkflow: binding,
				runReportWithTenantDb: store.runnerFor("org-alpha"),
			},
		);
		const approveTool = getRegisteredTool(adminServer, "approve_report");
		expect(approveTool.annotations).toEqual({
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: false,
			openWorldHint: false,
		});
		expect(Object.keys(approveTool.inputSchema?.shape ?? {})).toEqual(["report_id", "note"]);

		const res = await approveTool.handler({
			report_id: "RPT-2026-await",
			note: "Looks good for year-end.",
		});
		expect(res.isError).toBeUndefined();
		expect(res._meta).toEqual({ cacheScope: "private" });
		expect(sentEvents).toHaveLength(1);
		expect(sentEvents[0]?.id).toBe("RPT-2026-await");
		expect(sentEvents[0]?.type).toBe(APPROVAL_EVENT_TYPE);
		expect((sentEvents[0]?.payload as { approverUserId: string }).approverUserId).toBe("user-admin");
		// Row stays awaiting_approval until the Workflow's publish-report step runs live checks.
		expect(store.rows.get("org-alpha::RPT-2026-await")?.status).toBe("awaiting_approval");
	});
});
