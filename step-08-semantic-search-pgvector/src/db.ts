// Postgres connection & tenant isolation helpers for step-08-semantic-search-pgvector.
// Uses node-postgres (pg) over Cloudflare Hyperdrive (env.HYPERDRIVE.connectionString)
// with query caching disabled so RLS tenant settings are never shared via cache.

import { Client } from "pg";

export interface TenantContext {
	orgId: string;
	connectionString: string;
}

/**
 * Create a new pg.Client with an error listener attached immediately.
 * Without an error listener, a dropped connection emits an unhandled "error"
 * event and crashes the Worker request.
 */
export function createDbClient(connectionString: string): Client {
	const trimmed = connectionString.trim();
	if (!trimmed) {
		throw new Error(
			"Postgres connection string is missing. Verify the HYPERDRIVE binding in cloudflare.config.ts (or CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE for local dev).",
		);
	}

	const client = new Client({ connectionString: trimmed });

	// Log only the error message — never connection strings, parameters, or row data.
	client.on("error", (error) => {
		console.error("Postgres client error:", error.message);
	});

	return client;
}

/**
 * Open a short-lived Postgres connection for one request, run `fn`, and always
 * close the connection in `finally` (Workers never keep DB state across requests).
 * Prefer `forTenant` for every business query; this helper is only for health checks.
 */
export async function withDbClient<T>(
	connectionString: string,
	fn: (client: Client) => Promise<T>,
): Promise<T> {
	const client = createDbClient(connectionString);
	await client.connect();
	try {
		return await fn(client);
	} finally {
		await client.end().catch((error: unknown) => {
			const message = error instanceof Error ? error.message : String(error);
			console.error("Postgres client close error:", message);
		});
	}
}

/**
 * Execute business queries for exactly one verified company inside one transaction:
 *   1. BEGIN
 *   2. SELECT set_config('app.tenant_id', $1, true)   -- transaction-local only
 *   3. await fn(client)
 *   4. COMMIT (or ROLLBACK on error)
 *
 * Because is_local is true, a pooled Hyperdrive connection can never leak one
 * company's app.tenant_id to the next request (book lesson 19.9).
 */
export async function forTenant<T>(
	ctx: TenantContext,
	fn: (client: Client) => Promise<T>,
): Promise<T> {
	const orgId = ctx.orgId.trim();
	if (!orgId) {
		throw new Error("Refusing to run tenant query without a verified orgId.");
	}

	return withDbClient(ctx.connectionString, async (client) => {
		await client.query("BEGIN");
		try {
			await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
			const result = await fn(client);
			await client.query("COMMIT");
			return result;
		} catch (error) {
			await client.query("ROLLBACK").catch(() => {});
			throw error;
		}
	});
}

export interface DatabaseStatus {
	database: string;
	user: string;
	serverVersion: string;
}

/**
 * Verify connectivity to Neon Postgres with a fixed, read-only query.
 * Never returns connection strings, hosts or credentials.
 */
export async function checkDatabaseConnection(connectionString: string): Promise<DatabaseStatus> {
	return withDbClient(connectionString, async (client) => {
		const result = await client.query<{
			database: string;
			user: string;
			server_version: string;
		}>(
			"SELECT current_database() AS database, current_user AS user, current_setting('server_version') AS server_version",
		);
		const row = result.rows[0];
		if (!row) {
			throw new Error("Database health query returned no rows.");
		}
		return {
			database: row.database,
			user: row.user,
			serverVersion: row.server_version,
		};
	});
}
