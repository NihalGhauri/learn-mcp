// Live Postgres role check for the least-privilege connector role (`stockroom_app`).
// Queries pg_roles.rolbypassrls and fails (non-zero exit) if BYPASSRLS is true,
// if the role belongs to neon_superuser, or if it holds unsafe privileges.
//
// Usage:
//   npm run check:role
//   (Reads DATABASE_URL from process.env or falls back to .dev.vars.)

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "pg";
import { assertRoleLeastPrivilege, CONNECTOR_ROLE } from "./role-checks.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const devVarsPath = resolve(__dirname, "..", ".dev.vars");

function readDatabaseUrl(): string {
	if (process.env.DATABASE_URL?.trim()) {
		return process.env.DATABASE_URL.trim();
	}
	if (existsSync(devVarsPath)) {
		for (const line of readFileSync(devVarsPath, "utf8").split(/\r?\n/)) {
			const trimmed = line.trim();
			if (!trimmed || trimmed.startsWith("#")) {
				continue;
			}
			const match = /^DATABASE_URL\s*=\s*(.+)$/.exec(trimmed);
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
		throw new Error(
			"DATABASE_URL is not set. Add your Neon step-06-dev branch connection string to .dev.vars or set DATABASE_URL in your shell.",
		);
	}

	const roleName = process.argv[2]?.trim() || CONNECTOR_ROLE;
	const client = new Client({ connectionString });
	client.on("error", (error) => {
		console.error("Postgres role check client error:", error.message);
	});

	await client.connect();
	try {
		const row = await assertRoleLeastPrivilege(client, roleName);
		console.log(`PASS: role "${row.rolname}" has least privilege:`, row);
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
