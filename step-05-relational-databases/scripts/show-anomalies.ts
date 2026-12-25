// Run the update, insert, and delete anomaly demos against staging.flat_sales.
// All mutating demos are wrapped in BEGIN ... ROLLBACK so your dev branch is never changed.
//
// Usage:
//   node scripts/show-anomalies.ts

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";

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

async function main(): Promise<void> {
	const connectionString = readDatabaseUrl();
	if (!connectionString || connectionString.includes("USER:PASSWORD@HOST")) {
		throw new Error("Set DATABASE_URL in .dev.vars (your Neon dev branch) first.");
	}

	const client = new Client({ connectionString });
	client.on("error", (error) => {
		console.error("Postgres client error:", error.message);
	});

	await client.connect();
	try {
		console.log("=== 0) Overview of staging.flat_sales ===");
		const overview = await client.query(
			`SELECT COUNT(*)::int AS total_rows,
			        COUNT(DISTINCT order_id)::int AS distinct_orders,
			        MIN(order_date)::text AS first_sale,
			        MAX(order_date)::text AS last_sale,
			        SUM(line_total)::text AS gross_sales
			 FROM staging.flat_sales`,
		);
		console.table(overview.rows);

		console.log("=== Multi-product cells (1NF violation) ===");
		const multi = await client.query(
			`SELECT row_id, order_id, order_date::text, product_sku, product_name, line_total
			 FROM staging.flat_sales
			 WHERE product_sku LIKE '%,%'
			 ORDER BY order_date`,
		);
		console.table(multi.rows);

		console.log("=== 1) UPDATE ANOMALY: conflicting customer cities & product names/prices ===");
		const cityConflict = await client.query(
			`SELECT customer_id,
			        customer_name,
			        ARRAY_AGG(DISTINCT customer_city ORDER BY customer_city) AS cities,
			        COUNT(*)::int AS rows_in_table
			 FROM staging.flat_sales
			 GROUP BY customer_id, customer_name
			 HAVING COUNT(DISTINCT customer_city) > 1`,
		);
		console.table(cityConflict.rows);

		const skuConflict = await client.query(
			`SELECT product_sku,
			        ARRAY_AGG(DISTINCT product_name ORDER BY product_name) AS names,
			        ARRAY_AGG(DISTINCT catalog_price ORDER BY catalog_price) AS catalog_prices,
			        COUNT(*)::int AS rows_in_table
			 FROM staging.flat_sales
			 WHERE product_sku = 'SKU-204'
			 GROUP BY product_sku`,
		);
		console.table(skuConflict.rows);

		console.log("=== 2) INSERT ANOMALY: cannot record a new product without an order ===");
		await client.query("BEGIN");
		try {
			await client.query(
				`INSERT INTO staging.flat_sales (product_sku, product_name, category_name, category_description, catalog_price)
				 VALUES ('SKU-999', 'Smart Pallet Scale', 'Hardware', 'POS scanners, printers, scales, and terminals', 399.00)`,
			);
		} catch (error) {
			console.log("Blocked as expected:", error instanceof Error ? error.message : String(error));
		} finally {
			await client.query("ROLLBACK");
		}

		console.log("=== 3) DELETE ANOMALY: deleting ORD-1056 erases customer C-112 (rolled back) ===");
		const beforeDelete = await client.query(
			`SELECT row_id, order_id, order_status, customer_id, customer_name, customer_email, customer_city
			 FROM staging.flat_sales
			 WHERE customer_id = 'C-112'`,
		);
		console.log("Before DELETE:");
		console.table(beforeDelete.rows);

		await client.query("BEGIN");
		try {
			await client.query(`DELETE FROM staging.flat_sales WHERE order_id = 'ORD-1056'`);
			const afterDelete = await client.query(
				`SELECT COUNT(*)::int AS remaining_rows_for_c112
				 FROM staging.flat_sales
				 WHERE customer_id = 'C-112'`,
			);
			console.log("After DELETE (inside transaction, before ROLLBACK):");
			console.table(afterDelete.rows);
		} finally {
			await client.query("ROLLBACK");
		}
		console.log("Rolled back — your dev branch data is unchanged.");
	} finally {
		await client.end().catch(() => {});
	}
}

main().catch((error: unknown) => {
	console.error(error instanceof Error ? error.message : String(error));
	process.exit(1);
});
