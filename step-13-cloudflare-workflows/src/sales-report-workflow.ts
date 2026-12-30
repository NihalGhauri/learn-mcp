// Durable multi-stage sales report Workflow (`generate_sales_report`).
// Step 13: Durable Jobs with Cloudflare Workflows.
//
// Security and durability rules enforced here:
//   - All DB calls, authority checks, and side effects live inside named `step.do(...)`
//     calls with fixed, deterministic names (never timestamps or random IDs).
//   - Params carry the Step 7 TenantEnvelope (`orgId`, `userId`, `requestId`).
//     Tools never pass DB credentials; every Neon query routes through `withTenantDb`
//     so forced RLS scopes every read and write to `org_id`.
//   - Raw order rows never live in Workflow step state. Each page step aggregates its
//     own compact rollup in Neon (`public.sales_report_pages`) and returns only the
//     next keyset cursor and row count.
//   - Every step is idempotent: retrying a step overwrites its own deterministic key
//     or re-reads authoritative state, never incrementing counters or duplicating rows.

import {
	WorkflowEntrypoint,
	type WorkflowEvent,
	type WorkflowStep,
	type WorkflowStepConfig,
} from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import type { Client } from "pg";
import { z } from "zod";
import {
	requireAdminRole,
	resolveCompanyDbContext,
	resolveTenantContext,
	type TenantContext,
} from "./tenant.ts";
import {
	TenantDatabaseConfigError,
	type TenantDatabaseBindings,
	withTenantDb,
} from "./tenant-router.ts";

export const SALES_REPORT_WORKFLOW_NAME = "learn-mcp-step-13-generate-sales-report";
export const SALES_REPORT_PAGE_SIZE = 50;
// Cap pages so one run can never exceed the Workers Free daily 3,000-step allowance.
export const MAX_REPORT_PAGES = 200;
export const MAX_FAILURE_REASON_LENGTH = 500;
export const APPROVAL_EVENT_TYPE = "report-approval";
// 2 days fits inside Workers Free's 3-day Workflow instance state retention.
export const APPROVAL_WAIT_TIMEOUT = "2 days";
export const APPROVAL_TIMEOUT_REASON =
	"Approval wait timed out after 2 days before a company admin approved this report.";

export const REPORT_STEP_CONFIG: WorkflowStepConfig = {
	retries: {
		limit: 3,
		delay: "10 seconds",
		backoff: "exponential",
	},
	timeout: "30 seconds",
};

// ---- Zod schemas ----

export const SalesReportTenantEnvelopeSchema = z
	.object({
		orgId: z.string().min(1).max(128),
		userId: z.string().min(1).max(128),
		requestId: z.string().min(1).max(128),
	})
	.strict();

export const SalesReportParamsSchema = z
	.object({
		envelope: SalesReportTenantEnvelopeSchema,
		reportId: z
			.string()
			.min(1)
			.max(128)
			.regex(/^[a-zA-Z0-9._-]+$/, "reportId must contain only letters, digits, '.', '_', or '-'."),
		year: z.number().int().min(2000).max(2100),
		pageSize: z.number().int().min(1).max(500).optional(),
	})
	.strict();

export type SalesReportParams = z.output<typeof SalesReportParamsSchema>;

export const PageCursorSchema = z
	.object({
		orderDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
		orderId: z.string().min(1).max(128),
	})
	.strict();

export type PageCursor = z.output<typeof PageCursorSchema>;

export const ApprovalEventPayloadSchema = z
	.object({
		approverUserId: z.string().min(1).max(128),
		approvedAt: z.string().min(1).max(64),
		note: z.string().max(300).optional(),
	})
	.strict();

export type ApprovalEventPayload = z.output<typeof ApprovalEventPayloadSchema>;

export interface MonthTotal {
	month: string;
	orders_count: number;
	revenue_cents: number;
	revenue: string;
}

export interface ProductTotal {
	product_id: string;
	product_name: string;
	sku: string;
	units_sold: number;
	revenue_cents: number;
	revenue: string;
}

export interface CustomerTotal {
	customer_id: string;
	customer_name: string;
	orders_count: number;
	revenue_cents: number;
	revenue: string;
}

export interface StoredPageRollup {
	page_index: number;
	orders_count: number;
	cancelled_count: number;
	revenue_cents: number;
	by_month: Array<{ month: string; orders_count: number; revenue_cents: number }>;
	by_product: Array<{
		product_id: string;
		product_name: string;
		sku: string;
		units_sold: number;
		revenue_cents: number;
	}>;
	by_customer: Array<{
		customer_id: string;
		customer_name: string;
		orders_count: number;
		revenue_cents: number;
	}>;
}

export interface SalesReportSummary {
	year: number;
	total_orders: number;
	cancelled_orders: number;
	total_revenue_cents: number;
	total_revenue: string;
	by_month: MonthTotal[];
	by_product: ProductTotal[];
	by_customer: CustomerTotal[];
}

export interface InitStepResult {
	reportId: string;
	year: number;
	pageSize: number;
	status: string;
}

export interface CountOrdersStepResult {
	totalOrders: number;
	expectedPages: number;
}

export interface PageStepResult {
	pageIndex: number;
	rowsProcessed: number;
	nextCursor: PageCursor | null;
	done: boolean;
}

export interface FinalizeStepResult {
	reportId: string;
	status: string;
	totalOrders: number;
	cancelledOrders: number;
	totalRevenue: string;
	monthCount: number;
	productCount: number;
	customerCount: number;
	approvedBy?: string | null;
	reason?: string | null;
}

export interface PublishStepResult {
	reportId: string;
	status: "published" | "refused";
	approvedBy: string | null;
	reason: string | null;
}

export type TenantDbScope = Pick<TenantContext, "orgId" | "tier" | "databaseBinding">;

export type WorkflowRunWithTenantDb = <T>(
	ctx: TenantDbScope,
	fn: (client: Client) => Promise<T>,
) => Promise<T>;

export type StarterAuthorityCheck =
	| { ok: true; ctx: TenantContext }
	| { ok: false; scope: TenantDbScope | null; reason: string };

export type PublishAuthorityCheck =
	| { ok: true; approverCtx: TenantContext; starterCtx: TenantContext }
	| { ok: false; scope: TenantDbScope | null; reason: string };

export interface SalesReportWorkflowDeps {
	authDb: D1Database;
	dbBindings: TenantDatabaseBindings;
	checkStarterAuthority?: (
		envelope: SalesReportParams["envelope"],
	) => Promise<StarterAuthorityCheck>;
	checkPublishAuthority?: (
		envelope: SalesReportParams["envelope"],
		approverUserId: string,
	) => Promise<PublishAuthorityCheck>;
	lookupCompanyScope?: (orgId: string) => Promise<TenantDbScope | null>;
	runWithTenantDb?: WorkflowRunWithTenantDb;
	logger?: Pick<Console, "log" | "warn" | "error">;
}

/** Minimal WorkflowStep surface needed by the orchestrator (and easy to test). */
export interface WorkflowStepLike {
	do<T>(name: string, config: WorkflowStepConfig, callback: () => Promise<T>): Promise<T>;
	do<T>(name: string, callback: () => Promise<T>): Promise<T>;
	waitForEvent(
		name: string,
		options: { type: string; timeout?: string | number },
	): Promise<{ payload: unknown; timestamp: Date; type: string }>;
}

/** Env subset required by GenerateSalesReportWorkflow. */
export interface SalesReportWorkflowEnv extends TenantDatabaseBindings {
	AUTH_DB: D1Database;
}

// ---- Formatting & safety helpers ----

export function formatCents(cents: number): string {
	const safe = Math.trunc(Number.isFinite(cents) ? cents : 0);
	const sign = safe < 0 ? "-" : "";
	const abs = Math.abs(safe);
	const whole = Math.floor(abs / 100);
	const frac = String(abs % 100).padStart(2, "0");
	return `${sign}${whole}.${frac}`;
}

export function sanitizeFailureReason(raw: unknown): string {
	const message = raw instanceof Error ? raw.message : String(raw);
	const cleaned = message
		.replace(/postgres(?:ql)?:\/\/\S+/gi, "[redacted-url]")
		.replace(/[\r\n\t]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!cleaned) {
		return "Sales report generation failed unexpectedly. Start a new report run to retry.";
	}
	return cleaned.length > MAX_FAILURE_REASON_LENGTH
		? `${cleaned.slice(0, MAX_FAILURE_REASON_LENGTH - 3)}...`
		: cleaned;
}

function toSafeInt(value: unknown): number {
	if (typeof value === "number" && Number.isFinite(value)) {
		return Math.trunc(value);
	}
	if (typeof value === "string" && value.trim() !== "") {
		const parsed = Number.parseInt(value, 10);
		if (Number.isFinite(parsed)) {
			return parsed;
		}
	}
	return 0;
}

function yearBounds(year: number): { startDate: string; endDate: string } {
	return {
		startDate: `${year}-01-01`,
		endDate: `${year + 1}-01-01`,
	};
}

function normalizeIsoDate(value: unknown): string {
	if (value instanceof Date) {
		return value.toISOString().slice(0, 10);
	}
	return String(value ?? "").slice(0, 10);
}

// ---- Default D1 authority helper ----

async function defaultCheckStarterAuthority(
	authDb: D1Database,
	envelope: SalesReportParams["envelope"],
): Promise<StarterAuthorityCheck> {
	const resolved = await resolveTenantContext(
		authDb,
		{ sub: envelope.userId, org_id: envelope.orgId },
		envelope.requestId,
	);
	if (!resolved.ok) {
		const scope = await resolveCompanyDbContext(authDb, envelope.orgId);
		return {
			ok: false,
			scope,
			reason: "Report starter is no longer a member of this company.",
		};
	}
	return { ok: true, ctx: resolved.ctx };
}

async function defaultCheckPublishAuthority(
	authDb: D1Database,
	envelope: SalesReportParams["envelope"],
	approverUserId: string,
): Promise<PublishAuthorityCheck> {
	const approver = await resolveTenantContext(
		authDb,
		{ sub: approverUserId, org_id: envelope.orgId },
		envelope.requestId,
	);
	if (!approver.ok) {
		const scope = await resolveCompanyDbContext(authDb, envelope.orgId);
		return {
			ok: false,
			scope,
			reason: "Report refused: the approver is no longer a member of this company.",
		};
	}
	if (requireAdminRole(approver.ctx) !== null) {
		return {
			ok: false,
			scope: {
				orgId: approver.ctx.orgId,
				tier: approver.ctx.tier,
				databaseBinding: approver.ctx.databaseBinding,
			},
			reason: "Report refused: the approver is no longer an admin of this company.",
		};
	}

	const starter = await resolveTenantContext(
		authDb,
		{ sub: envelope.userId, org_id: envelope.orgId },
		envelope.requestId,
	);
	if (!starter.ok) {
		return {
			ok: false,
			scope: {
				orgId: approver.ctx.orgId,
				tier: approver.ctx.tier,
				databaseBinding: approver.ctx.databaseBinding,
			},
			reason: "Report refused: the user who started this report is no longer a member of this company.",
		};
	}

	return { ok: true, approverCtx: approver.ctx, starterCtx: starter.ctx };
}

function resolveRunner(deps: SalesReportWorkflowDeps): WorkflowRunWithTenantDb {
	return (
		deps.runWithTenantDb ??
		((scope, fn) => withTenantDb(scope, deps.dbBindings, fn))
	);
}

async function resolveVerifiedScope(
	deps: SalesReportWorkflowDeps,
	envelope: SalesReportParams["envelope"],
): Promise<TenantContext> {
	const check = deps.checkStarterAuthority
		? await deps.checkStarterAuthority(envelope)
		: await defaultCheckStarterAuthority(deps.authDb, envelope);
	if (!check.ok) {
		throw new NonRetryableError(check.reason);
	}
	return check.ctx;
}

// ---- Step 1: Initialize report row (idempotent upsert) ----

/**
 * Verify the run starter is still a member of the tenant company and upsert the
 * owning `public.sales_reports` row. Safe to retry because `PRIMARY KEY (org_id, report_id)`
 * prevents duplicates and never regresses an already-finished or refused report.
 */
export async function initSalesReportStep(
	params: SalesReportParams,
	deps: SalesReportWorkflowDeps,
): Promise<InitStepResult> {
	const pageSize = params.pageSize ?? SALES_REPORT_PAGE_SIZE;
	const runWithDb = resolveRunner(deps);

	const check = deps.checkStarterAuthority
		? await deps.checkStarterAuthority(params.envelope)
		: await defaultCheckStarterAuthority(deps.authDb, params.envelope);

	if (!check.ok) {
		// Record the refusal in the company's assigned DB if the company still exists,
		// without granting user access or falling back across tenant tiers.
		if (check.scope) {
			try {
				await runWithDb(check.scope, async (client) => {
					await client.query(
						`INSERT INTO public.sales_reports (
							org_id, report_id, created_by, report_year, status, current_step,
							failure_reason, finished_at, updated_at
						) VALUES ($1, $2, $3, $4, 'refused', 'init-report', $5, NOW(), NOW())
						ON CONFLICT (org_id, report_id) DO UPDATE SET
							status = CASE
								WHEN public.sales_reports.status IN ('completed', 'published') THEN public.sales_reports.status
								ELSE 'refused'
							END,
							current_step = CASE
								WHEN public.sales_reports.status IN ('completed', 'published') THEN public.sales_reports.current_step
								ELSE 'init-report'
							END,
							failure_reason = CASE
								WHEN public.sales_reports.status IN ('completed', 'published') THEN public.sales_reports.failure_reason
								ELSE EXCLUDED.failure_reason
							END,
							finished_at = COALESCE(public.sales_reports.finished_at, NOW()),
							updated_at = NOW()`,
						[
							params.envelope.orgId,
							params.reportId,
							params.envelope.userId,
							params.year,
							sanitizeFailureReason(check.reason),
						],
					);
				});
			} catch (dbError) {
				if (!(dbError instanceof TenantDatabaseConfigError)) {
					(deps.logger ?? console).warn("sales_report: could not persist refusal", {
						reportId: params.reportId,
						orgId: params.envelope.orgId,
					});
				}
			}
		}
		throw new NonRetryableError(check.reason);
	}

	const row = await runWithDb(check.ctx, async (client) => {
		const res = await client.query<{ status: string }>(
			`INSERT INTO public.sales_reports (
				org_id, report_id, created_by, report_year, status, current_step, updated_at
			) VALUES ($1, $2, $3, $4, 'running', 'init-report', NOW())
			ON CONFLICT (org_id, report_id) DO UPDATE SET
				status = CASE
					WHEN public.sales_reports.status IN ('completed', 'awaiting_approval', 'published', 'refused', 'timed_out')
						THEN public.sales_reports.status
					ELSE 'running'
				END,
				current_step = CASE
					WHEN public.sales_reports.status IN ('completed', 'awaiting_approval', 'published', 'refused', 'timed_out')
						THEN public.sales_reports.current_step
					ELSE 'init-report'
				END,
				failure_reason = CASE
					WHEN public.sales_reports.status IN ('completed', 'awaiting_approval', 'published', 'refused', 'timed_out')
						THEN public.sales_reports.failure_reason
					ELSE NULL
				END,
				updated_at = NOW()
			RETURNING status`,
			[check.ctx.orgId, params.reportId, check.ctx.userId, params.year],
		);
		return res.rows[0] ?? { status: "running" };
	});

	return {
		reportId: params.reportId,
		year: params.year,
		pageSize,
		status: row.status,
	};
}

// ---- Step 2: Count year orders (read-only, idempotent) ----

/**
 * Count all orders in the requested calendar year for this company.
 * Safe to retry because it is a pure read-only aggregation.
 */
export async function countYearOrdersStep(
	params: SalesReportParams,
	pageSize: number,
	deps: SalesReportWorkflowDeps,
): Promise<CountOrdersStepResult> {
	const ctx = await resolveVerifiedScope(deps, params.envelope);
	const runWithDb = resolveRunner(deps);
	const { startDate, endDate } = yearBounds(params.year);

	const totalOrders = await runWithDb(ctx, async (client) => {
		const res = await client.query<{ total: string | number }>(
			`SELECT COUNT(*)::int AS total
			 FROM public.orders
			 WHERE org_id = $1
			   AND order_date >= $2::date
			   AND order_date < $3::date`,
			[ctx.orgId, startDate, endDate],
		);
		return toSafeInt(res.rows[0]?.total);
	});

	const expectedPages = totalOrders === 0 ? 0 : Math.ceil(totalOrders / pageSize);
	if (expectedPages > MAX_REPORT_PAGES) {
		throw new NonRetryableError(
			`Report for ${params.year} spans ${expectedPages} pages, which exceeds the cap of ${MAX_REPORT_PAGES} pages per run.`,
		);
	}

	return { totalOrders, expectedPages };
}

// ---- Step 3: Read & aggregate one keyset page (idempotent slot upsert) ----

interface RawOrderRow {
	order_id: string;
	order_date: string | Date;
	status: string;
	customer_id: string;
	customer_name: string;
}

interface RawOrderItemRow {
	order_id: string;
	product_id: string;
	product_name: string;
	sku: string;
	quantity: string | number;
	line_cents: string | number;
}

/**
 * Read one deterministic keyset-ordered page of orders for `params.year`, compute
 * partial totals by month, product, and customer, and upsert them into
 * `public.sales_report_pages` keyed by `(org_id, report_id, page_index)`.
 *
 * Returns only `{ pageIndex, rowsProcessed, nextCursor, done }` so raw order rows
 * never sit inside Workflow state. Safe to retry because re-running overwrites the
 * exact same `(org_id, report_id, page_index)` slot instead of appending duplicates.
 */
export async function readOrdersPageStep(
	params: SalesReportParams,
	pageIndex: number,
	pageSize: number,
	cursor: PageCursor | null,
	deps: SalesReportWorkflowDeps,
): Promise<PageStepResult> {
	const ctx = await resolveVerifiedScope(deps, params.envelope);
	const runWithDb = resolveRunner(deps);
	const { startDate, endDate } = yearBounds(params.year);
	const stepName = `read-orders-page-${pageIndex}`;

	return runWithDb(ctx, async (client) => {
		const orderQuery = cursor
			? `SELECT o.order_id, o.order_date, o.status, o.customer_id, c.name AS customer_name
			   FROM public.orders o
			   INNER JOIN public.customers c
			     ON c.org_id = o.org_id AND c.customer_id = o.customer_id
			   WHERE o.org_id = $1
			     AND o.order_date >= $2::date
			     AND o.order_date < $3::date
			     AND (o.order_date, o.order_id) > ($4::date, $5)
			   ORDER BY o.order_date ASC, o.order_id ASC
			   LIMIT $6`
			: `SELECT o.order_id, o.order_date, o.status, o.customer_id, c.name AS customer_name
			   FROM public.orders o
			   INNER JOIN public.customers c
			     ON c.org_id = o.org_id AND c.customer_id = o.customer_id
			   WHERE o.org_id = $1
			     AND o.order_date >= $2::date
			     AND o.order_date < $3::date
			   ORDER BY o.order_date ASC, o.order_id ASC
			   LIMIT $4`;

		const orderValues = cursor
			? [ctx.orgId, startDate, endDate, cursor.orderDate, cursor.orderId, pageSize + 1]
			: [ctx.orgId, startDate, endDate, pageSize + 1];

		const orderRes = await client.query<RawOrderRow>(orderQuery, orderValues);
		const hasMore = orderRes.rows.length > pageSize;
		const pageOrders = orderRes.rows.slice(0, pageSize);

		const activeOrderMap = new Map<
			string,
			{ month: string; customer_id: string; customer_name: string }
		>();
		const byMonth = new Map<string, { month: string; orders_count: number; revenue_cents: number }>();
		const byCustomer = new Map<
			string,
			{ customer_id: string; customer_name: string; orders_count: number; revenue_cents: number }
		>();
		const byProduct = new Map<
			string,
			{ product_id: string; product_name: string; sku: string; units_sold: number; revenue_cents: number }
		>();

		let ordersCount = 0;
		let cancelledCount = 0;
		let revenueCents = 0;

		for (const order of pageOrders) {
			if (order.status === "cancelled") {
				cancelledCount += 1;
				continue;
			}
			const isoDate = normalizeIsoDate(order.order_date);
			const month = isoDate.slice(0, 7);
			ordersCount += 1;
			activeOrderMap.set(order.order_id, {
				month,
				customer_id: order.customer_id,
				customer_name: order.customer_name,
			});

			const mEntry = byMonth.get(month) ?? { month, orders_count: 0, revenue_cents: 0 };
			mEntry.orders_count += 1;
			byMonth.set(month, mEntry);

			const cEntry = byCustomer.get(order.customer_id) ?? {
				customer_id: order.customer_id,
				customer_name: order.customer_name,
				orders_count: 0,
				revenue_cents: 0,
			};
			cEntry.orders_count += 1;
			byCustomer.set(order.customer_id, cEntry);
		}

		const activeOrderIds = [...activeOrderMap.keys()];
		if (activeOrderIds.length > 0) {
			const itemsRes = await client.query<RawOrderItemRow>(
				`SELECT
					oi.order_id,
					oi.product_id,
					p.name AS product_name,
					p.sku,
					oi.quantity,
					(ROUND(oi.unit_price * 100)::bigint * oi.quantity) AS line_cents
				 FROM public.order_items oi
				 INNER JOIN public.products p
				   ON p.org_id = oi.org_id AND p.product_id = oi.product_id
				 WHERE oi.org_id = $1
				   AND oi.order_id = ANY($2::text[])`,
				[ctx.orgId, activeOrderIds],
			);

			for (const item of itemsRes.rows) {
				const orderInfo = activeOrderMap.get(item.order_id);
				if (!orderInfo) {
					continue;
				}
				const qty = toSafeInt(item.quantity);
				const lineCents = toSafeInt(item.line_cents);
				revenueCents += lineCents;

				const mEntry = byMonth.get(orderInfo.month);
				if (mEntry) {
					mEntry.revenue_cents += lineCents;
				}

				const cEntry = byCustomer.get(orderInfo.customer_id);
				if (cEntry) {
					cEntry.revenue_cents += lineCents;
				}

				const pEntry = byProduct.get(item.product_id) ?? {
					product_id: item.product_id,
					product_name: item.product_name,
					sku: item.sku,
					units_sold: 0,
					revenue_cents: 0,
				};
				pEntry.units_sold += qty;
				pEntry.revenue_cents += lineCents;
				byProduct.set(item.product_id, pEntry);
			}
		}

		await client.query(
			`INSERT INTO public.sales_report_pages (
				org_id, report_id, page_index, orders_count, cancelled_count, revenue_cents,
				by_month_json, by_product_json, by_customer_json, updated_at
			) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb, NOW())
			ON CONFLICT (org_id, report_id, page_index) DO UPDATE SET
				orders_count = EXCLUDED.orders_count,
				cancelled_count = EXCLUDED.cancelled_count,
				revenue_cents = EXCLUDED.revenue_cents,
				by_month_json = EXCLUDED.by_month_json,
				by_product_json = EXCLUDED.by_product_json,
				by_customer_json = EXCLUDED.by_customer_json,
				updated_at = NOW()`,
			[
				ctx.orgId,
				params.reportId,
				pageIndex,
				ordersCount,
				cancelledCount,
				revenueCents,
				JSON.stringify([...byMonth.values()]),
				JSON.stringify([...byProduct.values()]),
				JSON.stringify([...byCustomer.values()]),
			],
		);

		await client.query(
			`UPDATE public.sales_reports
			 SET current_step = $3, updated_at = NOW()
			 WHERE org_id = $1 AND report_id = $2 AND status = 'running'`,
			[ctx.orgId, params.reportId, stepName],
		);

		const lastOrder = pageOrders.at(-1);
		const nextCursor =
			hasMore && lastOrder
				? {
						orderDate: normalizeIsoDate(lastOrder.order_date),
						orderId: lastOrder.order_id,
					}
				: null;

		return {
			pageIndex,
			rowsProcessed: pageOrders.length,
			nextCursor,
			done: !hasMore || !lastOrder,
		};
	});
}

// ---- Pure rollup merger & Step 4: Compute totals and save report ----

/**
 * Deterministically merge all per-page rollups into the final report summary.
 * Pure function with integer-cent arithmetic so retries always yield identical totals.
 */
export function computeTotalsFromPages(
	year: number,
	pages: ReadonlyArray<StoredPageRollup>,
): SalesReportSummary {
	const monthMap = new Map<string, { month: string; orders_count: number; revenue_cents: number }>();
	const productMap = new Map<
		string,
		{ product_id: string; product_name: string; sku: string; units_sold: number; revenue_cents: number }
	>();
	const customerMap = new Map<
		string,
		{ customer_id: string; customer_name: string; orders_count: number; revenue_cents: number }
	>();

	let totalOrders = 0;
	let cancelledOrders = 0;
	let totalRevenueCents = 0;

	for (const page of pages) {
		totalOrders += page.orders_count;
		cancelledOrders += page.cancelled_count;
		totalRevenueCents += page.revenue_cents;

		for (const row of page.by_month) {
			const existing = monthMap.get(row.month) ?? {
				month: row.month,
				orders_count: 0,
				revenue_cents: 0,
			};
			existing.orders_count += row.orders_count;
			existing.revenue_cents += row.revenue_cents;
			monthMap.set(row.month, existing);
		}

		for (const row of page.by_product) {
			const existing = productMap.get(row.product_id) ?? {
				product_id: row.product_id,
				product_name: row.product_name,
				sku: row.sku,
				units_sold: 0,
				revenue_cents: 0,
			};
			existing.units_sold += row.units_sold;
			existing.revenue_cents += row.revenue_cents;
			productMap.set(row.product_id, existing);
		}

		for (const row of page.by_customer) {
			const existing = customerMap.get(row.customer_id) ?? {
				customer_id: row.customer_id,
				customer_name: row.customer_name,
				orders_count: 0,
				revenue_cents: 0,
			};
			existing.orders_count += row.orders_count;
			existing.revenue_cents += row.revenue_cents;
			customerMap.set(row.customer_id, existing);
		}
	}

	const by_month: MonthTotal[] = [...monthMap.values()]
		.sort((a, b) => a.month.localeCompare(b.month))
		.map((m) => ({
			...m,
			revenue: formatCents(m.revenue_cents),
		}));

	const by_product: ProductTotal[] = [...productMap.values()]
		.sort((a, b) => b.revenue_cents - a.revenue_cents || a.product_id.localeCompare(b.product_id))
		.map((p) => ({
			...p,
			revenue: formatCents(p.revenue_cents),
		}));

	const by_customer: CustomerTotal[] = [...customerMap.values()]
		.sort((a, b) => b.revenue_cents - a.revenue_cents || a.customer_id.localeCompare(b.customer_id))
		.map((c) => ({
			...c,
			revenue: formatCents(c.revenue_cents),
		}));

	return {
		year,
		total_orders: totalOrders,
		cancelled_orders: cancelledOrders,
		total_revenue_cents: totalRevenueCents,
		total_revenue: formatCents(totalRevenueCents),
		by_month,
		by_product,
		by_customer,
	};
}

interface RawPageRow {
	page_index: number | string;
	orders_count: number | string;
	cancelled_count: number | string;
	revenue_cents: number | string;
	by_month_json: StoredPageRollup["by_month"];
	by_product_json: StoredPageRollup["by_product"];
	by_customer_json: StoredPageRollup["by_customer"];
}

/**
 * Aggregate every saved page rollup from `public.sales_report_pages` and save the
 * finished summary onto `public.sales_reports`. Safe to retry because it recomputes
 * totals from committed page rows and never overwrites already-approved/published rows.
 */
export async function computeAndSaveReportStep(
	params: SalesReportParams,
	deps: SalesReportWorkflowDeps,
): Promise<FinalizeStepResult> {
	const ctx = await resolveVerifiedScope(deps, params.envelope);
	const runWithDb = resolveRunner(deps);

	return runWithDb(ctx, async (client) => {
		const pageRows = await client.query<RawPageRow>(
			`SELECT
				page_index,
				orders_count,
				cancelled_count,
				revenue_cents,
				by_month_json,
				by_product_json,
				by_customer_json
			 FROM public.sales_report_pages
			 WHERE org_id = $1 AND report_id = $2
			 ORDER BY page_index ASC`,
			[ctx.orgId, params.reportId],
		);

		const pages: StoredPageRollup[] = pageRows.rows.map((row) => ({
			page_index: toSafeInt(row.page_index),
			orders_count: toSafeInt(row.orders_count),
			cancelled_count: toSafeInt(row.cancelled_count),
			revenue_cents: toSafeInt(row.revenue_cents),
			by_month: Array.isArray(row.by_month_json) ? row.by_month_json : [],
			by_product: Array.isArray(row.by_product_json) ? row.by_product_json : [],
			by_customer: Array.isArray(row.by_customer_json) ? row.by_customer_json : [],
		}));

		const summary = computeTotalsFromPages(params.year, pages);

		const updateRes = await client.query<{ status: string }>(
			`UPDATE public.sales_reports
			 SET total_orders = $3,
			     total_revenue = $4::numeric(14, 2),
			     summary_json = $5::jsonb,
			     status = 'awaiting_approval',
			     current_step = 'wait-for-approval',
			     failure_reason = NULL,
			     finished_at = NULL,
			     updated_at = NOW()
			 WHERE org_id = $1
			   AND report_id = $2
			   AND status IN ('running', 'failed')
			 RETURNING status`,
			[
				ctx.orgId,
				params.reportId,
				summary.total_orders,
				summary.total_revenue,
				JSON.stringify(summary),
			],
		);

		const status = updateRes.rows[0]?.status ?? "awaiting_approval";
		return {
			reportId: params.reportId,
			status,
			totalOrders: summary.total_orders,
			cancelledOrders: summary.cancelled_orders,
			totalRevenue: summary.total_revenue,
			monthCount: summary.by_month.length,
			productCount: summary.by_product.length,
			customerCount: summary.by_customer.length,
		};
	});
}

// ---- Step 5b & 6: Timeout persistence and runtime-authorized publish ----

export async function markReportTimedOutStep(
	params: SalesReportParams,
	deps: SalesReportWorkflowDeps,
): Promise<void> {
	const runWithDb = resolveRunner(deps);
	const scope = deps.lookupCompanyScope
		? await deps.lookupCompanyScope(params.envelope.orgId)
		: await resolveCompanyDbContext(deps.authDb, params.envelope.orgId);
	if (!scope) {
		return;
	}

	await runWithDb(scope, async (client) => {
		await client.query(
			`UPDATE public.sales_reports
			 SET status = CASE
			       WHEN status IN ('completed', 'published', 'refused') THEN status
			       ELSE 'timed_out'
			     END,
			     current_step = CASE
			       WHEN status IN ('completed', 'published', 'refused') THEN current_step
			       ELSE 'wait-for-approval'
			     END,
			     failure_reason = CASE
			       WHEN status IN ('completed', 'published', 'refused') THEN failure_reason
			       ELSE $3
			     END,
			     finished_at = COALESCE(finished_at, NOW()),
			     updated_at = NOW()
			 WHERE org_id = $1 AND report_id = $2`,
			[params.envelope.orgId, params.reportId, APPROVAL_TIMEOUT_REASON],
		);
	});
}

/**
 * Re-check live D1 authority right before publishing:
 *   1. The approver must STILL be an admin/owner of this company.
 *   2. The user who started the run must STILL be a member of this company.
 * If either right is gone, record `status = 'refused'` with a clear reason and
 * do not publish. Guarded by `status = 'awaiting_approval'` so retries are idempotent.
 */
export async function publishReportStep(
	params: SalesReportParams,
	rawApprovalPayload: unknown,
	deps: SalesReportWorkflowDeps,
): Promise<PublishStepResult> {
	const runWithDb = resolveRunner(deps);
	const parsedPayload = ApprovalEventPayloadSchema.safeParse(rawApprovalPayload);

	if (!parsedPayload.success) {
		const scope = deps.lookupCompanyScope
			? await deps.lookupCompanyScope(params.envelope.orgId)
			: await resolveCompanyDbContext(deps.authDb, params.envelope.orgId);
		const reason = "Report refused: approval event payload was invalid.";
		if (scope) {
			await runWithDb(scope, async (client) => {
				await client.query(
					`UPDATE public.sales_reports
					 SET status = CASE WHEN status IN ('published', 'completed') THEN status ELSE 'refused' END,
					     current_step = CASE WHEN status IN ('published', 'completed') THEN current_step ELSE 'publish-report' END,
					     failure_reason = CASE WHEN status IN ('published', 'completed') THEN failure_reason ELSE $3 END,
					     finished_at = COALESCE(finished_at, NOW()),
					     updated_at = NOW()
					 WHERE org_id = $1 AND report_id = $2`,
					[params.envelope.orgId, params.reportId, reason],
				);
			});
		}
		return { reportId: params.reportId, status: "refused", approvedBy: null, reason };
	}

	const payload = parsedPayload.data;
	const check = deps.checkPublishAuthority
		? await deps.checkPublishAuthority(params.envelope, payload.approverUserId)
		: await defaultCheckPublishAuthority(deps.authDb, params.envelope, payload.approverUserId);

	if (!check.ok) {
		const reason = sanitizeFailureReason(check.reason);
		if (check.scope) {
			await runWithDb(check.scope, async (client) => {
				await client.query(
					`UPDATE public.sales_reports
					 SET status = CASE WHEN status IN ('published', 'completed') THEN status ELSE 'refused' END,
					     current_step = CASE WHEN status IN ('published', 'completed') THEN current_step ELSE 'publish-report' END,
					     failure_reason = CASE WHEN status IN ('published', 'completed') THEN failure_reason ELSE $3 END,
					     finished_at = COALESCE(finished_at, NOW()),
					     updated_at = NOW()
					 WHERE org_id = $1 AND report_id = $2`,
					[params.envelope.orgId, params.reportId, reason],
				);
			});
		}
		return { reportId: params.reportId, status: "refused", approvedBy: null, reason };
	}

	return runWithDb(check.approverCtx, async (client) => {
		const updateRes = await client.query<{ status: string; approved_by: string | null }>(
			`UPDATE public.sales_reports
			 SET status = 'published',
			     current_step = 'published',
			     approved_by = $3,
			     approved_at = NOW(),
			     published_at = NOW(),
			     failure_reason = NULL,
			     finished_at = COALESCE(finished_at, NOW()),
			     updated_at = NOW()
			 WHERE org_id = $1
			   AND report_id = $2
			   AND status = 'awaiting_approval'
			 RETURNING status, approved_by`,
			[check.approverCtx.orgId, params.reportId, check.approverCtx.userId],
		);

		if (updateRes.rows[0]) {
			return {
				reportId: params.reportId,
				status: "published" as const,
				approvedBy: updateRes.rows[0].approved_by ?? check.approverCtx.userId,
				reason: null,
			};
		}

		// Idempotent replay: read the already-committed terminal status instead of double-publishing.
		const existingRes = await client.query<{
			status: string;
			approved_by: string | null;
			failure_reason: string | null;
		}>(
			`SELECT status, approved_by, failure_reason
			 FROM public.sales_reports
			 WHERE org_id = $1 AND report_id = $2
			 LIMIT 1`,
			[check.approverCtx.orgId, params.reportId],
		);
		const existing = existingRes.rows[0];
		if (existing?.status === "published") {
			return {
				reportId: params.reportId,
				status: "published" as const,
				approvedBy: existing.approved_by,
				reason: null,
			};
		}
		return {
			reportId: params.reportId,
			status: "refused" as const,
			approvedBy: null,
			reason: existing?.failure_reason ?? "Report is no longer awaiting approval.",
		};
	});
}

// ---- Failure persistence helper ----

export async function markReportFailedStep(
	params: SalesReportParams,
	failedStep: string,
	error: unknown,
	deps: SalesReportWorkflowDeps,
): Promise<void> {
	const runWithDb = resolveRunner(deps);
	const scope = deps.lookupCompanyScope
		? await deps.lookupCompanyScope(params.envelope.orgId)
		: await resolveCompanyDbContext(deps.authDb, params.envelope.orgId);
	if (!scope) {
		return;
	}

	const reason = sanitizeFailureReason(error);
	try {
		await runWithDb(scope, async (client) => {
			await client.query(
				`UPDATE public.sales_reports
				 SET status = CASE
				       WHEN status IN ('completed', 'awaiting_approval', 'published', 'refused', 'timed_out')
				         THEN status
				       ELSE 'failed'
				     END,
				     current_step = CASE
				       WHEN status IN ('completed', 'awaiting_approval', 'published', 'refused', 'timed_out')
				         THEN current_step
				       ELSE $3
				     END,
				     failure_reason = CASE
				       WHEN status IN ('completed', 'awaiting_approval', 'published', 'refused', 'timed_out')
				         THEN failure_reason
				       ELSE $4
				     END,
				     finished_at = COALESCE(finished_at, NOW()),
				     updated_at = NOW()
				 WHERE org_id = $1 AND report_id = $2`,
				[params.envelope.orgId, params.reportId, failedStep.slice(0, 100), reason],
			);
		});
	} catch (persistError) {
		(deps.logger ?? console).warn("sales_report: could not persist failure status", {
			reportId: params.reportId,
			orgId: params.envelope.orgId,
			failedStep,
			error: sanitizeFailureReason(persistError),
		});
	}
}

// ---- Orchestrator (shared by WorkflowEntrypoint and tests) ----

export async function runGenerateSalesReport(
	rawParams: unknown,
	step: WorkflowStepLike,
	deps: SalesReportWorkflowDeps,
): Promise<FinalizeStepResult> {
	const parsed = SalesReportParamsSchema.safeParse(rawParams);
	if (!parsed.success) {
		throw new NonRetryableError(`Invalid sales report params: ${parsed.error.message}`);
	}
	const params = parsed.data;
	let currentStep = "init-report";

	try {
		const init = await step.do("init-report", REPORT_STEP_CONFIG, () =>
			initSalesReportStep(params, deps),
		);

		currentStep = "count-year-orders";
		const counts = await step.do("count-year-orders", REPORT_STEP_CONFIG, () =>
			countYearOrdersStep(params, init.pageSize, deps),
		);

		if (counts.totalOrders > 0) {
			let cursor: PageCursor | null = null;
			for (let pageIndex = 0; pageIndex < MAX_REPORT_PAGES; pageIndex += 1) {
				const stepName = `read-orders-page-${pageIndex}`;
				currentStep = stepName;
				const cursorForStep: PageCursor | null = cursor;
				const pageResult: PageStepResult = await step.do<PageStepResult>(
					stepName,
					REPORT_STEP_CONFIG,
					() => readOrdersPageStep(params, pageIndex, init.pageSize, cursorForStep, deps),
				);
				if (pageResult.done || !pageResult.nextCursor) {
					break;
				}
				cursor = pageResult.nextCursor;
			}
		}

		currentStep = "compute-totals-and-save-report";
		const computed: FinalizeStepResult = await step.do<FinalizeStepResult>(
			"compute-totals-and-save-report",
			REPORT_STEP_CONFIG,
			() => computeAndSaveReportStep(params, deps),
		);

		currentStep = "wait-for-approval";
		let approvalEvent: { payload: unknown; timestamp: Date; type: string };
		try {
			approvalEvent = await step.waitForEvent("wait-for-approval", {
				type: APPROVAL_EVENT_TYPE,
				timeout: APPROVAL_WAIT_TIMEOUT,
			});
		} catch {
			await step.do("mark-report-timed-out", REPORT_STEP_CONFIG, async () => {
				await markReportTimedOutStep(params, deps);
				return { reportId: params.reportId, status: "timed_out" };
			});
			return {
				...computed,
				status: "timed_out",
				approvedBy: null,
				reason: APPROVAL_TIMEOUT_REASON,
			};
		}

		currentStep = "publish-report";
		const published: PublishStepResult = await step.do<PublishStepResult>(
			"publish-report",
			REPORT_STEP_CONFIG,
			() => publishReportStep(params, approvalEvent.payload, deps),
		);

		return {
			...computed,
			status: published.status,
			approvedBy: published.approvedBy,
			reason: published.reason,
		};
	} catch (error) {
		// Persist a safe plain-language failure inside a durable step before re-throwing
		// so Cloudflare Workflows also records the instance as errored.
		const failedAt = currentStep;
		await step.do("mark-report-failed", async () => {
			await markReportFailedStep(params, failedAt, error, deps);
			return { failedAt };
		});
		throw error;
	}
}

// ---- Cloudflare Workflow Entrypoint ----

export class GenerateSalesReportWorkflow extends WorkflowEntrypoint<
	SalesReportWorkflowEnv,
	SalesReportParams
> {
	override async run(
		event: Readonly<WorkflowEvent<SalesReportParams>>,
		step: WorkflowStep,
	): Promise<FinalizeStepResult> {
		return runGenerateSalesReport(event.payload, step, {
			authDb: this.env.AUTH_DB,
			dbBindings: this.env,
		});
	}
}
