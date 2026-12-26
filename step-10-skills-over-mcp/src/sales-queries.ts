// Fixed, parameterized, read-only SQL queries for the Step 07 sales MCP tools.
// Never accept SQL from the model: every tool maps an enum value to a reviewed
// query string and passes org_id exclusively from the verified OAuth token.

import type { Client } from "pg";
import { z } from "zod";

export const BUSINESS_QUESTIONS = [
	"monthly_revenue",
	"top_products",
	"best_customers",
	"revenue_by_category",
	"revenue_by_city",
	"order_status_summary",
	"repeat_customers",
	"average_order_value",
	"price_change_impact",
	"single_order_customers",
] as const;

export const BusinessQuestionEnum = z.enum(BUSINESS_QUESTIONS);
export type BusinessQuestion = z.output<typeof BusinessQuestionEnum>;

export const COMPARISON_QUESTIONS = [
	"customer_cities",
	"product_names_and_prices",
	"revenue_by_product",
	"revenue_by_city",
] as const;

export const ComparisonQuestionEnum = z.enum(COMPARISON_QUESTIONS);
export type ComparisonQuestion = z.output<typeof ComparisonQuestionEnum>;

export const ORDER_STATUSES = ["pending", "paid", "shipped", "delivered", "cancelled"] as const;

export const OrderStatusEnum = z.enum(ORDER_STATUSES);
export type OrderStatus = z.output<typeof OrderStatusEnum>;

export const CREATE_ORDER_STATUSES = ["pending", "paid"] as const;
export const CreateOrderStatusEnum = z.enum(CREATE_ORDER_STATUSES);
export type CreateOrderStatus = z.output<typeof CreateOrderStatusEnum>;

export const SUMMARY_GROUP_BY = ["month", "product", "customer"] as const;
export const SummaryGroupByEnum = z.enum(SUMMARY_GROUP_BY);
export type SummaryGroupBy = z.output<typeof SummaryGroupByEnum>;

// ---- Date & cursor validation helpers ----

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidIsoDate(value: string): boolean {
	if (!ISO_DATE_RE.test(value)) {
		return false;
	}
	const [year, month, day] = value.split("-").map(Number);
	const parsed = new Date(Date.UTC(year, month - 1, day));
	return (
		parsed.getUTCFullYear() === year &&
		parsed.getUTCMonth() === month - 1 &&
		parsed.getUTCDate() === day
	);
}

export const IsoDateSchema = z
	.string()
	.refine(isValidIsoDate, "Use a valid calendar date in YYYY-MM-DD format.");

const OrderCursorPayloadSchema = z
	.object({
		orderDate: IsoDateSchema,
		orderId: z.string().min(1).max(128),
	})
	.strict();

export type OrderCursorPayload = z.output<typeof OrderCursorPayloadSchema>;

export class InvalidCursorError extends Error {
	constructor(message = "Invalid pagination cursor. Omit cursor to start from the first page.") {
		super(message);
		this.name = "InvalidCursorError";
	}
}

export class OrderValidationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "OrderValidationError";
	}
}

/**
 * Encode an opaque keyset pagination cursor (no tenant ID — org_id always comes
 * from the verified OAuth token on every request).
 */
export function encodeOrderCursor(payload: OrderCursorPayload): string {
	const json = JSON.stringify(payload);
	const bytes = new TextEncoder().encode(json);
	let binary = "";
	for (const byte of bytes) {
		binary += String.fromCharCode(byte);
	}
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Decode and strictly validate a keyset cursor returned by list_orders.
 */
export function decodeOrderCursor(cursor: string): OrderCursorPayload {
	if (!cursor || cursor.length > 512) {
		throw new InvalidCursorError();
	}
	try {
		const normalized = cursor.replace(/-/g, "+").replace(/_/g, "/");
		const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
		const binary = atob(padded);
		const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
		const json = new TextDecoder().decode(bytes);
		const parsed: unknown = JSON.parse(json);
		const result = OrderCursorPayloadSchema.safeParse(parsed);
		if (!result.success) {
			throw new InvalidCursorError();
		}
		return result.data;
	} catch (error) {
		if (error instanceof InvalidCursorError) {
			throw error;
		}
		throw new InvalidCursorError();
	}
}

// ---- Tool input schemas (Zod 4, strict, no caller-supplied org_id or SQL) ----

export const DescribeSchemaInput = z
	.object({
		include_staging: z
			.boolean()
			.default(false)
			.describe(
				"Set true to also include staging.flat_sales (the original unnormalized spreadsheet) for comparison with the 3NF tables.",
			),
	})
	.strict();

export const AnswerBusinessQuestionInput = z
	.object({
		question: BusinessQuestionEnum.describe(
			"Which named business question to answer using a fixed, parameterized SQL query scoped to the signed-in company.",
		),
		limit: z
			.number()
			.int()
			.min(1)
			.max(25)
			.default(10)
			.describe("Maximum rows to return for ranked lists (1 to 25). Defaults to 10."),
	})
	.strict();

export const CompareDesignsInput = z
	.object({
		question: ComparisonQuestionEnum.describe(
			"Which comparison to run side by side against staging.flat_sales (messy spreadsheet) and the normalized 3NF tables.",
		),
	})
	.strict();

export const ListOrdersInput = z
	.object({
		date_from: IsoDateSchema.optional().describe(
			"Inclusive start order date in YYYY-MM-DD format.",
		),
		date_to: IsoDateSchema.optional().describe("Inclusive end order date in YYYY-MM-DD format."),
		customer_id: z
			.string()
			.trim()
			.min(1)
			.max(64)
			.optional()
			.describe("Filter orders by exact customer_id (e.g. C-103)."),
		product_id: z
			.string()
			.trim()
			.min(1)
			.max(64)
			.optional()
			.describe("Filter to orders that contain this product_id (e.g. SKU-101)."),
		status: OrderStatusEnum.optional().describe("Filter orders by status."),
		limit: z
			.number()
			.int()
			.min(1)
			.max(50)
			.default(20)
			.describe("Maximum orders per page (1 to 50). Defaults to 20."),
		cursor: z
			.string()
			.min(1)
			.max(512)
			.optional()
			.describe("Opaque next_cursor from the previous list_orders page."),
	})
	.strict()
	.refine((v) => !v.date_from || !v.date_to || v.date_from <= v.date_to, {
		message: "date_from must be on or before date_to.",
		path: ["date_from"],
	});

export type ListOrdersParams = z.output<typeof ListOrdersInput>;

export const GetSalesSummaryInput = z
	.object({
		group_by: SummaryGroupByEnum.describe(
			"Dimension to summarize revenue by: month, product, or customer.",
		),
		date_from: IsoDateSchema.optional().describe(
			"Optional inclusive start order date in YYYY-MM-DD format.",
		),
		date_to: IsoDateSchema.optional().describe(
			"Optional inclusive end order date in YYYY-MM-DD format.",
		),
		limit: z
			.number()
			.int()
			.min(1)
			.max(25)
			.default(10)
			.describe("Maximum summary rows to return (1 to 25). Defaults to 10."),
	})
	.strict()
	.refine((v) => !v.date_from || !v.date_to || v.date_from <= v.date_to, {
		message: "date_from must be on or before date_to.",
		path: ["date_from"],
	});

export type GetSalesSummaryParams = z.output<typeof GetSalesSummaryInput>;

export const CreateOrderItemInput = z
	.object({
		product_id: z
			.string()
			.trim()
			.min(1, "product_id is required.")
			.max(64, "product_id must be 64 characters or fewer.")
			.describe("Exact product_id from the company's catalog (e.g. SKU-101)."),
		quantity: z
			.number()
			.int("quantity must be a whole number.")
			.min(1, "quantity must be at least 1.")
			.max(10000, "quantity cannot exceed 10000 per line.")
			.describe("Number of units to order (1 to 10000)."),
		notes: z
			.string()
			.trim()
			.max(500, "notes must be 500 characters or fewer.")
			.optional()
			.describe("Optional note for this order line."),
	})
	.strict();

export const CreateOrderInput = z
	.object({
		customer_id: z
			.string()
			.trim()
			.min(1, "customer_id is required.")
			.max(64, "customer_id must be 64 characters or fewer.")
			.describe("Exact customer_id belonging to the signed-in company (e.g. C-101)."),
		order_date: IsoDateSchema.optional().describe(
			"Order date in YYYY-MM-DD format. Defaults to today (UTC).",
		),
		status: CreateOrderStatusEnum.default("pending").describe(
			"Initial order status: pending or paid. Defaults to pending.",
		),
		items: z
			.array(CreateOrderItemInput)
			.min(1, "Include at least one line item.")
			.max(50, "An order can include at most 50 distinct line items.")
			.describe("Line items to create (unit_price is always copied from products.catalog_price)."),
	})
	.strict()
	.refine(
		(val) => {
			const seen = new Set<string>();
			for (const item of val.items) {
				if (seen.has(item.product_id)) {
					return false;
				}
				seen.add(item.product_id);
			}
			return true;
		},
		{
			message:
				"Duplicate product_id found in items. Combine quantities for each product into a single line item.",
			path: ["items"],
		},
	);

export type CreateOrderParams = z.output<typeof CreateOrderInput>;

// ---- Shared types ----

const SALES_TABLES = ["customers", "categories", "products", "orders", "order_items"];

export interface QueryableDbClient {
	query<T = Record<string, unknown>>(
		text: string,
		values?: Array<unknown>,
	): Promise<{ rows: Array<T>; rowCount?: number | null }>;
}

export interface SchemaColumn {
	name: string;
	dataType: string;
	nullable: boolean;
}

export interface SchemaForeignKey {
	columns: Array<string>;
	referencesTable: string;
	referencesColumns: Array<string>;
}

export interface SchemaTable {
	schema: string;
	table: string;
	columns: Array<SchemaColumn>;
	primaryKey: Array<string>;
	foreignKeys: Array<SchemaForeignKey>;
}

export interface OrderListItem {
	order_id: string;
	order_date: string;
	status: OrderStatus;
	customer_id: string;
	customer_name: string;
	item_count: number;
	order_total: string;
}

export interface ListOrdersResult {
	items: Array<OrderListItem>;
	pageInfo: {
		limit: number;
		hasMore: boolean;
		nextCursor: string | null;
	};
	summary: {
		returnedCount: number;
		pageTotalRevenue: string;
	};
}

export interface SalesSummaryResult {
	groupBy: SummaryGroupBy;
	description: string;
	dateFrom: string | null;
	dateTo: string | null;
	rowCount: number;
	totalRevenueShown: string;
	rows: Array<Record<string, unknown>>;
}

export interface CreatedOrderItem {
	product_id: string;
	sku: string;
	product_name: string;
	quantity: number;
	unit_price: string;
	line_total: string;
	notes: string | null;
}

export interface CreateOrderResult {
	order_id: string;
	customer_id: string;
	customer_name: string;
	order_date: string;
	status: CreateOrderStatus;
	item_count: number;
	order_total: string;
	items: Array<CreatedOrderItem>;
}

// ---- Reusable parameterized query builders (shared by answer_business_question & get_sales_summary) ----

export interface DateRangeFilter {
	dateFrom?: string;
	dateTo?: string;
}

interface BuiltQuery {
	sql: string;
	params: Array<unknown>;
}

function appendOrderDateFilters(
	conditions: Array<string>,
	params: Array<unknown>,
	orderAlias: string,
	range: DateRangeFilter,
): void {
	if (range.dateFrom) {
		params.push(range.dateFrom);
		conditions.push(`${orderAlias}.order_date >= $${params.length}::date`);
	}
	if (range.dateTo) {
		params.push(range.dateTo);
		conditions.push(`${orderAlias}.order_date <= $${params.length}::date`);
	}
}

export function buildMonthlyRevenueQuery(
	orgId: string,
	range: DateRangeFilter = {},
	limit?: number,
): BuiltQuery {
	const params: Array<unknown> = [orgId];
	const conditions = ["o.org_id = $1"];
	appendOrderDateFilters(conditions, params, "o", range);

	const baseSelect = `
			SELECT
				date_trunc('month', o.order_date) AS month_start,
				to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
				COUNT(DISTINCT o.order_id)::int AS orders,
				SUM(oi.quantity)::int AS units_sold,
				ROUND(SUM(oi.quantity * oi.unit_price), 2)::text AS revenue
			FROM public.orders o
			INNER JOIN public.order_items oi
				ON oi.org_id = o.org_id AND oi.order_id = o.order_id
			WHERE ${conditions.join(" AND ")}
			GROUP BY date_trunc('month', o.order_date)`;

	// When a limit is given, take the NEWEST N months first, then re-sort ascending
	// so chronological charts never silently drop the newest/review month.
	if (limit !== undefined) {
		params.push(limit);
		return {
			sql: `
			SELECT month, orders, units_sold, revenue
			FROM (${baseSelect}
			ORDER BY month_start DESC
			LIMIT $${params.length}
			) AS recent_months
			ORDER BY month_start ASC`,
			params,
		};
	}

	return {
		sql: `
			SELECT month, orders, units_sold, revenue
			FROM (${baseSelect}
			) AS all_months
			ORDER BY month_start ASC`,
		params,
	};
}

export function buildTopProductsQuery(
	orgId: string,
	range: DateRangeFilter = {},
	limit?: number,
): BuiltQuery {
	const params: Array<unknown> = [orgId];
	const conditions = ["oi.org_id = $1"];
	const needsOrderJoin = Boolean(range.dateFrom || range.dateTo);
	const orderJoin = needsOrderJoin
		? `\n\t\t\tINNER JOIN public.orders o\n\t\t\t\tON o.org_id = oi.org_id AND o.order_id = oi.order_id`
		: "";
	if (needsOrderJoin) {
		appendOrderDateFilters(conditions, params, "o", range);
	}

	let limitClause = "";
	if (limit !== undefined) {
		params.push(limit);
		limitClause = `\n\t\t\tLIMIT $${params.length}`;
	}

	const sql = `
			SELECT
				p.sku,
				p.name AS product_name,
				c.name AS category,
				SUM(oi.quantity)::int AS units_sold,
				ROUND(SUM(oi.quantity * oi.unit_price), 2)::text AS revenue
			FROM public.order_items oi${orderJoin}
			INNER JOIN public.products p
				ON p.org_id = oi.org_id AND p.product_id = oi.product_id
			INNER JOIN public.categories c
				ON c.org_id = p.org_id AND c.category_id = p.category_id
			WHERE ${conditions.join(" AND ")}
			GROUP BY p.sku, p.name, c.name
			ORDER BY SUM(oi.quantity * oi.unit_price) DESC, p.sku ASC${limitClause}`;
	return { sql, params };
}

export function buildBestCustomersQuery(
	orgId: string,
	range: DateRangeFilter = {},
	limit?: number,
): BuiltQuery {
	const params: Array<unknown> = [orgId];
	const conditions = ["cu.org_id = $1"];
	appendOrderDateFilters(conditions, params, "o", range);

	let limitClause = "";
	if (limit !== undefined) {
		params.push(limit);
		limitClause = `\n\t\t\tLIMIT $${params.length}`;
	}

	const sql = `
			SELECT
				cu.customer_id,
				cu.name AS customer_name,
				cu.city,
				COUNT(DISTINCT o.order_id)::int AS orders,
				ROUND(SUM(oi.quantity * oi.unit_price), 2)::text AS total_spend
			FROM public.customers cu
			INNER JOIN public.orders o
				ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
			INNER JOIN public.order_items oi
				ON oi.org_id = o.org_id AND oi.order_id = o.order_id
			WHERE ${conditions.join(" AND ")}
			GROUP BY cu.customer_id, cu.name, cu.city
			ORDER BY SUM(oi.quantity * oi.unit_price) DESC, cu.customer_id ASC${limitClause}`;
	return { sql, params };
}

/**
 * Sum decimal currency strings in integer cents to avoid floating-point drift.
 */
function sumCurrencyStrings(values: Array<string>): string {
	let totalCents = 0;
	for (const raw of values) {
		const num = Number(raw);
		if (Number.isFinite(num)) {
			totalCents += Math.round(num * 100);
		}
	}
	return (totalCents / 100).toFixed(2);
}

// ---- Paginated list_orders & get_sales_summary ----

/**
 * List orders for the signed-in company with optional filters and keyset cursor
 * pagination. Fetches limit + 1 rows to compute hasMore without a full COUNT(*).
 */
export async function listOrders(
	client: QueryableDbClient,
	orgId: string,
	input: ListOrdersParams,
): Promise<ListOrdersResult> {
	const params: Array<unknown> = [orgId];
	const conditions: Array<string> = ["o.org_id = $1"];

	appendOrderDateFilters(conditions, params, "o", {
		dateFrom: input.date_from,
		dateTo: input.date_to,
	});

	if (input.customer_id) {
		params.push(input.customer_id);
		conditions.push(`o.customer_id = $${params.length}`);
	}

	if (input.status) {
		params.push(input.status);
		conditions.push(`o.status = $${params.length}`);
	}

	if (input.product_id) {
		// Use EXISTS so matching orders still report their full item_count and order_total.
		params.push(input.product_id);
		conditions.push(
			`EXISTS (
				SELECT 1
				FROM public.order_items f
				WHERE f.org_id = o.org_id
				  AND f.order_id = o.order_id
				  AND f.product_id = $${params.length}
			)`,
		);
	}

	if (input.cursor) {
		const decoded = decodeOrderCursor(input.cursor);
		params.push(decoded.orderDate, decoded.orderId);
		const dateParam = params.length - 1;
		const idParam = params.length;
		conditions.push(`(o.order_date, o.order_id) < ($${dateParam}::date, $${idParam}::text)`);
	}

	// Fetch one extra row to determine whether another page exists.
	params.push(input.limit + 1);
	const limitParam = params.length;

	const res = await client.query<OrderListItem>(
		`SELECT
			o.order_id,
			o.order_date::text AS order_date,
			o.status,
			o.customer_id,
			cu.name AS customer_name,
			COALESCE(SUM(oi.quantity), 0)::int AS item_count,
			ROUND(COALESCE(SUM(oi.quantity * oi.unit_price), 0), 2)::text AS order_total
		 FROM public.orders o
		 INNER JOIN public.customers cu
		   ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
		 LEFT JOIN public.order_items oi
		   ON oi.org_id = o.org_id AND oi.order_id = o.order_id
		 WHERE ${conditions.join(" AND ")}
		 GROUP BY o.order_id, o.order_date, o.status, o.customer_id, cu.name
		 ORDER BY o.order_date DESC, o.order_id DESC
		 LIMIT $${limitParam}`,
		params,
	);

	const hasMore = res.rows.length > input.limit;
	const items = hasMore ? res.rows.slice(0, input.limit) : res.rows;
	const last = items[items.length - 1];
	const nextCursor =
		hasMore && last
			? encodeOrderCursor({ orderDate: last.order_date, orderId: last.order_id })
			: null;

	return {
		items,
		pageInfo: {
			limit: input.limit,
			hasMore,
			nextCursor,
		},
		summary: {
			returnedCount: items.length,
			pageTotalRevenue: sumCurrencyStrings(items.map((item) => item.order_total)),
		},
	};
}

/**
 * Summarize company sales by month, product, or customer, reusing the exact
 * reviewed queries behind answer_business_question.
 */
export async function getSalesSummary(
	client: QueryableDbClient,
	orgId: string,
	input: GetSalesSummaryParams,
): Promise<SalesSummaryResult> {
	const range: DateRangeFilter = {
		dateFrom: input.date_from,
		dateTo: input.date_to,
	};

	let built: BuiltQuery;
	let description: string;
	let revenueField: string;

	if (input.group_by === "month") {
		built = buildMonthlyRevenueQuery(orgId, range, input.limit);
		description = "Monthly revenue, order count, and units sold ordered chronologically.";
		revenueField = "revenue";
	} else if (input.group_by === "product") {
		built = buildTopProductsQuery(orgId, range, input.limit);
		description = "Top products ranked by historical sales revenue.";
		revenueField = "revenue";
	} else {
		built = buildBestCustomersQuery(orgId, range, input.limit);
		description = "Top customers ranked by total spend across orders.";
		revenueField = "total_spend";
	}

	const result = await client.query<Record<string, unknown>>(built.sql, built.params);
	const totalRevenueShown = sumCurrencyStrings(
		result.rows.map((row) => String(row[revenueField] ?? "0")),
	);

	return {
		groupBy: input.group_by,
		description,
		dateFrom: input.date_from ?? null,
		dateTo: input.date_to ?? null,
		rowCount: result.rows.length,
		totalRevenueShown,
		rows: result.rows,
	};
}

// ---- Order form picklists (capped for widget payload budget) ----

export const ShowOrderFormInput = z.object({}).strict();

export const ORDER_FORM_MAX_CUSTOMERS = 50;
export const ORDER_FORM_MAX_PRODUCTS = 100;

export interface OrderFormOptionsResult {
	customers: Array<{
		customer_id: string;
		name: string;
		city: string;
	}>;
	products: Array<{
		product_id: string;
		sku: string;
		name: string;
		catalog_price: string;
	}>;
	truncated: {
		customers: boolean;
		products: boolean;
	};
}

/**
 * Load compact, company-scoped customer and product picklists for the
 * interactive OrderForm widget. Caps row counts so structuredContent stays
 * comfortably inside chat host payload budgets.
 */
export async function getOrderFormOptions(
	client: QueryableDbClient,
	orgId: string,
	limits: { customers?: number; products?: number } = {},
): Promise<OrderFormOptionsResult> {
	const maxCustomers = limits.customers ?? ORDER_FORM_MAX_CUSTOMERS;
	const maxProducts = limits.products ?? ORDER_FORM_MAX_PRODUCTS;

	const customersRes = await client.query<{
		customer_id: string;
		name: string;
		city: string;
	}>(
		`SELECT customer_id, name, city
		 FROM public.customers
		 WHERE org_id = $1
		 ORDER BY name ASC, customer_id ASC
		 LIMIT $2`,
		[orgId, maxCustomers + 1],
	);

	const productsRes = await client.query<{
		product_id: string;
		sku: string;
		name: string;
		catalog_price: string;
	}>(
		`SELECT product_id, sku, name, catalog_price::text AS catalog_price
		 FROM public.products
		 WHERE org_id = $1
		 ORDER BY name ASC, sku ASC
		 LIMIT $2`,
		[orgId, maxProducts + 1],
	);

	const customersTruncated = customersRes.rows.length > maxCustomers;
	const productsTruncated = productsRes.rows.length > maxProducts;

	return {
		customers: customersRes.rows.slice(0, maxCustomers),
		products: productsRes.rows.slice(0, maxProducts),
		truncated: {
			customers: customersTruncated,
			products: productsTruncated,
		},
	};
}

// ---- Transactional write tool: create_order ----

function toCents(amount: string): number {
	const num = Number(amount);
	return Number.isFinite(num) ? Math.round(num * 100) : 0;
}

function formatCents(cents: number): string {
	return (cents / 100).toFixed(2);
}

function todayUtcIso(): string {
	return new Date().toISOString().slice(0, 10);
}

export interface CreateOrderOptions {
	/**
	 * When true (default), createOrder opens and closes its own BEGIN/COMMIT/ROLLBACK
	 * transaction. When called inside `forTenant`, pass false so the outer tenant
	 * transaction owns commit/rollback cleanly.
	 */
	manageTransaction?: boolean;
}

/**
 * Create an order header and all its order_items in a single atomic transaction,
 * copying each product's current `catalog_price` into `order_items.unit_price`.
 * Never trusts caller-supplied prices or org_id.
 */
export async function createOrder(
	client: QueryableDbClient,
	orgId: string,
	rawInput: CreateOrderParams,
	options: CreateOrderOptions = {},
): Promise<CreateOrderResult> {
	const parsed = CreateOrderInput.safeParse(rawInput);
	if (!parsed.success) {
		const details = parsed.error.issues
			.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`)
			.join("; ");
		throw new OrderValidationError(`Invalid order input (${details}).`);
	}

	const input = parsed.data;
	const orderDate = input.order_date ?? todayUtcIso();
	const manageTx = options.manageTransaction ?? true;

	if (manageTx) {
		await client.query("BEGIN");
	}

	try {
		// 1. Verify the customer exists inside this company. Use identical "not found"
		//    wording whether the ID is missing or belongs to another company (lesson 19.10).
		const customerRes = await client.query<{ customer_id: string; name: string }>(
			`SELECT customer_id, name
			 FROM public.customers
			 WHERE org_id = $1 AND customer_id = $2
			 LIMIT 1`,
			[orgId, input.customer_id],
		);
		const customer = customerRes.rows[0];
		if (!customer) {
			throw new OrderValidationError(
				"Customer not found. Double-check the customer_id or use list_orders to find an existing customer for your company.",
			);
		}

		// 2. Load current catalog prices for all requested products in one query.
		const productIds = input.items.map((item) => item.product_id);
		const productRes = await client.query<{
			product_id: string;
			sku: string;
			name: string;
			catalog_price: string;
		}>(
			`SELECT product_id, sku, name, catalog_price::text AS catalog_price
			 FROM public.products
			 WHERE org_id = $1 AND product_id = ANY($2::text[])`,
			[orgId, productIds],
		);

		const productMap = new Map(productRes.rows.map((row) => [row.product_id, row]));
		const missingProductIds = productIds.filter((id) => !productMap.has(id));
		if (missingProductIds.length > 0) {
			throw new OrderValidationError(
				`Product not found: ${missingProductIds.join(", ")}. Double-check the product_id values for your company.`,
			);
		}

		// 3. Generate a collision-resistant order ID and insert the order header.
		const orderId = `ORD-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
		await client.query(
			`INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
			 VALUES ($1, $2, $3, $4::date, $5)`,
			[orgId, orderId, customer.customer_id, orderDate, input.status],
		);

		// 4. Insert every order line, copying products.catalog_price into unit_price.
		const createdItems: Array<CreatedOrderItem> = [];
		let totalCents = 0;
		let totalUnits = 0;

		for (const item of input.items) {
			const product = productMap.get(item.product_id)!;
			const unitPriceCents = toCents(product.catalog_price);
			const lineTotalCents = unitPriceCents * item.quantity;
			totalCents += lineTotalCents;
			totalUnits += item.quantity;

			const insertRes = await client.query(
				`INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price, notes)
				 SELECT $1, $2, p.product_id, $4, p.catalog_price, $5
				 FROM public.products p
				 WHERE p.org_id = $1 AND p.product_id = $3`,
				[orgId, orderId, product.product_id, item.quantity, item.notes ?? null],
			);
			// Guard against a concurrent product deletion between lookup and insert.
			if (insertRes.rowCount === 0) {
				throw new OrderValidationError(
					`Product not found: ${product.product_id}. No rows were saved.`,
				);
			}

			createdItems.push({
				product_id: product.product_id,
				sku: product.sku,
				product_name: product.name,
				quantity: item.quantity,
				unit_price: formatCents(unitPriceCents),
				line_total: formatCents(lineTotalCents),
				notes: item.notes ?? null,
			});
		}

		if (manageTx) {
			await client.query("COMMIT");
		}

		return {
			order_id: orderId,
			customer_id: customer.customer_id,
			customer_name: customer.name,
			order_date: orderDate,
			status: input.status,
			item_count: totalUnits,
			order_total: formatCents(totalCents),
			items: createdItems,
		};
	} catch (error) {
		if (manageTx) {
			await client.query("ROLLBACK").catch(() => {});
		}
		throw error;
	}
}

// ---- Existing schema, business question, and design comparison tools ----

/**
 * Inspect table columns, primary keys, and foreign keys from Postgres metadata.
 * Returns no sample rows so the response stays compact for the model's context.
 */
export async function describeSalesSchema(
	client: QueryableDbClient,
	orgId: string,
	includeStaging: boolean,
): Promise<{ tables: Array<SchemaTable>; companyRowCounts: Record<string, number> }> {
	const schemas = includeStaging ? ["public", "staging"] : ["public"];

	const colsRes = await client.query<{
		table_schema: string;
		table_name: string;
		column_name: string;
		data_type: string;
		is_nullable: string;
	}>(
		`SELECT table_schema, table_name, column_name, data_type, is_nullable
		 FROM information_schema.columns
		 WHERE table_schema = ANY($1::text[])
		   AND (
		     (table_schema = 'public' AND table_name = ANY($2::text[]))
		     OR (table_schema = 'staging' AND table_name = 'flat_sales')
		   )
		 ORDER BY table_schema, table_name, ordinal_position`,
		[schemas, SALES_TABLES],
	);

	const pkRes = await client.query<{
		table_schema: string;
		table_name: string;
		column_name: string;
	}>(
		`SELECT tc.table_schema, tc.table_name, kcu.column_name
		 FROM information_schema.table_constraints tc
		 INNER JOIN information_schema.key_column_usage kcu
		   ON tc.constraint_name = kcu.constraint_name
		  AND tc.table_schema = kcu.table_schema
		 WHERE tc.constraint_type = 'PRIMARY KEY'
		   AND tc.table_schema = ANY($1::text[])
		   AND (
		     (tc.table_schema = 'public' AND tc.table_name = ANY($2::text[]))
		     OR (tc.table_schema = 'staging' AND tc.table_name = 'flat_sales')
		   )
		 ORDER BY tc.table_schema, tc.table_name, kcu.ordinal_position`,
		[schemas, SALES_TABLES],
	);

	// Use pg_constraint for exact multi-column FK pairing (accurate for composite org_id FKs).
	// Cast att.attname to text so Postgres returns text[] (OID 1009), which node-postgres
	// parses into Array<string>; raw name[] (OID 1003) comes back as an unparsed string.
	const exactFkRes = await client.query<{
		table_schema: string;
		table_name: string;
		constraint_name: string;
		columns: Array<string>;
		references_table: string;
		references_columns: Array<string>;
	}>(
		`SELECT
			ns.nspname AS table_schema,
			cls.relname AS table_name,
			con.conname AS constraint_name,
			ARRAY(
				SELECT att.attname::text
				FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
				JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = k.attnum
				ORDER BY k.ord
			)::text[] AS columns,
			fns.nspname || '.' || fcls.relname AS references_table,
			ARRAY(
				SELECT att.attname::text
				FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord)
				JOIN pg_attribute att ON att.attrelid = con.confrelid AND att.attnum = k.attnum
				ORDER BY k.ord
			)::text[] AS references_columns
		 FROM pg_constraint con
		 JOIN pg_class cls ON cls.oid = con.conrelid
		 JOIN pg_namespace ns ON ns.oid = cls.relnamespace
		 JOIN pg_class fcls ON fcls.oid = con.confrelid
		 JOIN pg_namespace fns ON fns.oid = fcls.relnamespace
		 WHERE con.contype = 'f'
		   AND ns.nspname = 'public'
		   AND cls.relname = ANY($1::text[])
		 ORDER BY ns.nspname, cls.relname, con.conname`,
		[SALES_TABLES],
	);

	const tableMap = new Map<string, SchemaTable>();
	for (const row of colsRes.rows) {
		const key = `${row.table_schema}.${row.table_name}`;
		let table = tableMap.get(key);
		if (!table) {
			table = {
				schema: row.table_schema,
				table: row.table_name,
				columns: [],
				primaryKey: [],
				foreignKeys: [],
			};
			tableMap.set(key, table);
		}
		table.columns.push({
			name: row.column_name,
			dataType: row.data_type,
			nullable: row.is_nullable === "YES",
		});
	}

	for (const row of pkRes.rows) {
		const table = tableMap.get(`${row.table_schema}.${row.table_name}`);
		if (table) {
			table.primaryKey.push(row.column_name);
		}
	}

	for (const row of exactFkRes.rows) {
		const table = tableMap.get(`${row.table_schema}.${row.table_name}`);
		if (table) {
			table.foreignKeys.push({
				columns: row.columns,
				referencesTable: row.references_table,
				referencesColumns: row.references_columns,
			});
		}
	}

	// Compact row counts strictly scoped to the signed-in company (orgId).
	const countsRes = await client.query<{ table_name: string; row_count: number }>(
		`SELECT 'customers' AS table_name, COUNT(*)::int AS row_count FROM public.customers WHERE org_id = $1
		 UNION ALL SELECT 'categories', COUNT(*)::int FROM public.categories WHERE org_id = $1
		 UNION ALL SELECT 'products', COUNT(*)::int FROM public.products WHERE org_id = $1
		 UNION ALL SELECT 'orders', COUNT(*)::int FROM public.orders WHERE org_id = $1
		 UNION ALL SELECT 'order_items', COUNT(*)::int FROM public.order_items WHERE org_id = $1`,
		[orgId],
	);

	const companyRowCounts: Record<string, number> = {};
	for (const row of countsRes.rows) {
		companyRowCounts[row.table_name] = row.row_count;
	}

	return {
		tables: Array.from(tableMap.values()),
		companyRowCounts,
	};
}

interface StaticQuestionSpec {
	description: string;
	usesLimit: boolean;
	sql: string;
}

const STATIC_QUESTION_SPECS: Record<
	Exclude<BusinessQuestion, "monthly_revenue" | "top_products" | "best_customers">,
	StaticQuestionSpec
> = {
	revenue_by_category: {
		description: "Total revenue, units sold, and distinct order count by product category.",
		usesLimit: false,
		sql: `
			SELECT
				c.name AS category,
				COUNT(DISTINCT oi.order_id)::int AS orders,
				SUM(oi.quantity)::int AS units_sold,
				ROUND(SUM(oi.quantity * oi.unit_price), 2)::text AS revenue
			FROM public.categories c
			INNER JOIN public.products p
				ON p.org_id = c.org_id AND p.category_id = c.category_id
			INNER JOIN public.order_items oi
				ON oi.org_id = p.org_id AND oi.product_id = p.product_id
			WHERE c.org_id = $1
			GROUP BY c.name
			ORDER BY SUM(oi.quantity * oi.unit_price) DESC, c.name ASC`,
	},
	revenue_by_city: {
		description: "Total revenue, customer count, and order count by each customer's current city.",
		usesLimit: false,
		sql: `
			SELECT
				cu.city,
				COUNT(DISTINCT cu.customer_id)::int AS customers,
				COUNT(DISTINCT o.order_id)::int AS orders,
				ROUND(SUM(oi.quantity * oi.unit_price), 2)::text AS revenue
			FROM public.customers cu
			INNER JOIN public.orders o
				ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
			INNER JOIN public.order_items oi
				ON oi.org_id = o.org_id AND oi.order_id = o.order_id
			WHERE cu.org_id = $1
			GROUP BY cu.city
			ORDER BY SUM(oi.quantity * oi.unit_price) DESC, cu.city ASC`,
	},
	order_status_summary: {
		description: "Order count and revenue grouped by order status.",
		usesLimit: false,
		sql: `
			SELECT
				o.status,
				COUNT(DISTINCT o.order_id)::int AS orders,
				ROUND(SUM(oi.quantity * oi.unit_price), 2)::text AS revenue
			FROM public.orders o
			INNER JOIN public.order_items oi
				ON oi.org_id = o.org_id AND oi.order_id = o.order_id
			WHERE o.org_id = $1
			GROUP BY o.status
			ORDER BY SUM(oi.quantity * oi.unit_price) DESC, o.status ASC`,
	},
	repeat_customers: {
		description: "Customers with two or more orders, ordered by order count and spend.",
		usesLimit: true,
		sql: `
			SELECT
				cu.customer_id,
				cu.name AS customer_name,
				cu.city,
				COUNT(DISTINCT o.order_id)::int AS orders,
				MIN(o.order_date)::text AS first_order_date,
				MAX(o.order_date)::text AS last_order_date,
				ROUND(SUM(oi.quantity * oi.unit_price), 2)::text AS total_spend
			FROM public.customers cu
			INNER JOIN public.orders o
				ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
			INNER JOIN public.order_items oi
				ON oi.org_id = o.org_id AND oi.order_id = o.order_id
			WHERE cu.org_id = $1
			GROUP BY cu.customer_id, cu.name, cu.city
			HAVING COUNT(DISTINCT o.order_id) >= 2
			ORDER BY COUNT(DISTINCT o.order_id) DESC, SUM(oi.quantity * oi.unit_price) DESC
			LIMIT $2`,
	},
	average_order_value: {
		description: "Overall order count, gross revenue, average, smallest, and largest order value.",
		usesLimit: false,
		sql: `
			WITH order_totals AS (
				SELECT
					o.order_id,
					SUM(oi.quantity * oi.unit_price) AS order_total
				FROM public.orders o
				INNER JOIN public.order_items oi
					ON oi.org_id = o.org_id AND oi.order_id = o.order_id
				WHERE o.org_id = $1
				GROUP BY o.order_id
			)
			SELECT
				COUNT(*)::int AS total_orders,
				ROUND(COALESCE(SUM(order_total), 0), 2)::text AS gross_revenue,
				ROUND(COALESCE(AVG(order_total), 0), 2)::text AS average_order_value,
				ROUND(COALESCE(MIN(order_total), 0), 2)::text AS min_order_value,
				ROUND(COALESCE(MAX(order_total), 0), 2)::text AS max_order_value
			FROM order_totals`,
	},
	price_change_impact: {
		description:
			"Compares recorded sale revenue (order_items.unit_price) against current catalog revenue (products.catalog_price) to show why unit_price is stored on purpose.",
		usesLimit: false,
		sql: `
			SELECT
				p.sku,
				p.name AS product_name,
				p.catalog_price::text AS current_catalog_price,
				SUM(oi.quantity)::int AS units_sold,
				ROUND(SUM(oi.quantity * oi.unit_price), 2)::text AS actual_recorded_revenue,
				ROUND(SUM(oi.quantity * p.catalog_price), 2)::text AS revenue_at_current_catalog_price,
				ROUND(SUM(oi.quantity * (p.catalog_price - oi.unit_price)), 2)::text AS difference
			FROM public.order_items oi
			INNER JOIN public.products p
				ON p.org_id = oi.org_id AND p.product_id = oi.product_id
			WHERE oi.org_id = $1
			GROUP BY p.sku, p.name, p.catalog_price
			HAVING SUM(oi.quantity * (p.catalog_price - oi.unit_price)) <> 0
			ORDER BY ABS(SUM(oi.quantity * (p.catalog_price - oi.unit_price))) DESC, p.sku ASC`,
	},
	single_order_customers: {
		description:
			"Customers who have only one order (at risk of being lost to a delete anomaly in a flat spreadsheet).",
		usesLimit: false,
		sql: `
			SELECT
				cu.customer_id,
				cu.name AS customer_name,
				cu.email,
				cu.city,
				MIN(o.order_id) AS only_order_id,
				MIN(o.status) AS only_order_status,
				ROUND(SUM(oi.quantity * oi.unit_price), 2)::text AS order_total
			FROM public.customers cu
			INNER JOIN public.orders o
				ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
			INNER JOIN public.order_items oi
				ON oi.org_id = o.org_id AND oi.order_id = o.order_id
			WHERE cu.org_id = $1
			GROUP BY cu.customer_id, cu.name, cu.email, cu.city
			HAVING COUNT(DISTINCT o.order_id) = 1
			ORDER BY cu.customer_id ASC`,
	},
};

export async function runBusinessQuestion(
	client: QueryableDbClient,
	orgId: string,
	question: BusinessQuestion,
	limit: number,
): Promise<{
	question: BusinessQuestion;
	description: string;
	rowCount: number;
	rows: Array<Record<string, unknown>>;
}> {
	if (question === "monthly_revenue") {
		const built = buildMonthlyRevenueQuery(orgId);
		const result = await client.query<Record<string, unknown>>(built.sql, built.params);
		return {
			question,
			description: "Monthly revenue, order count, and units sold ordered chronologically.",
			rowCount: result.rows.length,
			rows: result.rows,
		};
	}

	if (question === "top_products") {
		const built = buildTopProductsQuery(orgId, {}, limit);
		const result = await client.query<Record<string, unknown>>(built.sql, built.params);
		return {
			question,
			description: "Top products ranked by historical sales revenue.",
			rowCount: result.rows.length,
			rows: result.rows,
		};
	}

	if (question === "best_customers") {
		const built = buildBestCustomersQuery(orgId, {}, limit);
		const result = await client.query<Record<string, unknown>>(built.sql, built.params);
		return {
			question,
			description: "Top customers ranked by total spend across all orders.",
			rowCount: result.rows.length,
			rows: result.rows,
		};
	}

	const spec = STATIC_QUESTION_SPECS[question];
	const params = spec.usesLimit ? [orgId, limit] : [orgId];
	const result = await client.query<Record<string, unknown>>(spec.sql, params);
	return {
		question,
		description: spec.description,
		rowCount: result.rows.length,
		rows: result.rows,
	};
}

export async function compareDesigns(
	client: Client,
	orgId: string,
	question: ComparisonQuestion,
): Promise<{
	question: ComparisonQuestion;
	flatResults: Array<Record<string, unknown>>;
	normalizedResults: Array<Record<string, unknown>>;
	anomalies: Array<string>;
}> {
	if (question === "customer_cities") {
		const flat = await client.query<Record<string, unknown>>(
			`SELECT
				customer_id,
				customer_name,
				ARRAY_AGG(DISTINCT customer_city ORDER BY customer_city) AS cities,
				COUNT(*)::int AS row_count
			 FROM staging.flat_sales
			 GROUP BY customer_id, customer_name
			 HAVING COUNT(DISTINCT customer_city) > 1
			 ORDER BY customer_id`,
		);
		const norm = await client.query<Record<string, unknown>>(
			`SELECT customer_id, name AS customer_name, city
			 FROM public.customers
			 WHERE org_id = $1
			   AND customer_id = ANY($2::text[])
			 ORDER BY customer_id`,
			[orgId, flat.rows.map((r) => String(r.customer_id))],
		);

		const anomalies = flat.rows.map(
			(row) =>
				`Update anomaly: ${String(row.customer_name)} (${String(row.customer_id)}) has conflicting cities ${(row.cities as Array<string>).join(" and ")} across ${String(row.row_count)} rows in staging.flat_sales. In 3NF, public.customers stores one canonical city.`,
		);
		if (norm.rows.length === 0 && flat.rows.length > 0) {
			anomalies.push(
				"Note: Your signed-in company has no seeded rows yet. Run `npm run seed:company -- <YOUR_ORG_ID>` to populate your org.",
			);
		}
		return { question, flatResults: flat.rows, normalizedResults: norm.rows, anomalies };
	}

	if (question === "product_names_and_prices") {
		const flat = await client.query<Record<string, unknown>>(
			`SELECT
				product_sku,
				ARRAY_AGG(DISTINCT product_name ORDER BY product_name) AS names,
				ARRAY_AGG(DISTINCT catalog_price::text ORDER BY catalog_price::text) AS catalog_prices,
				COUNT(*)::int AS row_count
			 FROM staging.flat_sales
			 WHERE product_sku NOT LIKE '%,%'
			 GROUP BY product_sku
			 HAVING COUNT(DISTINCT product_name) > 1 OR COUNT(DISTINCT catalog_price) > 1
			 ORDER BY product_sku`,
		);
		const norm = await client.query<Record<string, unknown>>(
			`SELECT sku AS product_sku, name AS canonical_name, catalog_price::text AS current_catalog_price
			 FROM public.products
			 WHERE org_id = $1
			   AND sku = ANY($2::text[])
			 ORDER BY sku`,
			[orgId, flat.rows.map((r) => String(r.product_sku))],
		);

		const anomalies = flat.rows.map(
			(row) =>
				`Update anomaly: ${String(row.product_sku)} has multiple names (${(row.names as Array<string>).join(" vs ")}) or catalog prices (${(row.catalog_prices as Array<string>).join(" vs ")}) in staging.flat_sales. In 3NF, public.products stores one canonical name and current price while order_items.unit_price preserves each sale's historical price.`,
		);
		return { question, flatResults: flat.rows, normalizedResults: norm.rows, anomalies };
	}

	if (question === "revenue_by_product") {
		const flat = await client.query<Record<string, unknown>>(
			`SELECT
				product_sku,
				SUM(line_total)::text AS revenue
			 FROM staging.flat_sales
			 WHERE product_sku LIKE '%,%'
			 GROUP BY product_sku
			 ORDER BY product_sku`,
		);
		const norm = await client.query<Record<string, unknown>>(
			`SELECT
				p.sku AS product_sku,
				p.name AS product_name,
				ROUND(SUM(oi.quantity * oi.unit_price), 2)::text AS revenue
			 FROM public.order_items oi
			 INNER JOIN public.products p
			   ON p.org_id = oi.org_id AND p.product_id = oi.product_id
			 WHERE oi.org_id = $1
			 GROUP BY p.sku, p.name
			 ORDER BY SUM(oi.quantity * oi.unit_price) DESC, p.sku ASC`,
			[orgId],
		);

		const anomalies = [
			`1NF violation: staging.flat_sales has ${flat.rows.length} multi-product cell(s) (comma-separated SKUs) that cannot be cleanly grouped by product.`,
			"In the normalized 3NF tables, each order line holds exactly one product_id, so every dollar reconciles to individual SKUs.",
		];
		return { question, flatResults: flat.rows, normalizedResults: norm.rows, anomalies };
	}

	// revenue_by_city
	const flat = await client.query<Record<string, unknown>>(
		`SELECT customer_city AS city, ROUND(SUM(line_total), 2)::text AS revenue
		 FROM staging.flat_sales
		 GROUP BY customer_city
		 ORDER BY SUM(line_total) DESC, customer_city ASC`,
	);
	const norm = await client.query<Record<string, unknown>>(
		`SELECT cu.city, ROUND(SUM(oi.quantity * oi.unit_price), 2)::text AS revenue
		 FROM public.customers cu
		 INNER JOIN public.orders o
		   ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
		 INNER JOIN public.order_items oi
		   ON oi.org_id = o.org_id AND oi.order_id = o.order_id
		 WHERE cu.org_id = $1
		 GROUP BY cu.city
		 ORDER BY SUM(oi.quantity * oi.unit_price) DESC, cu.city ASC`,
		[orgId],
	);

	const flatMap = new Map(flat.rows.map((r) => [String(r.city), String(r.revenue)]));
	const normMap = new Map(norm.rows.map((r) => [String(r.city), String(r.revenue)]));
	const anomalies: Array<string> = [];
	for (const [city, flatRev] of flatMap.entries()) {
		const normRev = normMap.get(city);
		if (normRev !== undefined && normRev !== flatRev) {
			anomalies.push(
				`City revenue mismatch for ${city}: staging.flat_sales reports $${flatRev}, while 3NF reports $${normRev} (because C-103 Ayesha Traders moved from Lahore to Karachi and older flat rows were never updated).`,
			);
		}
	}
	if (norm.rows.length === 0) {
		anomalies.push(
			"Note: Your signed-in company has no seeded rows yet. Run `npm run seed:company -- <YOUR_ORG_ID>` to compare against your org's 3NF rows.",
		);
	}
	return { question, flatResults: flat.rows, normalizedResults: norm.rows, anomalies };
}
