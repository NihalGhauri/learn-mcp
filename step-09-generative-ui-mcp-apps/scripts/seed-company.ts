// Copy the normalized sample sales data from 'demo-org' into your own company's org_id.
// Compatible with FORCE ROW LEVEL SECURITY (migration 006): sets app.tenant_id via
// set_config(..., true) inside the transaction for reading 'demo-org' and again
// for writing <YOUR_ORG_ID>. Safe to re-run (uses ON CONFLICT DO NOTHING).
//
// Usage:
//   npm run seed:company -- <YOUR_ORG_ID>
//   (or set TARGET_ORG_ID in your shell)

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";

const DEMO_ORG_ID = "demo-org";
const __dirname = dirname(fileURLToPath(import.meta.url));
const devVarsPath = resolve(__dirname, "..", ".dev.vars");

function readDatabaseUrl(): string {
	if (process.env.DATABASE_URL?.trim()) {
		return process.env.DATABASE_URL.trim();
	}
	if (existsSync(devVarsPath)) {
		for (const line of readFileSync(devVarsPath, "utf8").split(/\r?\n/)) {
			const match = /^DATABASE_URL\s*=\s*(.+)$/.exec(line.trim());
			if (match) {
				return match[1].trim().replace(/^(['"])(.*)\1$/, "$2");
			}
		}
	}
	return "";
}

async function setTenant(client: Client, orgId: string): Promise<void> {
	await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
}

export async function seedCompanyFromDemo(
	connectionString: string,
	targetOrgId: string,
): Promise<Record<string, number>> {
	const orgId = targetOrgId.trim();
	if (!orgId) {
		throw new Error("Pass your company's org_id: npm run seed:company -- <YOUR_ORG_ID>");
	}
	if (orgId.length > 128 || /[\s\u0000-\u001f\u007f]/.test(orgId)) {
		throw new Error("Invalid org_id: must be 1 to 128 characters with no whitespace or control characters.");
	}
	if (orgId === DEMO_ORG_ID) {
		throw new Error("Target org_id cannot be 'demo-org'; pass your own company's org_id.");
	}
	const trimmedUrl = connectionString.trim();
	if (!trimmedUrl || trimmedUrl.includes("USER:PASSWORD@HOST")) {
		throw new Error(
			"DATABASE_URL is not configured in step-09-generative-ui-mcp-apps/.dev.vars. Paste your step-09 Neon owner connection string (host ep-square-art-bo200k8a.c-11.us-east-2.aws.neon.tech, database neondb) there, or set DATABASE_URL in your shell.",
		);
	}
	if (!/^postgres(ql)?:\/\//i.test(trimmedUrl)) {
		throw new Error("DATABASE_URL must start with postgresql:// or postgres://.");
	}

	const client = new Client({ connectionString: trimmedUrl });
	client.on("error", (error) => {
		console.error("Postgres seed client error:", error.message);
	});

	await client.connect();
	try {
		await client.query("BEGIN");

		// Phase 1: Read 'demo-org' rows with app.tenant_id set to 'demo-org'.
		await setTenant(client, DEMO_ORG_ID);
		const demoCustomers = (
			await client.query<{
				customer_id: string;
				name: string;
				email: string;
				city: string;
			}>(
				`SELECT customer_id, name, email, city
				 FROM public.customers
				 WHERE org_id = $1`,
				[DEMO_ORG_ID],
			)
		).rows;

		const demoCategories = (
			await client.query<{
				category_id: string;
				name: string;
				description: string;
			}>(
				`SELECT category_id, name, description
				 FROM public.categories
				 WHERE org_id = $1`,
				[DEMO_ORG_ID],
			)
		).rows;

		const demoProducts = (
			await client.query<{
				product_id: string;
				category_id: string;
				sku: string;
				name: string;
				catalog_price: string;
			}>(
				`SELECT product_id, category_id, sku, name, catalog_price::text AS catalog_price
				 FROM public.products
				 WHERE org_id = $1`,
				[DEMO_ORG_ID],
			)
		).rows;

		const demoOrders = (
			await client.query<{
				order_id: string;
				customer_id: string;
				order_date: string;
				status: string;
			}>(
				`SELECT order_id, customer_id, order_date::text AS order_date, status
				 FROM public.orders
				 WHERE org_id = $1`,
				[DEMO_ORG_ID],
			)
		).rows;

		const demoOrderItems = (
			await client.query<{
				order_id: string;
				product_id: string;
				quantity: number;
				unit_price: string;
				notes: string | null;
			}>(
				`SELECT order_id, product_id, quantity, unit_price::text AS unit_price, notes
				 FROM public.order_items
				 WHERE org_id = $1`,
				[DEMO_ORG_ID],
			)
		).rows;

		if (
			demoCustomers.length === 0 &&
			demoCategories.length === 0 &&
			demoProducts.length === 0 &&
			demoOrders.length === 0
		) {
			throw new Error(
				`Source org "${DEMO_ORG_ID}" has no sample sales rows on this database. Run "npm run migrate" first.`,
			);
		}

		// Phase 2: Switch app.tenant_id to targetOrgId and insert under FORCE RLS.
		await setTenant(client, orgId);

		let customersInserted = 0;
		for (const row of demoCustomers) {
			const res = await client.query(
				`INSERT INTO public.customers (org_id, customer_id, name, email, city)
				 VALUES ($1, $2, $3, $4, $5)
				 ON CONFLICT (org_id, customer_id) DO NOTHING`,
				[orgId, row.customer_id, row.name, row.email, row.city],
			);
			customersInserted += res.rowCount ?? 0;
		}

		let categoriesInserted = 0;
		for (const row of demoCategories) {
			const res = await client.query(
				`INSERT INTO public.categories (org_id, category_id, name, description)
				 VALUES ($1, $2, $3, $4)
				 ON CONFLICT (org_id, category_id) DO NOTHING`,
				[orgId, row.category_id, row.name, row.description],
			);
			categoriesInserted += res.rowCount ?? 0;
		}

		let productsInserted = 0;
		for (const row of demoProducts) {
			const res = await client.query(
				`INSERT INTO public.products (org_id, product_id, category_id, sku, name, catalog_price)
				 VALUES ($1, $2, $3, $4, $5, $6::numeric)
				 ON CONFLICT (org_id, product_id) DO NOTHING`,
				[orgId, row.product_id, row.category_id, row.sku, row.name, row.catalog_price],
			);
			productsInserted += res.rowCount ?? 0;
		}

		let ordersInserted = 0;
		for (const row of demoOrders) {
			const res = await client.query(
				`INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
				 VALUES ($1, $2, $3, $4::date, $5)
				 ON CONFLICT (org_id, order_id) DO NOTHING`,
				[orgId, row.order_id, row.customer_id, row.order_date, row.status],
			);
			ordersInserted += res.rowCount ?? 0;
		}

		let orderItemsInserted = 0;
		for (const row of demoOrderItems) {
			const res = await client.query(
				`INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price, notes)
				 VALUES ($1, $2, $3, $4, $5::numeric, $6)
				 ON CONFLICT (org_id, order_id, product_id) DO NOTHING`,
				[orgId, row.order_id, row.product_id, row.quantity, row.unit_price, row.notes],
			);
			orderItemsInserted += res.rowCount ?? 0;
		}

		await client.query("COMMIT");

		return {
			customers: customersInserted,
			categories: categoriesInserted,
			products: productsInserted,
			orders: ordersInserted,
			order_items: orderItemsInserted,
		};
	} catch (error) {
		await client.query("ROLLBACK").catch(() => {});
		throw error;
	} finally {
		await client.end().catch(() => {});
	}
}

async function main(): Promise<void> {
	const targetOrgId = process.argv[2] ?? process.env.TARGET_ORG_ID ?? "";
	const counts = await seedCompanyFromDemo(readDatabaseUrl(), targetOrgId);
	console.log(`Seeded org "${targetOrgId}" from "${DEMO_ORG_ID}":`, counts);
}

main().catch((error: unknown) => {
	console.error(error instanceof Error ? error.message : String(error));
	process.exit(1);
});
