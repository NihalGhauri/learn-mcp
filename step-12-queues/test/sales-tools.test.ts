import { describe, expect, it } from "vitest";
import {
	createOrder,
	CreateOrderInput,
	decodeOrderCursor,
	describeSalesSchema,
	encodeOrderCursor,
	getSalesSummary,
	GetSalesSummaryInput,
	InvalidCursorError,
	listOrders,
	ListOrdersInput,
	type OrderListItem,
	OrderValidationError,
	type QueryableDbClient,
	runBusinessQuestion,
} from "../src/sales-queries.ts";

interface RecordedQuery {
	sql: string;
	params: Array<unknown>;
}

function makeMockClient(rowsToReturn: Array<Record<string, unknown>>): {
	client: QueryableDbClient;
	queries: Array<RecordedQuery>;
} {
	const queries: Array<RecordedQuery> = [];
	const client: QueryableDbClient = {
		async query<T>(text: string, values: Array<unknown> = []) {
			queries.push({ sql: text, params: values });
			return { rows: rowsToReturn as Array<T> };
		},
	};
	return { client, queries };
}

describe("Order cursor encoding and validation", () => {
	it("round-trips orderDate and orderId without leaking tenant IDs", () => {
		const cursor = encodeOrderCursor({ orderDate: "2026-10-15", orderId: "ORD-1042" });
		expect(cursor).not.toContain("org");
		expect(decodeOrderCursor(cursor)).toEqual({
			orderDate: "2026-10-15",
			orderId: "ORD-1042",
		});
	});

	it("rejects malformed or invalid-date cursors", () => {
		expect(() => decodeOrderCursor("not-valid-base64!!!")).toThrow(InvalidCursorError);
		const badDate = btoa(JSON.stringify({ orderDate: "2026-02-31", orderId: "ORD-1" }));
		expect(() => decodeOrderCursor(badDate)).toThrow(InvalidCursorError);
		const extraField = btoa(
			JSON.stringify({ orderDate: "2026-10-15", orderId: "ORD-1", orgId: "org-evil" }),
		);
		expect(() => decodeOrderCursor(extraField)).toThrow(InvalidCursorError);
	});
});

describe("list_orders input validation and pagination", () => {
	it("enforces date ordering, limit bounds, and forbids caller org_id", () => {
		expect(
			ListOrdersInput.safeParse({
				date_from: "2026-10-10",
				date_to: "2026-10-01",
			}).success,
		).toBe(false);

		expect(ListOrdersInput.safeParse({ limit: 51 }).success).toBe(false);
		expect(ListOrdersInput.safeParse({ limit: 0 }).success).toBe(false);
		expect(ListOrdersInput.safeParse({ org_id: "org-other" }).success).toBe(false);
		expect(ListOrdersInput.safeParse({ status: "shipped", limit: 15 }).success).toBe(true);
	});

	it("fetches limit + 1 rows, sets hasMore and nextCursor, and sums page revenue cleanly", async () => {
		const rows: Array<OrderListItem> = [
			{
				order_id: "ORD-1003",
				order_date: "2026-11-05",
				status: "paid",
				customer_id: "C-101",
				customer_name: "Alpha Co",
				item_count: 2,
				order_total: "120.50",
			},
			{
				order_id: "ORD-1002",
				order_date: "2026-11-05",
				status: "pending",
				customer_id: "C-102",
				customer_name: "Beta Co",
				item_count: 1,
				order_total: "79.55",
			},
			{
				order_id: "ORD-1001",
				order_date: "2026-11-04",
				status: "delivered",
				customer_id: "C-101",
				customer_name: "Alpha Co",
				item_count: 3,
				order_total: "300.00",
			},
		];

		const { client, queries } = makeMockClient(rows as unknown as Array<Record<string, unknown>>);
		const parsed = ListOrdersInput.parse({
			date_from: "2026-11-01",
			date_to: "2026-11-30",
			customer_id: "C-101",
			product_id: "SKU-101",
			status: "paid",
			limit: 2,
		});

		const result = await listOrders(client, "org-verified", parsed);

		expect(result.items).toHaveLength(2);
		expect(result.pageInfo.hasMore).toBe(true);
		expect(result.pageInfo.limit).toBe(2);
		expect(result.pageInfo.nextCursor).not.toBeNull();
		expect(decodeOrderCursor(result.pageInfo.nextCursor!)).toEqual({
			orderDate: "2026-11-05",
			orderId: "ORD-1002",
		});
		expect(result.summary).toEqual({
			returnedCount: 2,
			pageTotalRevenue: "200.05",
		});

		const q = queries[0]!;
		expect(q.sql).toContain("o.org_id = $1");
		expect(q.sql).toContain("EXISTS (");
		expect(q.sql).toContain("ORDER BY o.order_date DESC, o.order_id DESC");
		expect(q.params).toEqual([
			"org-verified",
			"2026-11-01",
			"2026-11-30",
			"C-101",
			"paid",
			"SKU-101",
			3, // limit + 1
		]);
	});

	it("applies keyset cursor condition and returns nextCursor = null on the last page", async () => {
		const cursor = encodeOrderCursor({ orderDate: "2026-11-05", orderId: "ORD-1002" });
		const { client, queries } = makeMockClient([
			{
				order_id: "ORD-1001",
				order_date: "2026-11-04",
				status: "delivered",
				customer_id: "C-101",
				customer_name: "Alpha Co",
				item_count: 1,
				order_total: "50.00",
			},
		]);

		const parsed = ListOrdersInput.parse({ limit: 5, cursor });
		const result = await listOrders(client, "org-verified", parsed);

		expect(result.pageInfo.hasMore).toBe(false);
		expect(result.pageInfo.nextCursor).toBeNull();
		expect(result.summary.returnedCount).toBe(1);
		expect(result.summary.pageTotalRevenue).toBe("50.00");
		expect(queries[0]!.sql).toContain("(o.order_date, o.order_id) < ($2::date, $3::text)");
		expect(queries[0]!.params).toEqual(["org-verified", "2026-11-05", "ORD-1002", 6]);
	});
});

describe("get_sales_summary reuses answer_business_question queries", () => {
	it("enforces valid group_by, date bounds, limit bounds, and forbids org_id", () => {
		expect(GetSalesSummaryInput.safeParse({ group_by: "city" }).success).toBe(false);
		expect(GetSalesSummaryInput.safeParse({ group_by: "month", limit: 26 }).success).toBe(false);
		expect(
			GetSalesSummaryInput.safeParse({
				group_by: "product",
				date_from: "2026-12-01",
				date_to: "2026-11-01",
			}).success,
		).toBe(false);
		expect(GetSalesSummaryInput.safeParse({ group_by: "customer", org_id: "x" }).success).toBe(
			false,
		);
	});

	it("shares the same query structure with answer_business_question for product and customer, and orders month chronologically", async () => {
		const sampleRows = [{ revenue: "100.25", total_spend: "100.25" }];
		for (const [groupBy, question] of [
			["product", "top_products"],
			["customer", "best_customers"],
		] as const) {
			const summaryMock = makeMockClient(sampleRows);
			const questionMock = makeMockClient(sampleRows);

			const summaryRes = await getSalesSummary(
				summaryMock.client,
				"org-1",
				GetSalesSummaryInput.parse({ group_by: groupBy, limit: 10 }),
			);
			await runBusinessQuestion(questionMock.client, "org-1", question, 10);

			const summarySqlNormalized = summaryMock.queries[0]!.sql.replace(/\s+LIMIT\s+\$\d+/, "");
			const questionSqlNormalized = questionMock.queries[0]!.sql.replace(/\s+LIMIT\s+\$\d+/, "");
			expect(summarySqlNormalized).toBe(questionSqlNormalized);
			expect(summaryRes.totalRevenueShown).toBe("100.25");
		}

		// answer_business_question('monthly_revenue') returns all months ascending without DESC LIMIT.
		const monthRows = [
			{ month: "2026-01", orders: 2, units_sold: 4, revenue: "100.00" },
			{ month: "2026-02", orders: 3, units_sold: 6, revenue: "200.00" },
			{ month: "2026-03", orders: 1, units_sold: 2, revenue: "50.00" },
		];
		const questionMonthMock = makeMockClient(monthRows);
		const questionMonthRes = await runBusinessQuestion(
			questionMonthMock.client,
			"org-1",
			"monthly_revenue",
			10,
		);
		expect(questionMonthMock.queries[0]!.sql).not.toContain("DESC");
		expect(questionMonthMock.queries[0]!.sql).toContain("ORDER BY month_start ASC");
		expect(questionMonthMock.queries[0]!.params).toEqual(["org-1"]);
		expect(questionMonthRes.rows).toEqual(monthRows);
	});

	it("keeps the newest N months and returns them in ascending order when more months exist than limit", async () => {
		// 15 monthly rows (2025-10 .. 2026-12), request limit=5.
		const allMonths = Array.from({ length: 15 }, (_, idx) => {
			const date = new Date(Date.UTC(2025, 9 + idx, 1));
			const month = `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
			return { month, orders: idx + 1, units_sold: (idx + 1) * 2, revenue: `${(idx + 1) * 100}.00` };
		});

		const recorded: Array<RecordedQuery> = [];
		const client: QueryableDbClient = {
			async query<T>(sql: string, params: Array<unknown> = []) {
				recorded.push({ sql, params });
				// Simulate Postgres evaluating inner `ORDER BY month_start DESC LIMIT $N`
				// followed by outer `ORDER BY month_start ASC`.
				const hasDescLimit = /ORDER BY month_start DESC\s+LIMIT \$(\d+)/i.exec(sql);
				const hasOuterAsc = /ORDER BY month_start ASC\s*$/i.test(sql.trim());
				if (hasDescLimit && hasOuterAsc) {
					const limitIdx = Number(hasDescLimit[1]) - 1;
					const limit = Number(params[limitIdx]);
					const newestFirst = [...allMonths].sort((a, b) => b.month.localeCompare(a.month));
					const kept = newestFirst.slice(0, limit).sort((a, b) => a.month.localeCompare(b.month));
					return { rows: kept as Array<T> };
				}
				return { rows: [...allMonths] as Array<T> };
			},
		};

		const result = await getSalesSummary(
			client,
			"org-1",
			GetSalesSummaryInput.parse({
				group_by: "month",
				date_from: "2025-10-01",
				date_to: "2026-12-31",
				limit: 5,
			}),
		);

		expect(recorded[0]!.sql).toMatch(/ORDER BY month_start DESC\s+LIMIT \$4/i);
		expect(recorded[0]!.sql.trim()).toMatch(/ORDER BY month_start ASC$/i);
		expect(recorded[0]!.params).toEqual(["org-1", "2025-10-01", "2026-12-31", 5]);
		expect(result.rows.map((r) => r.month)).toEqual([
			"2026-08",
			"2026-09",
			"2026-10",
			"2026-11",
			"2026-12",
		]);
		expect(result.totalRevenueShown).toBe("6500.00");
	});

	it("adds date range filters and joins public.orders when summarizing by product with dates", async () => {
		const { client, queries } = makeMockClient([{ sku: "SKU-1", revenue: "42.00" }]);
		const result = await getSalesSummary(
			client,
			"org-1",
			GetSalesSummaryInput.parse({
				group_by: "product",
				date_from: "2026-06-01",
				date_to: "2026-06-30",
				limit: 5,
			}),
		);

		expect(result.dateFrom).toBe("2026-06-01");
		expect(result.dateTo).toBe("2026-06-30");
		expect(queries[0]!.sql).toContain("INNER JOIN public.orders o");
		expect(queries[0]!.sql).toContain("o.order_date >= $2::date");
		expect(queries[0]!.sql).toContain("o.order_date <= $3::date");
		expect(queries[0]!.params).toEqual(["org-1", "2026-06-01", "2026-06-30", 5]);
	});
});

describe("create_order validation and transactional writes", () => {
	it("rejects caller-supplied price/org_id, duplicate products, invalid status, and bad quantities", () => {
		expect(
			CreateOrderInput.safeParse({
				customer_id: "C-101",
				org_id: "org-evil",
				items: [{ product_id: "SKU-101", quantity: 1 }],
			}).success,
		).toBe(false);

		expect(
			CreateOrderInput.safeParse({
				customer_id: "C-101",
				items: [{ product_id: "SKU-101", quantity: 1, unit_price: 0.01 }],
			}).success,
		).toBe(false);

		expect(
			CreateOrderInput.safeParse({
				customer_id: "C-101",
				items: [
					{ product_id: "SKU-101", quantity: 1 },
					{ product_id: "SKU-101", quantity: 2 },
				],
			}).success,
		).toBe(false);

		expect(
			CreateOrderInput.safeParse({
				customer_id: "C-101",
				status: "delivered",
				items: [{ product_id: "SKU-101", quantity: 1 }],
			}).success,
		).toBe(false);

		expect(
			CreateOrderInput.safeParse({
				customer_id: "C-101",
				items: [{ product_id: "SKU-101", quantity: 0 }],
			}).success,
		).toBe(false);

		expect(
			CreateOrderInput.safeParse({
				customer_id: "C-101",
				items: [],
			}).success,
		).toBe(false);
	});

	it("inserts header and lines in one transaction copying products.catalog_price", async () => {
		const calls: Array<RecordedQuery> = [];
		const client: QueryableDbClient = {
			async query<T>(text: string, values: Array<unknown> = []) {
				calls.push({ sql: text, params: values });
				if (text.includes("FROM public.customers")) {
					return { rows: [{ customer_id: "C-101", name: "Alpha Co" }] as Array<T> };
				}
				if (text.includes("FROM public.products")) {
					return {
						rows: [
							{
								product_id: "SKU-101",
								sku: "SKU-101",
								name: "Scanner",
								catalog_price: "129.00",
							},
							{
								product_id: "SKU-204",
								sku: "SKU-204",
								name: "Thermal Printer",
								catalog_price: "199.50",
							},
						] as Array<T>,
					};
				}
				return { rows: [] as Array<T> };
			},
		};

		const result = await createOrder(client, "org-verified", {
			customer_id: "C-101",
			order_date: "2026-12-26",
			status: "paid",
			items: [
				{ product_id: "SKU-101", quantity: 2, notes: "Express" },
				{ product_id: "SKU-204", quantity: 1 },
			],
		});

		expect(result.order_id).toMatch(/^ORD-[A-F0-9]{8}$/);
		expect(result.item_count).toBe(3);
		expect(result.order_total).toBe("457.50");
		expect(result.items[0]?.unit_price).toBe("129.00");
		expect(result.items[0]?.line_total).toBe("258.00");
		expect(result.items[1]?.unit_price).toBe("199.50");

		// Verify transaction boundaries and SQL-level catalog_price snapshot.
		expect(calls[0]?.sql).toBe("BEGIN");
		expect(calls[calls.length - 1]?.sql).toBe("COMMIT");
		const itemInserts = calls.filter((c) => c.sql.includes("INSERT INTO public.order_items"));
		expect(itemInserts).toHaveLength(2);
		expect(itemInserts[0]?.sql).toContain("p.catalog_price");
		expect(itemInserts[0]?.sql).toContain("p.org_id = $1");
	});

	it("rolls back and returns identical 'not found' error when customer or product is missing", async () => {
		const calls: Array<string> = [];
		const missingCustomerClient: QueryableDbClient = {
			async query<T>(text: string) {
				calls.push(text);
				return { rows: [] as Array<T> };
			},
		};
		await expect(
			createOrder(missingCustomerClient, "org-verified", {
				customer_id: "C-OTHER-ORG",
				status: "pending",
				items: [{ product_id: "SKU-101", quantity: 1 }],
			}),
		).rejects.toThrow(OrderValidationError);
		expect(calls[0]).toBe("BEGIN");
		expect(calls[calls.length - 1]).toBe("ROLLBACK");

		const calls2: Array<string> = [];
		const failingLineClient: QueryableDbClient = {
			async query<T>(text: string) {
				calls2.push(text);
				if (text.includes("INSERT INTO public.order_items")) {
					throw new Error("simulated line failure");
				}
				if (text.includes("FROM public.customers")) {
					return { rows: [{ customer_id: "C-101", name: "Alpha Co" }] as Array<T> };
				}
				if (text.includes("FROM public.products")) {
					return {
						rows: [
							{
								product_id: "SKU-101",
								sku: "SKU-101",
								name: "Scanner",
								catalog_price: "129.00",
							},
						] as Array<T>,
					};
				}
				return { rows: [] as Array<T> };
			},
		};

		await expect(
			createOrder(failingLineClient, "org-verified", {
				customer_id: "C-101",
				status: "pending",
				items: [{ product_id: "SKU-101", quantity: 1 }],
			}),
		).rejects.toThrow("simulated line failure");
		expect(calls2[0]).toBe("BEGIN");
		expect(calls2[calls2.length - 1]).toBe("ROLLBACK");
	});

	it("rolls back if a product disappears concurrently during order_items insert", async () => {
		const calls: Array<string> = [];
		const disappearingProductClient: QueryableDbClient = {
			async query<T>(text: string) {
				calls.push(text);
				if (text.includes("INSERT INTO public.order_items")) {
					return { rows: [] as Array<T>, rowCount: 0 };
				}
				if (text.includes("FROM public.customers")) {
					return { rows: [{ customer_id: "C-101", name: "Alpha Co" }] as Array<T> };
				}
				if (text.includes("FROM public.products")) {
					return {
						rows: [
							{
								product_id: "SKU-101",
								sku: "SKU-101",
								name: "Scanner",
								catalog_price: "129.00",
							},
						] as Array<T>,
					};
				}
				return { rows: [] as Array<T>, rowCount: 1 };
			},
		};

		await expect(
			createOrder(disappearingProductClient, "org-verified", {
				customer_id: "C-101",
				status: "pending",
				items: [{ product_id: "SKU-101", quantity: 1 }],
			}),
		).rejects.toThrow(OrderValidationError);
		expect(calls[0]).toBe("BEGIN");
		expect(calls.at(-1)).toBe("ROLLBACK");
	});
});

describe("describe_schema casts Postgres name[] to text[]", () => {
	it("casts att.attname to text[] so node-postgres returns Array<string> for foreign keys", async () => {
		const recordedSql: Array<string> = [];
		const client: QueryableDbClient = {
			async query<T>(sql: string) {
				recordedSql.push(sql);
				if (sql.includes("information_schema.columns")) {
					return {
						rows: [
							{
								table_schema: "public",
								table_name: "orders",
								column_name: "org_id",
								data_type: "text",
								is_nullable: "NO",
							},
						] as Array<T>,
					};
				}
				if (sql.includes("information_schema.table_constraints")) {
					return {
						rows: [
							{
								table_schema: "public",
								table_name: "orders",
								column_name: "org_id",
							},
						] as Array<T>,
					};
				}
				if (sql.includes("pg_constraint")) {
					return {
						rows: [
							{
								table_schema: "public",
								table_name: "orders",
								constraint_name: "orders_org_id_customer_id_fkey",
								columns: ["org_id", "customer_id"],
								references_table: "public.customers",
								references_columns: ["org_id", "customer_id"],
							},
						] as Array<T>,
					};
				}
				return {
					rows: [{ table_name: "orders", row_count: 1 }] as Array<T>,
				};
			},
		};

		const result = await describeSalesSchema(client, "org-verified", false);
		const fkSql = recordedSql.find((sql) => sql.includes("pg_constraint")) ?? "";
		expect(fkSql).toContain("att.attname::text");
		expect(fkSql).toContain(")::text[] AS columns");
		expect(fkSql).toContain(")::text[] AS references_columns");
		expect(Array.isArray(result.tables[0]?.foreignKeys[0]?.columns)).toBe(true);
		expect(result.tables[0]?.foreignKeys[0]?.columns.join(", ")).toBe("org_id, customer_id");
	});
});
