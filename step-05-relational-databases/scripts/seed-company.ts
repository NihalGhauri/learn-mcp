// Copy the normalized sample sales data from 'demo-org' into your own company's org_id.
// Safe to re-run (uses ON CONFLICT DO NOTHING) and runs in one transaction.
//
// Usage:
//   npm run seed:company -- <YOUR_ORG_ID>
//   (or set TARGET_ORG_ID in your shell)
//
// Tip: Find your org_id by signing in to the MCP server and calling list_company_members.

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

export async function seedCompanyFromDemo(
	connectionString: string,
	targetOrgId: string,
): Promise<Record<string, number>> {
	const orgId = targetOrgId.trim();
	if (!orgId) {
		throw new Error("Pass your company's org_id: npm run seed:company -- <YOUR_ORG_ID>");
	}
	if (orgId === DEMO_ORG_ID) {
		throw new Error("Target org_id cannot be 'demo-org'; pass your own company's org_id.");
	}
	if (!connectionString.trim() || connectionString.includes("USER:PASSWORD@HOST")) {
		throw new Error("DATABASE_URL is not set. Add your Neon connection string to .dev.vars.");
	}

	const client = new Client({ connectionString: connectionString.trim() });
	client.on("error", (error) => {
		console.error("Postgres seed client error:", error.message);
	});

	await client.connect();
	try {
		await client.query("BEGIN");

		const customers = await client.query(
			`INSERT INTO public.customers (org_id, customer_id, name, email, city)
			 SELECT $1, customer_id, name, email, city
			 FROM public.customers
			 WHERE org_id = $2
			 ON CONFLICT (org_id, customer_id) DO NOTHING`,
			[orgId, DEMO_ORG_ID],
		);

		const categories = await client.query(
			`INSERT INTO public.categories (org_id, category_id, name, description)
			 SELECT $1, category_id, name, description
			 FROM public.categories
			 WHERE org_id = $2
			 ON CONFLICT (org_id, category_id) DO NOTHING`,
			[orgId, DEMO_ORG_ID],
		);

		const products = await client.query(
			`INSERT INTO public.products (org_id, product_id, category_id, sku, name, catalog_price)
			 SELECT $1, product_id, category_id, sku, name, catalog_price
			 FROM public.products
			 WHERE org_id = $2
			 ON CONFLICT (org_id, product_id) DO NOTHING`,
			[orgId, DEMO_ORG_ID],
		);

		const orders = await client.query(
			`INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
			 SELECT $1, order_id, customer_id, order_date, status
			 FROM public.orders
			 WHERE org_id = $2
			 ON CONFLICT (org_id, order_id) DO NOTHING`,
			[orgId, DEMO_ORG_ID],
		);

		const orderItems = await client.query(
			`INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price, notes)
			 SELECT $1, order_id, product_id, quantity, unit_price, notes
			 FROM public.order_items
			 WHERE org_id = $2
			 ON CONFLICT (org_id, order_id, product_id) DO NOTHING`,
			[orgId, DEMO_ORG_ID],
		);

		await client.query("COMMIT");

		return {
			customers: customers.rowCount ?? 0,
			categories: categories.rowCount ?? 0,
			products: products.rowCount ?? 0,
			orders: orders.rowCount ?? 0,
			order_items: orderItems.rowCount ?? 0,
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
