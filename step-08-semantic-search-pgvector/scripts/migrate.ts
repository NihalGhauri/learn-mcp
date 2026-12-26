// Simple numbered SQL migration runner for step-08-semantic-search-pgvector.
// Applies db/migrations/*.sql once, in filename order, recording each applied
// migration in public.schema_migrations inside the same transaction.
//
// Usage:
//   npm run migrate
// (Reads DATABASE_URL from process.env or falls back to .dev.vars in this step folder.)

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "pg";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_MIGRATIONS_DIR = resolve(__dirname, "..", "db", "migrations");
const DEFAULT_DEV_VARS_PATH = resolve(__dirname, "..", ".dev.vars");

function createMigrationClient(connectionString: string): Client {
	const client = new Client({ connectionString });
	client.on("error", (error) => {
		console.error("Postgres migration client error:", error.message);
	});
	return client;
}

function readDatabaseUrlFromDevVars(devVarsPath: string): string | undefined {
	if (!existsSync(devVarsPath)) {
		return undefined;
	}
	const lines = readFileSync(devVarsPath, "utf8").split(/\r?\n/);
	for (const line of lines) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) {
			continue;
		}
		const match = /^DATABASE_URL\s*=\s*(.+)$/.exec(trimmed);
		if (!match) {
			continue;
		}
		// Strip optional matching quotes around the value.
		let value = match[1].trim();
		if (
			(value.startsWith('"') && value.endsWith('"')) ||
			(value.startsWith("'") && value.endsWith("'"))
		) {
			value = value.slice(1, -1);
		}
		return value;
	}
	return undefined;
}

export interface MigrationResult {
	applied: Array<string>;
	skipped: Array<string>;
}

/**
 * Apply pending numbered SQL files from `migrationsDir` in lexicographical order.
 * Each file and its record in `public.schema_migrations` commit together in one
 * transaction, so a failed migration leaves the database unchanged.
 */
export async function runMigrations(
	connectionString: string,
	migrationsDir: string = DEFAULT_MIGRATIONS_DIR,
): Promise<MigrationResult> {
	const trimmedUrl = connectionString.trim();
	if (
		!trimmedUrl ||
		trimmedUrl.includes("USER:PASSWORD@HOST") ||
		trimmedUrl.includes("your-neon-connection-string")
	) {
		throw new Error(
			"DATABASE_URL is not set. Add your Neon dev branch connection string to .dev.vars or set DATABASE_URL in your shell.",
		);
	}

	const sqlFiles = existsSync(migrationsDir)
		? readdirSync(migrationsDir)
				.filter((file) => file.endsWith(".sql"))
				.sort((a, b) => a.localeCompare(b))
		: [];

	const client = createMigrationClient(trimmedUrl);
	await client.connect();

	const applied: Array<string> = [];
	const skipped: Array<string> = [];

	try {
		await client.query(`
			CREATE TABLE IF NOT EXISTS public.schema_migrations (
				filename TEXT PRIMARY KEY,
				applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
			);
		`);

		const existing = await client.query<{ filename: string }>(
			"SELECT filename FROM public.schema_migrations ORDER BY filename ASC",
		);
		const appliedSet = new Set(existing.rows.map((row) => row.filename));

		for (const filename of sqlFiles) {
			if (appliedSet.has(filename)) {
				skipped.push(filename);
				continue;
			}

			const sql = readFileSync(join(migrationsDir, filename), "utf8");
			await client.query("BEGIN");
			try {
				await client.query(sql);
				await client.query("INSERT INTO public.schema_migrations (filename) VALUES ($1)", [
					filename,
				]);
				await client.query("COMMIT");
				applied.push(filename);
			} catch (error) {
				await client.query("ROLLBACK").catch(() => {});
				const message = error instanceof Error ? error.message : String(error);
				throw new Error(`Migration ${filename} failed and was rolled back: ${message}`, {
					cause: error,
				});
			}
		}

		return { applied, skipped };
	} finally {
		await client.end().catch((error: unknown) => {
			const message = error instanceof Error ? error.message : String(error);
			console.error("Postgres migration client close error:", message);
		});
	}
}

async function main(): Promise<void> {
	const connectionString =
		process.env.DATABASE_URL ?? readDatabaseUrlFromDevVars(DEFAULT_DEV_VARS_PATH) ?? "";
	const result = await runMigrations(connectionString);

	if (result.applied.length === 0 && result.skipped.length === 0) {
		console.log(
			"No SQL migration files found in db/migrations/. schema_migrations table is ready.",
		);
		return;
	}
	for (const filename of result.skipped) {
		console.log(`Skipped (already applied): ${filename}`);
	}
	for (const filename of result.applied) {
		console.log(`Applied: ${filename}`);
	}
	console.log(`Done. Applied ${result.applied.length}, skipped ${result.skipped.length}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main().catch((error: unknown) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	});
}
