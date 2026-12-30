// MCP tool helpers and Zod 4 schemas for `start_sales_report` and `get_report_status`.
// Step 13: Durable Jobs with Cloudflare Workflows.
//
// Security invariants:
//   - Neither tool ever accepts orgId or userId as input.
//   - start_sales_report passes the Step 7 TenantEnvelope inside Workflow params and
//     records the owning row in Neon BEFORE launching the instance (and marks it
//     failed if launching throws, so no row stays stuck in 'running').
//   - get_report_status checks Neon (with forced RLS via withTenantDb) FIRST and
//     refuses to call `workflow.get(reportId)` unless the run belongs to the caller's
//     company — preventing cross-tenant existence leaks.

import { z } from "zod";
import { createTenantEnvelope, requireAdminRole, type TenantContext } from "./tenant.ts";
import {
	APPROVAL_EVENT_TYPE,
	SALES_REPORT_PAGE_SIZE,
	sanitizeFailureReason,
	type ApprovalEventPayload,
	type SalesReportParams,
	type SalesReportSummary,
} from "./sales-report-workflow.ts";

export const MAX_SUMMARY_PRODUCTS = 5;
export const MAX_SUMMARY_CUSTOMERS = 5;
export const MAX_SUMMARY_MONTHS = 12;

export const REPORT_STATUSES = [
	"running",
	"completed",
	"awaiting_approval",
	"published",
	"refused",
	"timed_out",
	"failed",
] as const;

export const ReportStatusEnum = z.enum(REPORT_STATUSES);
export type ReportStatus = z.output<typeof ReportStatusEnum>;

// ---- Minimal interfaces matching Cloudflare Workflow & tenant DB runner ----

export interface SalesReportWorkflowInstanceStatus {
	status: string;
	error?: { name?: string; message?: string };
}

export interface SalesReportWorkflowHandle {
	id: string;
	status(): Promise<SalesReportWorkflowInstanceStatus>;
}

export interface SalesReportWorkflowInstanceHandle {
	status(): Promise<SalesReportWorkflowInstanceStatus>;
	sendEvent(options: { type: string; payload: ApprovalEventPayload }): Promise<void>;
}

export interface SalesReportWorkflowBinding {
	create(options: { id: string; params: SalesReportParams }): Promise<{ id: string }>;
	get(id: string): Promise<SalesReportWorkflowInstanceHandle>;
}

export interface ReportDbClient {
	query(
		sql: string,
		params?: unknown[],
	): Promise<{ rows: ReadonlyArray<Record<string, unknown>> }>;
}

export type RunReportWithTenantDb = <T>(
	fn: (client: ReportDbClient) => Promise<T>,
) => Promise<T>;

// ---- Zod 4 input/output schemas ----

export const StartSalesReportInput = z
	.object({
		year: z
			.number()
			.int()
			.min(2000)
			.max(2100)
			.describe("Calendar year (2000 to 2100) to include in the sales report."),
	})
	.strict();

export const StartSalesReportOutput = z.object({
	report_id: z.string(),
	year: z.number().int(),
	status: ReportStatusEnum,
	current_step: z.string(),
	next_action: z.string(),
});

export type StartSalesReportResult = z.output<typeof StartSalesReportOutput>;

export const GetReportStatusInput = z
	.object({
		report_id: z
			.string()
			.trim()
			.min(1)
			.max(128)
			.regex(/^[a-zA-Z0-9._-]+$/, "report_id must contain only letters, digits, '.', '_', or '-'."),
	})
	.strict();

const ShortMonthSchema = z.object({
	month: z.string(),
	orders_count: z.number().int(),
	revenue: z.string(),
});

const ShortProductSchema = z.object({
	product_id: z.string(),
	product_name: z.string(),
	sku: z.string(),
	units_sold: z.number().int(),
	revenue: z.string(),
});

const ShortCustomerSchema = z.object({
	customer_id: z.string(),
	customer_name: z.string(),
	orders_count: z.number().int(),
	revenue: z.string(),
});

export const ShortReportSummarySchema = z.object({
	year: z.number().int(),
	total_orders: z.number().int(),
	cancelled_orders: z.number().int(),
	total_revenue: z.string(),
	months_count: z.number().int(),
	products_count: z.number().int(),
	customers_count: z.number().int(),
	by_month: z.array(ShortMonthSchema),
	top_products: z.array(ShortProductSchema),
	top_customers: z.array(ShortCustomerSchema),
});

export const GetReportStatusOutput = z.object({
	report_id: z.string(),
	year: z.number().int(),
	created_by: z.string(),
	status: ReportStatusEnum,
	current_step: z.string(),
	workflow_status: z.string().nullable(),
	finished: z.boolean(),
	total_orders: z.number().int(),
	cancelled_orders: z.number().int(),
	total_revenue: z.string(),
	failure_reason: z.string().nullable(),
	next_action: z.string(),
	summary: ShortReportSummarySchema.nullable(),
});

export type GetReportStatusResult = z.output<typeof GetReportStatusOutput>;

export const ApproveReportInput = z
	.object({
		report_id: z
			.string()
			.trim()
			.min(1)
			.max(128)
			.regex(/^[a-zA-Z0-9._-]+$/, "report_id must contain only letters, digits, '.', '_', or '-'."),
		note: z
			.string()
			.trim()
			.max(300)
			.optional()
			.describe("Optional short approval note (up to 300 characters)."),
	})
	.strict();

export const ApproveReportOutput = z.object({
	report_id: z.string(),
	status: z.literal("approval_sent"),
	event_type: z.string(),
	next_action: z.string(),
});

export type ApproveReportResult = z.output<typeof ApproveReportOutput>;

export type ApproveReportOutcome =
	| { ok: true; result: ApproveReportResult }
	| { ok: false; kind: "forbidden" | "not_found" | "wrong_state"; message: string };

// ---- Helpers ----

function buildReportId(year: number): string {
	return `RPT-${year}-${crypto.randomUUID()}`;
}

function isFinishedStatus(status: ReportStatus): boolean {
	return (
		status === "completed" ||
		status === "published" ||
		status === "refused" ||
		status === "timed_out" ||
		status === "failed"
	);
}

function nextActionForStatus(status: ReportStatus, currentStep: string): string {
	switch (status) {
		case "running":
			return `Report is still running (current step: ${currentStep}). Call get_report_status again shortly.`;
		case "awaiting_approval":
			return "Report totals are ready for manager review. A company admin can approve publishing with approve_report.";
		case "completed":
		case "published":
			return "Report finished. Share the summary totals with the user.";
		case "refused":
			return "This run was refused because the required company membership or role was missing. Verify access or start a new report.";
		case "timed_out":
			return "The approval wait expired before the report was published. Call start_sales_report to start a new run.";
		case "failed":
			return `This run failed at step "${currentStep}". Call start_sales_report to start a new run.`;
	}
}

function toInt(value: unknown): number {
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

function formatMoney(value: unknown): string {
	if (typeof value === "string" && /^\d+(\.\d{1,2})?$/.test(value.trim())) {
		const num = Number(value.trim());
		return Number.isFinite(num) ? num.toFixed(2) : "0.00";
	}
	if (typeof value === "number" && Number.isFinite(value)) {
		return value.toFixed(2);
	}
	return "0.00";
}

function shapeShortSummary(rawSummary: unknown): z.output<typeof ShortReportSummarySchema> | null {
	if (!rawSummary || typeof rawSummary !== "object") {
		return null;
	}
	const s = rawSummary as Partial<SalesReportSummary>;
	const byMonth = Array.isArray(s.by_month) ? s.by_month : [];
	const byProduct = Array.isArray(s.by_product) ? s.by_product : [];
	const byCustomer = Array.isArray(s.by_customer) ? s.by_customer : [];

	return {
		year: toInt(s.year),
		total_orders: toInt(s.total_orders),
		cancelled_orders: toInt(s.cancelled_orders),
		total_revenue: formatMoney(s.total_revenue),
		months_count: byMonth.length,
		products_count: byProduct.length,
		customers_count: byCustomer.length,
		by_month: byMonth.slice(0, MAX_SUMMARY_MONTHS).map((m) => ({
			month: String(m.month),
			orders_count: toInt(m.orders_count),
			revenue: formatMoney(m.revenue),
		})),
		top_products: byProduct.slice(0, MAX_SUMMARY_PRODUCTS).map((p) => ({
			product_id: String(p.product_id),
			product_name: String(p.product_name),
			sku: String(p.sku),
			units_sold: toInt(p.units_sold),
			revenue: formatMoney(p.revenue),
		})),
		top_customers: byCustomer.slice(0, MAX_SUMMARY_CUSTOMERS).map((c) => ({
			customer_id: String(c.customer_id),
			customer_name: String(c.customer_name),
			orders_count: toInt(c.orders_count),
			revenue: formatMoney(c.revenue),
		})),
	};
}

function normalizeStatus(raw: unknown): ReportStatus {
	const value = String(raw ?? "running");
	return (REPORT_STATUSES as ReadonlyArray<string>).includes(value)
		? (value as ReportStatus)
		: "running";
}

// ---- Tool operations ----

/**
 * Create the owning row in Neon and start a `generate_sales_report` Workflow instance
 * carrying the Step 7 TenantEnvelope. Returns the run ID immediately.
 */
export async function startSalesReport(args: {
	ctx: TenantContext;
	year: number;
	workflow: SalesReportWorkflowBinding;
	runWithTenantDb: RunReportWithTenantDb;
	reportId?: string;
}): Promise<StartSalesReportResult> {
	const { ctx, year, workflow, runWithTenantDb } = args;
	const reportId = args.reportId ?? buildReportId(year);
	const envelope = createTenantEnvelope(ctx);

	// Insert the owning row BEFORE launching the Workflow so get_report_status can
	// verify company ownership immediately, even before step 1 finishes.
	await runWithTenantDb(async (client) => {
		await client.query(
			`INSERT INTO public.sales_reports (
				org_id, report_id, created_by, report_year, status, current_step, updated_at
			) VALUES ($1, $2, $3, $4, 'running', 'queued', NOW())`,
			[ctx.orgId, reportId, ctx.userId, year],
		);
	});

	const params: SalesReportParams = {
		envelope,
		reportId,
		year,
		pageSize: SALES_REPORT_PAGE_SIZE,
	};

	try {
		await workflow.create({ id: reportId, params });
	} catch (error) {
		const reason = sanitizeFailureReason(error);
		// Best-effort cleanup so the row never stays stuck as 'running' if launch fails.
		await runWithTenantDb(async (client) => {
			await client.query(
				`UPDATE public.sales_reports
				 SET status = 'failed',
				     current_step = 'start-workflow',
				     failure_reason = $3,
				     finished_at = NOW(),
				     updated_at = NOW()
				 WHERE org_id = $1 AND report_id = $2`,
				[ctx.orgId, reportId, reason],
			);
		}).catch(() => {});
		throw error;
	}

	return {
		report_id: reportId,
		year,
		status: "running",
		current_step: "queued",
		next_action: nextActionForStatus("running", "queued"),
	};
}

/**
 * Look up a report run strictly within the caller's company.
 * Returns `null` when missing or owned by another company WITHOUT calling
 * `workflow.get(reportId)`, avoiding cross-tenant existence leaks.
 */
export async function getSalesReportStatus(args: {
	ctx: TenantContext;
	reportId: string;
	workflow?: Pick<SalesReportWorkflowBinding, "get">;
	runWithTenantDb: RunReportWithTenantDb;
}): Promise<GetReportStatusResult | null> {
	const { ctx, reportId, workflow, runWithTenantDb } = args;

	const row = await runWithTenantDb(async (client) => {
		const res = await client.query(
			`SELECT
				report_id,
				created_by,
				report_year,
				status,
				current_step,
				total_orders,
				total_revenue,
				summary_json,
				failure_reason
			 FROM public.sales_reports
			 WHERE org_id = $1 AND report_id = $2
			 LIMIT 1`,
			[ctx.orgId, reportId],
		);
		return res.rows[0] ?? null;
	});

	if (!row) {
		// Never touch workflow.get() for a run ID that isn't confirmed in this company.
		return null;
	}

	const dbStatus = normalizeStatus(row.status);
	const currentStep = String(row.current_step ?? "init-report");
	let workflowStatus: string | null = null;
	let failureReason = row.failure_reason ? sanitizeFailureReason(row.failure_reason) : null;

	// Only query the Workflow engine after Neon has confirmed tenant ownership.
	if (workflow) {
		try {
			const handle = await workflow.get(reportId);
			const live = await handle.status();
			workflowStatus = String(live.status);
			if (!failureReason && live.error?.message) {
				failureReason = sanitizeFailureReason(live.error.message);
			}
		} catch {
			// On Workers Free, instance state expires after 3 days while Neon rows persist.
			workflowStatus = null;
		}
	}

	const effectiveStatus: ReportStatus =
		dbStatus === "running" && workflowStatus === "errored" ? "failed" : dbStatus;

	const rawSummary =
		typeof row.summary_json === "string"
			? safeParseJson(row.summary_json)
			: row.summary_json;
	const shortSummary =
		effectiveStatus === "completed" ||
		effectiveStatus === "awaiting_approval" ||
		effectiveStatus === "published"
			? shapeShortSummary(rawSummary)
			: null;

	const cancelledOrders = shortSummary ? shortSummary.cancelled_orders : 0;

	return {
		report_id: String(row.report_id),
		year: toInt(row.report_year),
		created_by: String(row.created_by),
		status: effectiveStatus,
		current_step: currentStep,
		workflow_status: workflowStatus,
		finished: isFinishedStatus(effectiveStatus),
		total_orders: toInt(row.total_orders),
		cancelled_orders: cancelledOrders,
		total_revenue: formatMoney(row.total_revenue),
		failure_reason: failureReason,
		next_action: nextActionForStatus(effectiveStatus, currentStep),
		summary: shortSummary,
	};
}

/**
 * Send the approval event to a waiting `generate_sales_report` Workflow instance.
 * Enforces:
 *   1. Caller must be a company admin or owner (live D1 role from Step 4).
 *   2. Neon (forced RLS) must confirm the report belongs to the caller's company
 *      and is in `awaiting_approval` BEFORE calling `workflow.get(reportId)`.
 *
 * Does NOT update the row to `published` directly — the Workflow's `publish-report`
 * step re-checks both approver and starter live in D1 right before publishing.
 */
export async function approveSalesReport(args: {
	ctx: TenantContext;
	reportId: string;
	note?: string;
	workflow: Pick<SalesReportWorkflowBinding, "get">;
	runWithTenantDb: RunReportWithTenantDb;
}): Promise<ApproveReportOutcome> {
	const { ctx, reportId, note, workflow, runWithTenantDb } = args;

	const denied = requireAdminRole(ctx);
	if (denied) {
		return {
			ok: false,
			kind: "forbidden",
			message: `${denied} Only company admins can approve sales reports.`,
		};
	}

	const row = await runWithTenantDb(async (client) => {
		const res = await client.query(
			`SELECT report_id, status, current_step
			 FROM public.sales_reports
			 WHERE org_id = $1 AND report_id = $2
			 LIMIT 1`,
			[ctx.orgId, reportId],
		);
		return res.rows[0] ?? null;
	});

	if (!row) {
		return {
			ok: false,
			kind: "not_found",
			message: `Report "${reportId}" was not found for your company.`,
		};
	}

	const status = normalizeStatus(row.status);
	if (status !== "awaiting_approval") {
		return {
			ok: false,
			kind: "wrong_state",
			message: `Report "${reportId}" is currently "${status}" and is not awaiting approval.`,
		};
	}

	const payload: ApprovalEventPayload = {
		approverUserId: ctx.userId,
		approvedAt: new Date().toISOString(),
		...(note ? { note } : {}),
	};

	const handle = await workflow.get(reportId);
	await handle.sendEvent({ type: APPROVAL_EVENT_TYPE, payload });

	return {
		ok: true,
		result: {
			report_id: reportId,
			status: "approval_sent",
			event_type: APPROVAL_EVENT_TYPE,
			next_action:
				"Approval event sent. The Workflow will re-check the approver's admin role and the starter's membership right before publishing. Call get_report_status to verify the final status.",
		},
	};
}

function safeParseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}
