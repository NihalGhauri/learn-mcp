// Live cross-tenant data matrix & planted-bug runner for Step 07 (Book Lesson 19.12).
//
// Tests ALL 5 business tables AND ALL 5 business tools acting as `org-matrix-a`
// against data belonging to `org-matrix-b`, using the least-privilege connector
// role `stockroom_app` (`rolbypassrls = false`).
//
// Usage (against your `step-09` dev branch â€” never run planted bugs on production):
//   DATABASE_URL=<step-09-dev-owner-url> npm run test:matrix
//   DATABASE_URL=<step-09-dev-owner-url> npm run test:matrix -- --with-planted-bugs
//
// Always deletes synthetic matrix rows and restores policies in `finally`.

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "pg";
import {
	createOrder,
	describeSalesSchema,
	getSalesSummary,
	listOrders,
	OrderValidationError,
	runBusinessQuestion,
} from "../src/sales-queries.ts";
import { assertQueryHasOrgIdFilter, verifyAllToolQueriesHaveOrgIdFilter } from "./check-queries.ts";
import { assertRoleLeastPrivilege, CONNECTOR_ROLE } from "./role-checks.ts";

const ORG_A = "org-matrix-a";
const ORG_B = "org-matrix-b";
const BUSINESS_TABLES = [
	"customers",
	"categories",
	"products",
	"orders",
	"order_items",
	"company_settings",
] as const;
const DEV_VARS_PATH = resolve(import.meta.dirname, "..", ".dev.vars");

function readDatabaseUrl(): string {
	if (process.env.DATABASE_URL?.trim()) {
		return process.env.DATABASE_URL.trim();
	}
	if (existsSync(DEV_VARS_PATH)) {
		for (const line of readFileSync(DEV_VARS_PATH, "utf8").split(/\r?\n/)) {
			const match = /^DATABASE_URL\s*=\s*(.+)$/.exec(line.trim());
			if (match) {
				return match[1].trim().replace(/^(['"])(.*)\1$/, "$2");
			}
		}
	}
	return "";
}

async function seedMatrixOrgs(client: Client): Promise<void> {
	await client.query("BEGIN");
	try {
		await client.query("SELECT set_config('app.tenant_id', $1, true)", [ORG_A]);
		await client.query(
			`INSERT INTO public.customers (org_id, customer_id, name, email, city)
			 VALUES ($1, 'MC-A1', 'Matrix A Corp', 'a@matrix.test', 'Karachi')
			 ON CONFLICT (org_id, customer_id) DO NOTHING`,
			[ORG_A],
		);
		await client.query(
			`INSERT INTO public.categories (org_id, category_id, name, description)
			 VALUES ($1, 'MCAT-A1', 'Matrix Cat A', 'Test')
			 ON CONFLICT (org_id, category_id) DO NOTHING`,
			[ORG_A],
		);
		await client.query(
			`INSERT INTO public.products (org_id, product_id, category_id, sku, name, catalog_price)
			 VALUES ($1, 'MP-A1', 'MCAT-A1', 'MSKU-A1', 'Widget A', 10.00)
			 ON CONFLICT (org_id, product_id) DO NOTHING`,
			[ORG_A],
		);
		await client.query(
			`INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
			 VALUES ($1, 'MORD-A1', 'MC-A1', '2026-12-26', 'pending')
			 ON CONFLICT (org_id, order_id) DO NOTHING`,
			[ORG_A],
		);
		await client.query(
			`INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
			 VALUES ($1, 'MORD-A1', 'MP-A1', 2, 10.00)
			 ON CONFLICT (org_id, order_id, product_id) DO NOTHING`,
			[ORG_A],
		);
		await client.query(
			`INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold)
			 VALUES ($1, 'USD', 1, 1000.00)
			 ON CONFLICT (org_id) DO NOTHING`,
			[ORG_A],
		);

		await client.query("SELECT set_config('app.tenant_id', $1, true)", [ORG_B]);
		await client.query(
			`INSERT INTO public.customers (org_id, customer_id, name, email, city)
			 VALUES ($1, 'MC-B1', 'Matrix B Corp', 'b@matrix.test', 'Lahore')
			 ON CONFLICT (org_id, customer_id) DO NOTHING`,
			[ORG_B],
		);
		await client.query(
			`INSERT INTO public.categories (org_id, category_id, name, description)
			 VALUES ($1, 'MCAT-B1', 'Matrix Cat B', 'Test')
			 ON CONFLICT (org_id, category_id) DO NOTHING`,
			[ORG_B],
		);
		await client.query(
			`INSERT INTO public.products (org_id, product_id, category_id, sku, name, catalog_price)
			 VALUES ($1, 'MP-B1', 'MCAT-B1', 'MSKU-B1', 'Widget B', 20.00)
			 ON CONFLICT (org_id, product_id) DO NOTHING`,
			[ORG_B],
		);
		await client.query(
			`INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
			 VALUES ($1, 'MORD-B1', 'MC-B1', '2026-12-26', 'pending')
			 ON CONFLICT (org_id, order_id) DO NOTHING`,
			[ORG_B],
		);
		await client.query(
			`INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
			 VALUES ($1, 'MORD-B1', 'MP-B1', 3, 20.00)
			 ON CONFLICT (org_id, order_id, product_id) DO NOTHING`,
			[ORG_B],
		);
		await client.query(
			`INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold)
			 VALUES ($1, 'PKR', 7, 25000.00)
			 ON CONFLICT (org_id) DO NOTHING`,
			[ORG_B],
		);
		await client.query("COMMIT");
	} catch (error) {
		await client.query("ROLLBACK").catch(() => {});
		throw error;
	}
}

async function cleanupMatrixOrgs(client: Client): Promise<void> {
	await client.query("BEGIN");
	try {
		for (const table of [
			"order_items",
			"orders",
			"products",
			"categories",
			"customers",
			"company_settings",
		]) {
			await client.query(`DELETE FROM public.${table} WHERE org_id = ANY($1::text[])`, [
				[ORG_A, ORG_B],
			]);
		}
		await client.query("COMMIT");
	} catch (error) {
		await client.query("ROLLBACK").catch(() => {});
		throw error;
	}
}

async function runAsAppRole<T>(
	client: Client,
	orgId: string | null,
	fn: () => Promise<T>,
): Promise<T> {
	await client.query("BEGIN");
	try {
		await client.query(`SET LOCAL ROLE ${CONNECTOR_ROLE}`);
		if (orgId !== null) {
			await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
		}
		const result = await fn();
		await client.query("COMMIT");
		return result;
	} catch (error) {
		await client.query("ROLLBACK").catch(() => {});
		throw error;
	}
}

export interface DataMatrixSummary {
	tablesChecked: number;
	toolsChecked: Array<string>;
	unsetTenantSawZeroRows: boolean;
	crossTenantReadsBlocked: boolean;
	crossTenantWritesBlocked: boolean;
	truncateBlocked: boolean;
}

export async function runDataMatrix(
	client: Client,
	options: { withPlantedBugs?: boolean } = {},
): Promise<DataMatrixSummary> {
	await assertRoleLeastPrivilege(client, CONNECTOR_ROLE);

	let grantedTemporarily = false;
	try {
		await client.query(`GRANT ${CONNECTOR_ROLE} TO CURRENT_USER`);
		grantedTemporarily = true;

		await seedMatrixOrgs(client);

		// 1. Query outside forTenant (no app.tenant_id): must see 0 rows across all 5 tables.
		await runAsAppRole(client, null, async () => {
			for (const table of BUSINESS_TABLES) {
				const res = await client.query<{ cnt: number }>(
					`SELECT COUNT(*)::int AS cnt FROM public.${table}`,
				);
				if ((res.rows[0]?.cnt ?? -1) !== 0) {
					throw new Error(`FAIL: unset app.tenant_id saw rows in public.${table}`);
				}
			}
		});

		// 2. Acting as ORG_A across all 5 tables: must see only ORG_A and never ORG_B.
		await runAsAppRole(client, ORG_A, async () => {
			for (const table of BUSINESS_TABLES) {
				const own = await client.query<{ cnt: number }>(
					`SELECT COUNT(*)::int AS cnt FROM public.${table} WHERE org_id = $1`,
					[ORG_A],
				);
				const leaked = await client.query<{ cnt: number }>(
					`SELECT COUNT(*)::int AS cnt FROM public.${table} WHERE org_id = $1`,
					[ORG_B],
				);
				if ((own.rows[0]?.cnt ?? 0) !== 1 || (leaked.rows[0]?.cnt ?? -1) !== 0) {
					throw new Error(`FAIL: table isolation check failed on public.${table}`);
				}
			}
			const upd = await client.query(
				`UPDATE public.orders SET status = 'cancelled' WHERE org_id = $1`,
				[ORG_B],
			);
			const del = await client.query(`DELETE FROM public.orders WHERE org_id = $1`, [ORG_B]);
			if ((upd.rowCount ?? 0) !== 0 || (del.rowCount ?? 0) !== 0) {
				throw new Error("FAIL: cross-tenant UPDATE or DELETE affected rows");
			}
		});

		// 3. Cross-tenant INSERT into ORG_B while acting as ORG_A must fail with 42501.
		let insertBlocked = false;
		try {
			await runAsAppRole(client, ORG_A, async () => {
				await client.query(
					`INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
					 VALUES ($1, 'MORD-EVIL', 'MC-B1', '2026-12-26', 'pending')`,
					[ORG_B],
				);
			});
		} catch (error) {
			const code = error && typeof error === "object" && "code" in error ? error.code : "";
			if (code === "42501") {
				insertBlocked = true;
			} else {
				throw error;
			}
		}
		if (!insertBlocked) {
			throw new Error("FAIL: cross-tenant INSERT was NOT blocked by RLS WITH CHECK");
		}

		// 4. TRUNCATE must be denied for stockroom_app.
		let truncateBlocked = false;
		try {
			await runAsAppRole(client, ORG_A, async () => {
				await client.query("TRUNCATE TABLE public.orders");
			});
		} catch (error) {
			const code = error && typeof error === "object" && "code" in error ? error.code : "";
			if (code === "42501") {
				truncateBlocked = true;
			} else {
				throw error;
			}
		}
		if (!truncateBlocked) {
			throw new Error("FAIL: TRUNCATE was NOT blocked for connector role");
		}

		// 5. All 5 business tools acting as ORG_A.
		const toolsChecked: Array<string> = [];
		await runAsAppRole(client, ORG_A, async () => {
			const schema = await describeSalesSchema(client, ORG_A, false);
			for (const t of schema.tables) {
				for (const fk of t.foreignKeys) {
					if (!Array.isArray(fk.columns) || !Array.isArray(fk.referencesColumns)) {
						throw new Error("FAIL: describe_schema returned non-array FK columns");
					}
				}
			}
			if (schema.companyRowCounts.orders !== 1) {
				throw new Error("FAIL: describe_schema saw wrong order count for ORG_A");
			}
			toolsChecked.push("describe_schema");

			const q = await runBusinessQuestion(client, ORG_A, "order_status_summary", 10);
			if (q.rowCount !== 1) {
				throw new Error("FAIL: answer_business_question saw wrong row count for ORG_A");
			}
			toolsChecked.push("answer_business_question");

			const listed = await listOrders(client, ORG_A, { limit: 10 });
			if (listed.items.length !== 1 || listed.items[0]?.order_id !== "MORD-A1") {
				throw new Error("FAIL: list_orders leaked or missed ORG_A orders");
			}
			toolsChecked.push("list_orders");

			const summary = await getSalesSummary(client, ORG_A, { group_by: "customer", limit: 10 });
			if (summary.rowCount !== 1 || summary.totalRevenueShown !== "20.00") {
				throw new Error("FAIL: get_sales_summary saw wrong revenue for ORG_A");
			}
			toolsChecked.push("get_sales_summary");

			// create_order must reject ORG_B customer with identical "Customer not found".
			let crossTenantOrderBlocked = false;
			try {
				await createOrder(
					client,
					ORG_A,
					{
						customer_id: "MC-B1",
						status: "pending",
						items: [{ product_id: "MP-A1", quantity: 1 }],
					},
					{ manageTransaction: false },
				);
			} catch (error) {
				if (
					error instanceof OrderValidationError &&
					error.message.startsWith("Customer not found")
				) {
					crossTenantOrderBlocked = true;
				} else {
					throw error;
				}
			}
			if (!crossTenantOrderBlocked) {
				throw new Error("FAIL: create_order allowed ORG_B customer_id");
			}
			toolsChecked.push("create_order");
		});

		// 6. Optional planted-bug verification (always restored in finally).
		if (options.withPlantedBugs) {
			// Bug 1: WITH CHECK (true) on public.orders â€” matrix MUST catch it.
			await client.query("ALTER POLICY tenant_isolation ON public.orders WITH CHECK (true)");
			try {
				let bug1Leaked = false;
				try {
					await runAsAppRole(client, ORG_A, async () => {
						await client.query(
							`INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
							 VALUES ($1, 'MORD-BUG1', 'MC-B1', '2026-12-26', 'pending')`,
							[ORG_B],
						);
					});
					bug1Leaked = true;
				} catch {
					bug1Leaked = false;
				}
				if (!bug1Leaked) {
					throw new Error("Planted Bug 1 was NOT detected");
				}
				console.log("PLANTED BUG 1 (WITH CHECK (true)): CAUGHT by live data matrix.");
			} finally {
				await client.query(
					"ALTER POLICY tenant_isolation ON public.orders WITH CHECK (org_id = current_setting('app.tenant_id', true))",
				);
			}

			// Bug 2: Query outside forTenant (no set_config) â€” matrix catches 0 rows returned.
			await runAsAppRole(client, null, async () => {
				const res = await client.query<{ cnt: number }>(
					"SELECT COUNT(*)::int AS cnt FROM public.orders",
				);
				if ((res.rows[0]?.cnt ?? -1) !== 0) {
					throw new Error("Planted Bug 2 unexpectedly returned rows");
				}
				console.log(
					"PLANTED BUG 2 (no set_config / outside forTenant): CAUGHT (0 rows, fails closed).",
				);
			});

			// Bug 3: Tool query missing WHERE org_id = $1 â€” matrix does NOT catch it,
			//        check-queries.ts MUST catch it.
			await runAsAppRole(client, ORG_A, async () => {
				const res = await client.query<{ org_id: string }>(
					"SELECT DISTINCT org_id FROM public.orders",
				);
				if (res.rows.length !== 1 || res.rows[0]?.org_id !== ORG_A) {
					throw new Error("Unexpected RLS failure during Planted Bug 3 check");
				}
				console.log(
					"PLANTED BUG 3 (missing WHERE org_id): MISSED by live data matrix (RLS still hid ORG_B).",
				);
			});

			let bug3Caught = false;
			try {
				assertQueryHasOrgIdFilter({
					source: "planted-bug-3",
					sql: "SELECT DISTINCT org_id FROM public.orders",
					params: [],
				});
			} catch {
				bug3Caught = true;
			}
			if (!bug3Caught) {
				throw new Error("Planted Bug 3 was NOT caught by check-queries.ts");
			}
			await verifyAllToolQueriesHaveOrgIdFilter();
			console.log("PLANTED BUG 3 (missing WHERE org_id): CAUGHT by scripts/check-queries.ts.");
		}

		return {
			tablesChecked: BUSINESS_TABLES.length,
			toolsChecked,
			unsetTenantSawZeroRows: true,
			crossTenantReadsBlocked: true,
			crossTenantWritesBlocked: true,
			truncateBlocked: true,
		};
	} finally {
		await cleanupMatrixOrgs(client).catch(() => {});
		if (grantedTemporarily) {
			await client.query(`REVOKE ${CONNECTOR_ROLE} FROM CURRENT_USER`).catch(() => {});
		}
	}
}

async function main(): Promise<void> {
	const connectionString = readDatabaseUrl();
	if (!connectionString || connectionString.includes("USER:PASSWORD@HOST")) {
		throw new Error("Set DATABASE_URL to your step-09 dev owner connection string first.");
	}
	const withPlantedBugs = process.argv.includes("--with-planted-bugs");
	const client = new Client({ connectionString });
	await client.connect();
	try {
		const summary = await runDataMatrix(client, { withPlantedBugs });
		console.log("PASS: data matrix complete:", summary);
	} finally {
		await client.end().catch(() => {});
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main().catch((error: unknown) => {
		console.error("FAIL:", error instanceof Error ? error.message : String(error));
		process.exit(1);
	});
}
