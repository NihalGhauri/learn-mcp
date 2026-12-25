// Postgres connection helper for step-05-relational-databases.
// Uses node-postgres (pg), the driver Neon and Cloudflare recommend with Hyperdrive.
// In step 6, only the connection string changes (from env.DATABASE_URL to
// env.HYPERDRIVE.connectionString); queries and callers stay the same.

import { Client } from "pg";

/**
 * Create a new pg.Client with an error listener attached immediately.
 * Without an error listener, a dropped connection emits an unhandled "error"
 * event and crashes the Worker request.
 */
export function createDbClient(connectionString: string): Client {
	const trimmed = connectionString.trim();
	if (!trimmed) {
		throw new Error(
			"DATABASE_URL is missing. Set it in .dev.vars for local runs or with `cf workers secrets update DATABASE_URL` when deployed.",
		);
	}

	const client = new Client({ connectionString: trimmed });

	// Log unexpected connection errors instead of letting Node's EventEmitter
	// throw an uncaught error and crash the request.
	client.on("error", (error) => {
		console.error("Postgres client error:", error.message);
	});

	return client;
}

/**
 * Open a short-lived Postgres connection for one request, run `fn`, and always
 * close the connection in `finally` (Workers never keep DB state across requests).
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
