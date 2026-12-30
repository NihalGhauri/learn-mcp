import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import type { Client } from "pg";
import authMigrationSql from "../migrations/001_auth.sql?raw";
import tierMigrationSql from "../migrations/002_tenant_tier.sql?raw";
import tenantsMigrationSql from "../migrations/003_tenants_table.sql?raw";
import cloudflareConfigSource from "../cloudflare.config.ts?raw";
import migration012Source from "../db/migrations/012_sales_reports.sql?raw";
import workflowSource from "../src/sales-report-workflow.ts?raw";
import indexSource from "../src/index.ts?raw";
import {
	APPROVAL_EVENT_TYPE,
	APPROVAL_TIMEOUT_REASON,
	APPROVAL_WAIT_TIMEOUT,
	computeAndSaveReportStep,
	computeTotalsFromPages,
	formatCents,
	initSalesReportStep,
	publishReportStep,
	readOrdersPageStep,
	runGenerateSalesReport,
	SALES_REPORT_WORKFLOW_NAME,
	sanitizeFailureReason,
	type ApprovalEventPayload,
	type SalesReportParams,
	type SalesReportWorkflowDeps,
	type StoredPageRollup,
	type TenantDbScope,
	type WorkflowStepLike,
} from "../src/sales-report-workflow.ts";
import type { TenantContext } from "../src/tenant.ts";

// ---- Minimal in-memory fake Neon store (RLS-enforced by currentOrgId) ----

interface FakeOrder {
	org_id: string;
	order_id: string;
	order_date: string;
	status: string;
	customer_id: string;
	customer_name: string;
}

interface FakeItem {
	org_id: string;
	order_id: string;
	product_id: string;
	product_name: string;
	sku: string;
	quantity: number;
	unit_price_cents: number;
}

interface FakeReportRow {
	org_id: string;
	report_id: string;
	created_by: string;
	report_year: number;
	status: string;
	current_step: string;
	total_orders: number;
	total_revenue: string;
	summary_json: unknown;
	approved_by: string | null;
	failure_reason: string | null;
}

class FakeSalesReportDb {
	orders: FakeOrder[] = [];
	items: FakeItem[] = [];
	reports = new Map<string, FakeReportRow>();
	pages = new Map<string, StoredPageRollup & { org_id: string; report_id: string }>();

	private reportKey(orgId: string, reportId: string): string {
		return `${orgId}::${reportId}`;
	}

	private pageKey(orgId: string, reportId: string, pageIndex: number): string {
		return `${orgId}::${reportId}::${pageIndex}`;
	}

	runner() {
		return async <T>(scope: TenantDbScope, fn: (client: Client) => Promise<T>): Promise<T> => {
			const orgId = scope.orgId;
			const fakeClient = {
				query: async (sql: string, params: ReadonlyArray<unknown> = []) => {
					const normalized = sql.replace(/\s+/g, " ").trim();

					// Step 1: upsert sales_reports (refusal or running)
					if (normalized.startsWith("INSERT INTO public.sales_reports")) {
						const [pOrg, reportId, createdBy, year, maybeReason] = params as [
							string,
							string,
							string,
							number,
							string?,
						];
						expect(pOrg).toBe(orgId);
						const isRefusal = normalized.includes("'refused', 'init-report'");
						const key = this.reportKey(pOrg, reportId);
						const existing = this.reports.get(key);
						if (!existing) {
							const row: FakeReportRow = {
								org_id: pOrg,
								report_id: reportId,
								created_by: createdBy,
								report_year: year,
								status: isRefusal ? "refused" : "running",
								current_step: "init-report",
								total_orders: 0,
								total_revenue: "0.00",
								summary_json: null,
								approved_by: null,
								failure_reason: isRefusal ? (maybeReason ?? null) : null,
							};
							this.reports.set(key, row);
							return { rows: [{ status: row.status }] };
						}
						if (isRefusal) {
							if (!["completed", "published"].includes(existing.status)) {
								existing.status = "refused";
								existing.current_step = "init-report";
								existing.failure_reason = maybeReason ?? null;
							}
						} else if (
							!["completed", "awaiting_approval", "published", "refused", "timed_out"].includes(
								existing.status,
							)
						) {
							existing.status = "running";
							existing.current_step = "init-report";
							existing.failure_reason = null;
						}
						return { rows: [{ status: existing.status }] };
					}

					// Step 2: count orders in year
					if (normalized.startsWith("SELECT COUNT(*)::int AS total FROM public.orders")) {
						const [pOrg, startDate, endDate] = params as [string, string, string];
						expect(pOrg).toBe(orgId);
						const count = this.orders.filter(
							(o) => o.org_id === pOrg && o.order_date >= startDate && o.order_date < endDate,
						).length;
						return { rows: [{ total: count }] };
					}

					// Step 3a: read keyset page of orders
					if (normalized.startsWith("SELECT o.order_id, o.order_date, o.status")) {
						const hasCursor = normalized.includes("(o.order_date, o.order_id) >");
						const pOrg = params[0] as string;
						const startDate = params[1] as string;
						const endDate = params[2] as string;
						const cursorDate = hasCursor ? (params[3] as string) : null;
						const cursorOrderId = hasCursor ? (params[4] as string) : null;
						const limit = hasCursor ? (params[5] as number) : (params[3] as number);
						expect(pOrg).toBe(orgId);

						const filtered = this.orders
							.filter((o) => {
								if (o.org_id !== pOrg) return false;
								if (o.order_date < startDate || o.order_date >= endDate) return false;
								if (cursorDate && cursorOrderId) {
									return (
										o.order_date > cursorDate ||
										(o.order_date === cursorDate && o.order_id > cursorOrderId)
									);
								}
								return true;
							})
							.sort(
								(a, b) =>
									a.order_date.localeCompare(b.order_date) ||
									a.order_id.localeCompare(b.order_id),
							)
							.slice(0, limit);
						return { rows: filtered };
					}

					// Step 3b: read order items for active orders
					if (normalized.startsWith("SELECT oi.order_id, oi.product_id")) {
						const [pOrg, orderIds] = params as [string, string[]];
						expect(pOrg).toBe(orgId);
						const idSet = new Set(orderIds);
						const rows = this.items
							.filter((it) => it.org_id === pOrg && idSet.has(it.order_id))
							.map((it) => ({
								order_id: it.order_id,
								product_id: it.product_id,
								product_name: it.product_name,
								sku: it.sku,
								quantity: it.quantity,
								line_cents: String(it.unit_price_cents * it.quantity),
							}));
						return { rows };
					}

					// Step 3c: upsert sales_report_pages slot
					if (normalized.startsWith("INSERT INTO public.sales_report_pages")) {
						const [
							pOrg,
							reportId,
							pageIndex,
							ordersCount,
							cancelledCount,
							revenueCents,
							byMonthJson,
							byProductJson,
							byCustomerJson,
						] = params as [string, string, number, number, number, number, string, string, string];
						expect(pOrg).toBe(orgId);
						this.pages.set(this.pageKey(pOrg, reportId, pageIndex), {
							org_id: pOrg,
							report_id: reportId,
							page_index: pageIndex,
							orders_count: ordersCount,
							cancelled_count: cancelledCount,
							revenue_cents: revenueCents,
							by_month: JSON.parse(byMonthJson),
							by_product: JSON.parse(byProductJson),
							by_customer: JSON.parse(byCustomerJson),
						});
						return { rows: [] };
					}

					// Step 3d: update current_step while running
					if (
						normalized.startsWith("UPDATE public.sales_reports SET current_step = $3")
					) {
						const [pOrg, reportId, stepName] = params as [string, string, string];
						const row = this.reports.get(this.reportKey(pOrg, reportId));
						if (row && row.status === "running") {
							row.current_step = stepName;
						}
						return { rows: [] };
					}

					// Step 4a: read all saved pages for report
					if (normalized.includes("FROM public.sales_report_pages WHERE org_id = $1")) {
						const [pOrg, reportId] = params as [string, string];
						const rows = [...this.pages.values()]
							.filter((p) => p.org_id === pOrg && p.report_id === reportId)
							.sort((a, b) => a.page_index - b.page_index)
							.map((p) => ({
								page_index: p.page_index,
								orders_count: p.orders_count,
								cancelled_count: p.cancelled_count,
								revenue_cents: p.revenue_cents,
								by_month_json: p.by_month,
								by_product_json: p.by_product,
								by_customer_json: p.by_customer,
							}));
						return { rows };
					}

					// Step 4b: save computed summary (transitions to awaiting_approval)
					if (normalized.includes("SET total_orders = $3")) {
						const [pOrg, reportId, totalOrders, totalRevenue, summaryJson] = params as [
							string,
							string,
							number,
							string,
							string,
						];
						const row = this.reports.get(this.reportKey(pOrg, reportId));
						if (!row || !["running", "failed"].includes(row.status)) {
							return { rows: [] };
						}
						row.total_orders = totalOrders;
						row.total_revenue = totalRevenue;
						row.summary_json = JSON.parse(summaryJson);
						row.status = "awaiting_approval";
						row.current_step = "wait-for-approval";
						row.failure_reason = null;
						return { rows: [{ status: row.status }] };
					}

					// Step 5b: mark timed_out
					if (normalized.includes("ELSE 'timed_out'")) {
						const [pOrg, reportId, reason] = params as [string, string, string];
						const row = this.reports.get(this.reportKey(pOrg, reportId));
						if (row && !["completed", "published", "refused"].includes(row.status)) {
							row.status = "timed_out";
							row.current_step = "wait-for-approval";
							row.failure_reason = reason;
						}
						return { rows: [] };
					}

					// Step 6a: mark refused in publish-report
					if (normalized.includes("ELSE 'refused'")) {
						const [pOrg, reportId, reason] = params as [string, string, string];
						const row = this.reports.get(this.reportKey(pOrg, reportId));
						if (row && !["published", "completed"].includes(row.status)) {
							row.status = "refused";
							row.current_step = "publish-report";
							row.failure_reason = reason;
						}
						return { rows: [] };
					}

					// Step 6b: conditional publish
					if (normalized.includes("SET status = 'published'")) {
						const [pOrg, reportId, approvedBy] = params as [string, string, string];
						const row = this.reports.get(this.reportKey(pOrg, reportId));
						if (!row || row.status !== "awaiting_approval") {
							return { rows: [] };
						}
						row.status = "published";
						row.current_step = "published";
						row.approved_by = approvedBy;
						row.failure_reason = null;
						return { rows: [{ status: row.status, approved_by: row.approved_by }] };
					}

					// Step 6c: idempotent replay lookup
					if (
						normalized.includes(
							"SELECT status, approved_by, failure_reason FROM public.sales_reports",
						)
					) {
						const [pOrg, reportId] = params as [string, string];
						const row = this.reports.get(this.reportKey(pOrg, reportId));
						return {
							rows: row
								? [
										{
											status: row.status,
											approved_by: row.approved_by,
											failure_reason: row.failure_reason,
										},
									]
								: [],
						};
					}

					// Failure persistence
					if (normalized.includes("SET status = CASE WHEN status IN")) {
						const [pOrg, reportId, failedStep, reason] = params as [
							string,
							string,
							string,
							string,
						];
						const row = this.reports.get(this.reportKey(pOrg, reportId));
						if (
							row &&
							!["completed", "awaiting_approval", "published", "refused", "timed_out"].includes(
								row.status,
							)
						) {
							row.status = "failed";
							row.current_step = failedStep;
							row.failure_reason = reason;
						}
						return { rows: [] };
					}

					throw new Error(`Unhandled fake SQL query: ${normalized}`);
				},
			} as unknown as Client;

			return fn(fakeClient);
		};
	}
}

function createMemoStepRecorder(options?: {
	approvalPayload?: ApprovalEventPayload;
	timeoutApproval?: boolean;
}) {
	const memo = new Map<string, unknown>();
	const calls: string[] = [];
	const waitOptions: Array<{ name: string; type: string; timeout?: string | number }> = [];
	const defaultApproval: ApprovalEventPayload = {
		approverUserId: "user-admin",
		approvedAt: "2026-12-27T21:00:00.000Z",
	};
	const step: WorkflowStepLike = {
		async do<T>(name: string, configOrCb: unknown, maybeCb?: () => Promise<T>): Promise<T> {
			const cb = typeof configOrCb === "function" ? (configOrCb as () => Promise<T>) : maybeCb!;
			calls.push(name);
			if (memo.has(name)) {
				return memo.get(name) as T;
			}
			const result = await cb();
			memo.set(name, result);
			return result;
		},
		async waitForEvent(name: string, opts: { type: string; timeout?: string | number }) {
			calls.push(name);
			waitOptions.push({ name, ...opts });
			if (options?.timeoutApproval) {
				throw new Error("Timed out waiting for event");
			}
			return {
				payload: options?.approvalPayload ?? defaultApproval,
				timestamp: new Date("2026-12-27T21:00:00.000Z"),
				type: opts.type,
			};
		},
	};
	return { step, memo, calls, waitOptions };
}

let d1Migrated = false;

async function ensureD1Migrations() {
	if (d1Migrated) {
		return;
	}
	await applyD1Sql(authMigrationSql);
	await applyD1Sql(tierMigrationSql);
	await applyD1Sql(tenantsMigrationSql);
	d1Migrated = true;
}

async function applyD1Sql(sql: string) {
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

const TENANT_A_CTX: TenantContext = {
	orgId: "org-alpha",
	userId: "user-alice",
	role: "admin",
	tier: "shared",
	databaseBinding: "HYPERDRIVE",
	clientId: "client-1",
	requestId: "req-1",
};

const BASE_PARAMS: SalesReportParams = {
	envelope: { orgId: "org-alpha", userId: "user-alice", requestId: "req-1" },
	reportId: "rpt-2026-001",
	year: 2026,
	pageSize: 2,
};

function seedSampleSales(db: FakeSalesReportDb) {
	db.orders = [
		{
			org_id: "org-alpha",
			order_id: "O-1",
			order_date: "2026-01-10",
			status: "paid",
			customer_id: "C-1",
			customer_name: "Northwind Retail",
		},
		{
			org_id: "org-alpha",
			order_id: "O-2",
			order_date: "2026-01-20",
			status: "cancelled",
			customer_id: "C-2",
			customer_name: "Beta Mart",
		},
		{
			org_id: "org-alpha",
			order_id: "O-3",
			order_date: "2026-03-05",
			status: "delivered",
			customer_id: "C-1",
			customer_name: "Northwind Retail",
		},
		{
			org_id: "org-alpha",
			order_id: "O-4",
			order_date: "2026-03-15",
			status: "shipped",
			customer_id: "C-2",
			customer_name: "Beta Mart",
		},
		{
			org_id: "org-alpha",
			order_id: "O-5",
			order_date: "2026-12-01",
			status: "paid",
			customer_id: "C-3",
			customer_name: "Gamma Goods",
		},
		// Other company — must never leak into org-alpha's report.
		{
			org_id: "org-other",
			order_id: "O-999",
			order_date: "2026-06-01",
			status: "paid",
			customer_id: "C-999",
			customer_name: "Other Co Buyer",
		},
	];
	db.items = [
		{
			org_id: "org-alpha",
			order_id: "O-1",
			product_id: "P-1",
			product_name: "Widget A",
			sku: "SKU-A",
			quantity: 2,
			unit_price_cents: 1050, // 21.00
		},
		{
			org_id: "org-alpha",
			order_id: "O-2",
			product_id: "P-1",
			product_name: "Widget A",
			sku: "SKU-A",
			quantity: 5,
			unit_price_cents: 1050, // cancelled — excluded
		},
		{
			org_id: "org-alpha",
			order_id: "O-3",
			product_id: "P-1",
			product_name: "Widget A",
			sku: "SKU-A",
			quantity: 1,
			unit_price_cents: 1200, // 12.00
		},
		{
			org_id: "org-alpha",
			order_id: "O-3",
			product_id: "P-2",
			product_name: "Widget B",
			sku: "SKU-B",
			quantity: 3,
			unit_price_cents: 500, // 15.00
		},
		{
			org_id: "org-alpha",
			order_id: "O-4",
			product_id: "P-2",
			product_name: "Widget B",
			sku: "SKU-B",
			quantity: 2,
			unit_price_cents: 550, // 11.00
		},
		{
			org_id: "org-alpha",
			order_id: "O-5",
			product_id: "P-3",
			product_name: "Widget C",
			sku: "SKU-C",
			quantity: 1,
			unit_price_cents: 999, // 9.99
		},
		{
			org_id: "org-other",
			order_id: "O-999",
			product_id: "P-999",
			product_name: "Secret Product",
			sku: "SKU-SECRET",
			quantity: 100,
			unit_price_cents: 50000,
		},
	];
}

const TENANT_A_ADMIN_CTX: TenantContext = {
	...TENANT_A_CTX,
	userId: "user-admin",
	role: "admin",
};

function makeDeps(
	db: FakeSalesReportDb,
	overrides: Partial<SalesReportWorkflowDeps> = {},
): SalesReportWorkflowDeps {
	return {
		authDb: env.AUTH_DB,
		dbBindings: {},
		checkStarterAuthority: async () => ({ ok: true, ctx: TENANT_A_CTX }),
		checkPublishAuthority: async () => ({
			ok: true,
			approverCtx: TENANT_A_ADMIN_CTX,
			starterCtx: TENANT_A_CTX,
		}),
		lookupCompanyScope: async () => ({
			orgId: TENANT_A_CTX.orgId,
			tier: "shared",
			databaseBinding: "HYPERDRIVE",
		}),
		runWithTenantDb: db.runner(),
		logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
		...overrides,
	};
}

describe("Step 13 Workflow config and migration", () => {
	it("declares exports.workflow and bindings.workflow for step 13", () => {
		expect(SALES_REPORT_WORKFLOW_NAME).toBe("learn-mcp-step-13-generate-sales-report");
		expect(cloudflareConfigSource).toContain("exports.workflow(");
		expect(cloudflareConfigSource).toContain("bindings.workflow(");
		expect(cloudflareConfigSource).toContain(`"${SALES_REPORT_WORKFLOW_NAME}"`);
		expect(cloudflareConfigSource).toContain('exportName: "GenerateSalesReportWorkflow"');
		expect(indexSource).toContain(
			'export { GenerateSalesReportWorkflow } from "./sales-report-workflow.ts";',
		);
	});

	it("keeps workflow module routed through tenant-router instead of importing pg or HYPERDRIVE", () => {
		expect(workflowSource).not.toMatch(/\bimport\s+(?!type\b)[^;]*\bfrom\s+["']pg["']/);
		expect(workflowSource).not.toMatch(/\.HYPERDRIVE\b/);
		expect(workflowSource).toContain("withTenantDb");
	});

	it("enforces forced RLS, ownership, and revoked TRUNCATE in migration 012", () => {
		expect(migration012Source).toMatch(/ALTER TABLE public\.sales_reports ENABLE ROW LEVEL SECURITY;/i);
		expect(migration012Source).toMatch(/ALTER TABLE public\.sales_reports FORCE ROW LEVEL SECURITY;/i);
		expect(migration012Source).toMatch(
			/ALTER TABLE public\.sales_report_pages ENABLE ROW LEVEL SECURITY;/i,
		);
		expect(migration012Source).toMatch(
			/ALTER TABLE public\.sales_report_pages FORCE ROW LEVEL SECURITY;/i,
		);
		expect(migration012Source).toMatch(/current_setting\('app\.tenant_id',\s*true\)/i);
		expect(migration012Source).toMatch(
			/REVOKE TRUNCATE[\s\S]+FROM stockroom_app,\s*PUBLIC,\s*CURRENT_USER/i,
		);
		expect(migration012Source).toContain("created_by TEXT NOT NULL");
	});
});

describe("generate_sales_report Workflow steps", () => {
	it("reads a year in keyset pages, waits for approval, isolates tenants, and publishes totals", async () => {
		const db = new FakeSalesReportDb();
		seedSampleSales(db);
		const deps = makeDeps(db);
		const { step, memo, calls, waitOptions } = createMemoStepRecorder();

		const result = await runGenerateSalesReport(BASE_PARAMS, step, deps);

		expect(calls).toEqual([
			"init-report",
			"count-year-orders",
			"read-orders-page-0",
			"read-orders-page-1",
			"read-orders-page-2",
			"compute-totals-and-save-report",
			"wait-for-approval",
			"publish-report",
		]);
		expect(waitOptions).toEqual([
			{ name: "wait-for-approval", type: APPROVAL_EVENT_TYPE, timeout: APPROVAL_WAIT_TIMEOUT },
		]);

		// Step state stores only small cursor/metadata objects — never raw order rows.
		expect(memo.get("read-orders-page-0")).toEqual({
			pageIndex: 0,
			rowsProcessed: 2,
			nextCursor: { orderDate: "2026-01-20", orderId: "O-2" },
			done: false,
		});
		expect(memo.get("read-orders-page-2")).toEqual({
			pageIndex: 2,
			rowsProcessed: 1,
			nextCursor: null,
			done: true,
		});

		// 21.00 + 12.00 + 15.00 + 11.00 + 9.99 = 68.99 (cancelled O-2 and org-other O-999 excluded)
		expect(result).toEqual({
			reportId: "rpt-2026-001",
			status: "published",
			approvedBy: "user-admin",
			reason: null,
			totalOrders: 4,
			cancelledOrders: 1,
			totalRevenue: "68.99",
			monthCount: 3,
			productCount: 3,
			customerCount: 3,
		});

		const saved = db.reports.get("org-alpha::rpt-2026-001");
		expect(saved?.created_by).toBe("user-alice");
		expect(saved?.status).toBe("published");
		expect(saved?.approved_by).toBe("user-admin");
		expect(saved?.total_revenue).toBe("68.99");

		const summary = saved?.summary_json as {
			by_month: Array<{ month: string; orders_count: number; revenue: string }>;
			by_product: Array<{ product_id: string; units_sold: number; revenue: string }>;
			by_customer: Array<{ customer_id: string; orders_count: number; revenue: string }>;
		};
		expect(summary.by_month).toEqual([
			{ month: "2026-01", orders_count: 1, revenue_cents: 2100, revenue: "21.00" },
			{ month: "2026-03", orders_count: 2, revenue_cents: 3800, revenue: "38.00" },
			{ month: "2026-12", orders_count: 1, revenue_cents: 999, revenue: "9.99" },
		]);
		expect(summary.by_product.map((p) => [p.product_id, p.units_sold, p.revenue])).toEqual([
			["P-1", 3, "33.00"],
			["P-2", 5, "26.00"],
			["P-3", 1, "9.99"],
		]);
		expect(summary.by_customer.map((c) => [c.customer_id, c.orders_count, c.revenue])).toEqual([
			["C-1", 2, "48.00"],
			["C-2", 1, "11.00"],
			["C-3", 1, "9.99"],
		]);
	});

	it("keeps every step idempotent when retried and never regresses published reports", async () => {
		const db = new FakeSalesReportDb();
		seedSampleSales(db);
		const deps = makeDeps(db);

		await initSalesReportStep(BASE_PARAMS, deps);
		const firstPage = await readOrdersPageStep(BASE_PARAMS, 0, 2, null, deps);
		const retriedPage = await readOrdersPageStep(BASE_PARAMS, 0, 2, null, deps);
		expect(retriedPage).toEqual(firstPage);

		// Finish reading remaining pages and save awaiting_approval summary.
		const page1 = await readOrdersPageStep(BASE_PARAMS, 1, 2, firstPage.nextCursor, deps);
		await readOrdersPageStep(BASE_PARAMS, 2, 2, page1.nextCursor, deps);
		const firstSave = await computeAndSaveReportStep(BASE_PARAMS, deps);
		expect(firstSave.status).toBe("awaiting_approval");
		const retriedSave = await computeAndSaveReportStep(BASE_PARAMS, deps);
		expect(retriedSave).toEqual(firstSave);

		// Publish twice — second call reads already-committed published row without changing approver.
		const approval = { approverUserId: "user-admin", approvedAt: "2026-12-27T21:00:00.000Z" };
		const firstPub = await publishReportStep(BASE_PARAMS, approval, deps);
		const retriedPub = await publishReportStep(BASE_PARAMS, approval, deps);
		expect(firstPub).toEqual({
			reportId: "rpt-2026-001",
			status: "published",
			approvedBy: "user-admin",
			reason: null,
		});
		expect(retriedPub).toEqual(firstPub);

		// Re-running init-report on a published report leaves it published.
		const retriedInit = await initSalesReportStep(BASE_PARAMS, deps);
		expect(retriedInit.status).toBe("published");
		expect(db.reports.get("org-alpha::rpt-2026-001")?.status).toBe("published");
	});

	it("handles zero-order years cleanly without running page steps", async () => {
		const db = new FakeSalesReportDb();
		const deps = makeDeps(db);
		const { step, calls } = createMemoStepRecorder();

		const result = await runGenerateSalesReport({ ...BASE_PARAMS, year: 2024 }, step, deps);
		expect(calls).toEqual([
			"init-report",
			"count-year-orders",
			"compute-totals-and-save-report",
			"wait-for-approval",
			"publish-report",
		]);
		expect(result.totalOrders).toBe(0);
		expect(result.totalRevenue).toBe("0.00");
		expect(result.status).toBe("published");
	});

	it("ends the run as timed_out cleanly when approval wait expires", async () => {
		const db = new FakeSalesReportDb();
		seedSampleSales(db);
		const deps = makeDeps(db);
		const { step, calls } = createMemoStepRecorder({ timeoutApproval: true });

		const result = await runGenerateSalesReport(BASE_PARAMS, step, deps);
		expect(calls).toContain("mark-report-timed-out");
		expect(calls).not.toContain("publish-report");
		expect(result.status).toBe("timed_out");
		expect(result.reason).toBe(APPROVAL_TIMEOUT_REASON);
		expect(db.reports.get("org-alpha::rpt-2026-001")?.status).toBe("timed_out");
	});

	it("refuses publishing when the approver is demoted between approval and publish (real D1)", async () => {
		await ensureD1Migrations();

		const suffix = crypto.randomUUID().slice(0, 8);
		const orgId = `org-demote-${suffix}`;
		const starterId = `usr-starter-${suffix}`;
		const approverId = `usr-approver-${suffix}`;
		const now = Date.now();

		await env.AUTH_DB.batch([
			env.AUTH_DB.prepare(
				`INSERT INTO "organization" ("id", "name", "slug", "createdAt", "tier") VALUES (?, ?, ?, ?, 'shared')`,
			).bind(orgId, "Demote Co", `demote-${suffix}`, now),
			env.AUTH_DB.prepare(
				`INSERT INTO "tenants" ("orgId", "tier", "databaseBinding", "updatedAt") VALUES (?, 'shared', 'HYPERDRIVE', ?)`,
			).bind(orgId, now),
			env.AUTH_DB.prepare(
				`INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, 'Starter', ?, 1, ?, ?)`,
			).bind(starterId, `starter-${suffix}@example.com`, now, now),
			env.AUTH_DB.prepare(
				`INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, 'Approver', ?, 1, ?, ?)`,
			).bind(approverId, `approver-${suffix}@example.com`, now, now),
			env.AUTH_DB.prepare(
				`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, 'member', ?)`,
			).bind(`mem-s-${suffix}`, orgId, starterId, now),
			env.AUTH_DB.prepare(
				`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, 'admin', ?)`,
			).bind(`mem-a-${suffix}`, orgId, approverId, now),
		]);

		const db = new FakeSalesReportDb();
		const params: SalesReportParams = {
			envelope: { orgId, userId: starterId, requestId: `req-${suffix}` },
			reportId: `rpt-demote-${suffix}`,
			year: 2026,
			pageSize: 2,
		};
		// Use REAL D1 authority checks (no mock overrides!)
		const deps: SalesReportWorkflowDeps = {
			authDb: env.AUTH_DB,
			dbBindings: {},
			runWithTenantDb: db.runner(),
			logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
		};

		const step: WorkflowStepLike = {
			async do<T>(_name: string, configOrCb: unknown, maybeCb?: () => Promise<T>): Promise<T> {
				const cb = typeof configOrCb === "function" ? (configOrCb as () => Promise<T>) : maybeCb!;
				return cb();
			},
			async waitForEvent() {
				// Simulate the approver being demoted in D1 AFTER approval was sent
				// and RIGHT BEFORE publish-report executes.
				await env.AUTH_DB.prepare(
					`UPDATE "member" SET "role" = 'member' WHERE "organizationId" = ? AND "userId" = ?`,
				)
					.bind(orgId, approverId)
					.run();
				return {
					payload: { approverUserId: approverId, approvedAt: new Date().toISOString() },
					timestamp: new Date(),
					type: APPROVAL_EVENT_TYPE,
				};
			},
		};

		const result = await runGenerateSalesReport(params, step, deps);
		expect(result.status).toBe("refused");
		expect(result.approvedBy).toBeNull();
		expect(result.reason).toMatch(/approver is no longer an admin/i);
		const row = db.reports.get(`${orgId}::${params.reportId}`);
		expect(row?.status).toBe("refused");
		expect(row?.approved_by).toBeNull();
	});

	it("refuses publishing when the starter is removed before publish (real D1)", async () => {
		await ensureD1Migrations();

		const suffix = crypto.randomUUID().slice(0, 8);
		const orgId = `org-rm-${suffix}`;
		const starterId = `usr-starter-${suffix}`;
		const approverId = `usr-approver-${suffix}`;
		const now = Date.now();

		await env.AUTH_DB.batch([
			env.AUTH_DB.prepare(
				`INSERT INTO "organization" ("id", "name", "slug", "createdAt", "tier") VALUES (?, ?, ?, ?, 'shared')`,
			).bind(orgId, "Remove Co", `rm-${suffix}`, now),
			env.AUTH_DB.prepare(
				`INSERT INTO "tenants" ("orgId", "tier", "databaseBinding", "updatedAt") VALUES (?, 'shared', 'HYPERDRIVE', ?)`,
			).bind(orgId, now),
			env.AUTH_DB.prepare(
				`INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, 'Starter', ?, 1, ?, ?)`,
			).bind(starterId, `s-${suffix}@example.com`, now, now),
			env.AUTH_DB.prepare(
				`INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, 'Approver', ?, 1, ?, ?)`,
			).bind(approverId, `a-${suffix}@example.com`, now, now),
			env.AUTH_DB.prepare(
				`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, 'member', ?)`,
			).bind(`mem-s-${suffix}`, orgId, starterId, now),
			env.AUTH_DB.prepare(
				`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, 'admin', ?)`,
			).bind(`mem-a-${suffix}`, orgId, approverId, now),
		]);

		const db = new FakeSalesReportDb();
		const params: SalesReportParams = {
			envelope: { orgId, userId: starterId, requestId: `req-${suffix}` },
			reportId: `rpt-rm-${suffix}`,
			year: 2026,
			pageSize: 2,
		};
		const deps: SalesReportWorkflowDeps = {
			authDb: env.AUTH_DB,
			dbBindings: {},
			runWithTenantDb: db.runner(),
			logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
		};

		const step: WorkflowStepLike = {
			async do<T>(_name: string, configOrCb: unknown, maybeCb?: () => Promise<T>): Promise<T> {
				const cb = typeof configOrCb === "function" ? (configOrCb as () => Promise<T>) : maybeCb!;
				return cb();
			},
			async waitForEvent() {
				await env.AUTH_DB.prepare(
					`DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?`,
				)
					.bind(orgId, starterId)
					.run();
				return {
					payload: { approverUserId: approverId, approvedAt: new Date().toISOString() },
					timestamp: new Date(),
					type: APPROVAL_EVENT_TYPE,
				};
			},
		};

		const result = await runGenerateSalesReport(params, step, deps);
		expect(result.status).toBe("refused");
		expect(result.reason).toMatch(/started this report is no longer a member/i);
		expect(db.reports.get(`${orgId}::${params.reportId}`)?.status).toBe("refused");
	});

	it("records refusal and stops with NonRetryableError if starter lost membership", async () => {
		const db = new FakeSalesReportDb();
		const deps = makeDeps(db, {
			checkStarterAuthority: async () => ({
				ok: false,
				scope: { orgId: "org-alpha", tier: "shared", databaseBinding: "HYPERDRIVE" },
				reason: "Report starter is no longer a member of this company.",
			}),
		});
		const { step, calls } = createMemoStepRecorder();

		await expect(runGenerateSalesReport(BASE_PARAMS, step, deps)).rejects.toThrow(
			/no longer a member/i,
		);
		expect(calls).toEqual(["init-report", "mark-report-failed"]);
		expect(db.reports.get("org-alpha::rpt-2026-001")?.status).toBe("refused");
	});

	it("retries a failed Workflow step without duplicating report rows or re-running finished steps", async () => {
		const db = new FakeSalesReportDb();
		seedSampleSales(db);
		let failedPageOnce = false;
		const baseRunner = db.runner();
		const deps = makeDeps(db, {
			runWithTenantDb: async (scope, fn) => {
				// Simulate one transient Neon failure while processing read-orders-page-1.
				if (!failedPageOnce && db.pages.size === 1) {
					failedPageOnce = true;
					throw new Error("Transient Neon connection reset");
				}
				return baseRunner(scope, fn);
			},
		});

		const memo = new Map<string, unknown>();
		const attempts = new Map<string, number>();
		const retryingStep: WorkflowStepLike = {
			async do<T>(name: string, configOrCb: unknown, maybeCb?: () => Promise<T>): Promise<T> {
				const cb = typeof configOrCb === "function" ? (configOrCb as () => Promise<T>) : maybeCb!;
				if (memo.has(name)) {
					return memo.get(name) as T;
				}
				for (let attempt = 1; attempt <= 2; attempt += 1) {
					attempts.set(name, (attempts.get(name) ?? 0) + 1);
					try {
						const result = await cb();
						memo.set(name, result);
						return result;
					} catch (err) {
						if (attempt === 2) throw err;
					}
				}
				throw new Error(`Unreachable retry loop for ${name}`);
			},
			async waitForEvent(name: string, opts: { type: string; timeout?: string | number }) {
				attempts.set(name, (attempts.get(name) ?? 0) + 1);
				return {
					payload: { approverUserId: "user-admin", approvedAt: "2026-12-27T21:00:00.000Z" },
					timestamp: new Date("2026-12-27T21:00:00.000Z"),
					type: opts.type,
				};
			},
		};

		const result = await runGenerateSalesReport(BASE_PARAMS, retryingStep, deps);

		expect(failedPageOnce).toBe(true);
		expect(attempts.get("init-report")).toBe(1);
		expect(attempts.get("read-orders-page-0")).toBe(1);
		expect(attempts.get("read-orders-page-1")).toBe(2);
		expect(result.status).toBe("published");
		expect(result.totalOrders).toBe(4);
		expect(result.totalRevenue).toBe("68.99");
		// Exactly 1 report header and 3 page slots — zero duplicates.
		expect(db.reports.size).toBe(1);
		expect(db.pages.size).toBe(3);
	});

	it("persists a sanitized failure reason when a step fails", async () => {
		const db = new FakeSalesReportDb();
		seedSampleSales(db);
		const baseRunner = db.runner();
		let failedOnce = false;
		const deps = makeDeps(db, {
			runWithTenantDb: async (scope, fn) => {
				if (!failedOnce && db.pages.size === 1) {
					failedOnce = true;
					throw new Error("Connection failed to postgresql://user:secret@db.neon.tech/neondb");
				}
				return baseRunner(scope, fn);
			},
		});
		const { step } = createMemoStepRecorder();

		await expect(runGenerateSalesReport(BASE_PARAMS, step, deps)).rejects.toThrow();
		const saved = db.reports.get("org-alpha::rpt-2026-001");
		expect(saved?.status).toBe("failed");
		expect(saved?.current_step).toBe("read-orders-page-1");
		expect(saved?.failure_reason).toContain("[redacted-url]");
		expect(saved?.failure_reason).not.toContain("secret");
	});

	it("formats integer cents and redacts connection URLs safely", () => {
		expect(formatCents(0)).toBe("0.00");
		expect(formatCents(6899)).toBe("68.99");
		expect(sanitizeFailureReason("boom postgresql://a:b@host/db\nnext")).toBe(
			"boom [redacted-url] next",
		);
		const merged = computeTotalsFromPages(2026, []);
		expect(merged.total_revenue).toBe("0.00");
	});
});
