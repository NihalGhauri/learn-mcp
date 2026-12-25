// Fixed, parameterized, read-only SQL queries for the Step 05 sales MCP tools.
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

export const DescribeSchemaInput = z.object({
	include_staging: z
		.boolean()
		.default(false)
		.describe(
			"Set true to also include staging.flat_sales (the original unnormalized spreadsheet) for comparison with the 3NF tables.",
		),
});

export const AnswerBusinessQuestionInput = z.object({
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
});

export const CompareDesignsInput = z.object({
	question: ComparisonQuestionEnum.describe(
		"Which comparison to run side by side against staging.flat_sales (messy spreadsheet) and the normalized 3NF tables.",
	),
});

const SALES_TABLES = ["customers", "categories", "products", "orders", "order_items"];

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

/**
 * Inspect table columns, primary keys, and foreign keys from Postgres metadata.
 * Returns no sample rows so the response stays compact for the model's context.
 */
export async function describeSalesSchema(
	client: Client,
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
				SELECT att.attname
				FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
				JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = k.attnum
				ORDER BY k.ord
			) AS columns,
			fns.nspname || '.' || fcls.relname AS references_table,
			ARRAY(
				SELECT att.attname
				FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord)
				JOIN pg_attribute att ON att.attrelid = con.confrelid AND att.attnum = k.attnum
				ORDER BY k.ord
			) AS references_columns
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

interface QuestionSpec {
	description: string;
	usesLimit: boolean;
	sql: string;
}

const QUESTION_SPECS: Record<BusinessQuestion, QuestionSpec> = {
	monthly_revenue: {
		description: "Monthly revenue, order count, and units sold ordered chronologically.",
		usesLimit: false,
		sql: `
			SELECT
				to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
				COUNT(DISTINCT o.order_id)::int AS orders,
				SUM(oi.quantity)::int AS units_sold,
				ROUND(SUM(oi.quantity * oi.unit_price), 2)::text AS revenue
			FROM public.orders o
			INNER JOIN public.order_items oi
				ON oi.org_id = o.org_id AND oi.order_id = o.order_id
			WHERE o.org_id = $1
			GROUP BY date_trunc('month', o.order_date)
			ORDER BY date_trunc('month', o.order_date) ASC`,
	},
	top_products: {
		description: "Top products ranked by historical sales revenue.",
		usesLimit: true,
		sql: `
			SELECT
				p.sku,
				p.name AS product_name,
				c.name AS category,
				SUM(oi.quantity)::int AS units_sold,
				ROUND(SUM(oi.quantity * oi.unit_price), 2)::text AS revenue
			FROM public.order_items oi
			INNER JOIN public.products p
				ON p.org_id = oi.org_id AND p.product_id = oi.product_id
			INNER JOIN public.categories c
				ON c.org_id = p.org_id AND c.category_id = p.category_id
			WHERE oi.org_id = $1
			GROUP BY p.sku, p.name, c.name
			ORDER BY SUM(oi.quantity * oi.unit_price) DESC, p.sku ASC
			LIMIT $2`,
	},
	best_customers: {
		description: "Top customers ranked by total spend across all orders.",
		usesLimit: true,
		sql: `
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
			WHERE cu.org_id = $1
			GROUP BY cu.customer_id, cu.name, cu.city
			ORDER BY SUM(oi.quantity * oi.unit_price) DESC, cu.customer_id ASC
			LIMIT $2`,
	},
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
	client: Client,
	orgId: string,
	question: BusinessQuestion,
	limit: number,
): Promise<{
	question: BusinessQuestion;
	description: string;
	rowCount: number;
	rows: Array<Record<string, unknown>>;
}> {
	const spec = QUESTION_SPECS[question];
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
