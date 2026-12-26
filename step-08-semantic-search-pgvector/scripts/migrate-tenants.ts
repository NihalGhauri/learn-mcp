// Run numbered SQL migrations (db/migrations/*.sql) across EVERY tenant database:
//   - shared tenant DB (DATABASE_URL)
//   - dedicated enterprise DB (ENTERPRISE_DATABASE_URL)
//   - optional extra dedicated DBs via TENANT_DATABASE_URLS (comma-separated)
//
// Usage:
//   npm run migrate:tenants
//
// Security: never prints connection strings, hosts, or passwords.

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { runMigrations } from "./migrate.ts";

const DEV_VARS_PATH = resolve(import.meta.dirname, "..", ".dev.vars");

interface TenantDbTarget {
	label: string;
	connectionString: string;
}

function readDevVars(): Map<string, string> {
	const map = new Map<string, string>();
	if (!existsSync(DEV_VARS_PATH)) {
		return map;
	}
	for (const line of readFileSync(DEV_VARS_PATH, "utf8").split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) {
			continue;
		}
		const eq = trimmed.indexOf("=");
		if (eq === -1) {
			continue;
		}
		const key = trimmed.slice(0, eq).trim();
		const value = trimmed
			.slice(eq + 1)
			.trim()
			.replace(/^(['"])(.*)\1$/, "$2");
		map.set(key, value);
	}
	return map;
}

function isPlaceholder(url: string): boolean {
	return !url.trim() || url.includes("USER:PASSWORD@HOST") || url.includes("PASSWORD@DEV_HOST");
}

export function collectTenantTargets(
	envVars: Record<string, string | undefined>,
): Array<TenantDbTarget> {
	const targets: Array<TenantDbTarget> = [];

	const shared = envVars.DATABASE_URL ?? "";
	if (!isPlaceholder(shared)) {
		targets.push({ label: "shared (HYPERDRIVE)", connectionString: shared });
	}

	const enterprise = envVars.ENTERPRISE_DATABASE_URL ?? "";
	if (!isPlaceholder(enterprise)) {
		targets.push({ label: "enterprise (HYPERDRIVE_ENTERPRISE)", connectionString: enterprise });
	}

	const extras = (envVars.TENANT_DATABASE_URLS ?? "")
		.split(",")
		.map((s) => s.trim())
		.filter((s) => s.length > 0 && !isPlaceholder(s));
	extras.forEach((url, index) => {
		targets.push({ label: `extra-tenant-${index + 1}`, connectionString: url });
	});

	return targets;
}

async function main(): Promise<void> {
	const devVars = readDevVars();
	const targets = collectTenantTargets({
		DATABASE_URL: process.env.DATABASE_URL ?? devVars.get("DATABASE_URL"),
		ENTERPRISE_DATABASE_URL:
			process.env.ENTERPRISE_DATABASE_URL ?? devVars.get("ENTERPRISE_DATABASE_URL"),
		TENANT_DATABASE_URLS: process.env.TENANT_DATABASE_URLS ?? devVars.get("TENANT_DATABASE_URLS"),
	});

	if (targets.length === 0) {
		throw new Error(
			"No tenant database URLs configured. Set DATABASE_URL (and ENTERPRISE_DATABASE_URL) in .dev.vars or your shell.",
		);
	}

	for (const target of targets) {
		console.log(`Migrating tenant database: ${target.label}...`);
		const result = await runMigrations(target.connectionString);
		console.log(
			`  OK: applied ${result.applied.length}, skipped ${result.skipped.length} (${result.applied.join(", ") || "up to date"})`,
		);
	}
	console.log(`Done. Migrated ${targets.length} tenant database(s).`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main().catch((error: unknown) => {
		console.error("FAIL:", error instanceof Error ? error.message : String(error));
		process.exit(1);
	});
}
