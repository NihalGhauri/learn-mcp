import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

const DEV_VARS_PATH = resolve(import.meta.dirname, ".dev.vars");

/**
 * Read the local Hyperdrive connection string from the environment or git-ignored
 * `.dev.vars` (never committed). Production always uses the Hyperdrive config ID below.
 */
function resolveLocalHyperdriveUrl(envVarName: string, placeholder: string): string {
	const fromEnv = process.env[envVarName]?.trim();
	if (fromEnv && !fromEnv.includes(placeholder)) {
		return fromEnv;
	}
	if (existsSync(DEV_VARS_PATH)) {
		const pattern = new RegExp(`^${envVarName}\\s*=\\s*(.+)$`);
		for (const line of readFileSync(DEV_VARS_PATH, "utf8").split(/\r?\n/)) {
			const trimmed = line.trim();
			if (!trimmed || trimmed.startsWith("#")) {
				continue;
			}
			const match = pattern.exec(trimmed);
			if (match) {
				const value = match[1].trim().replace(/^(['"])(.*)\1$/, "$2");
				if (value && !value.includes(placeholder)) {
					return value;
				}
			}
		}
	}
	// Non-secret fallback so Miniflare / offline unit tests can initialize the binding.
	return "postgresql://unused:unused@127.0.0.1:5432/neondb";
}

export default defineConfig({
	worker: {
		name: "learn-mcp-step-10",
		compatibilityDate: "2026-12-26",
		compatibilityFlags: ["global_fetch_strictly_public"],
		entrypoint,
		env: {
			// Workers AI binding for @cf/baai/bge-m3 embeddings (1,024 dimensions).
			AI: bindings.ai(),
			// D1 stays for Better Auth (users, sessions, companies, roles, OAuth, tenant registry) only.
			AUTH_DB: bindings.d1({ id: "eebd9456-c062-41de-8769-da4a6bb938a0" }),
			// Workers KV caches per-company settings under tenantKey(ctx, "settings").
			SETTINGS_KV: bindings.kv({ id: "ec7613767bed466cb57f4026a20849c5" }),
			// Shared-tier Neon database via Hyperdrive (query caching disabled for RLS isolation).
			HYPERDRIVE: bindings.hyperdrive({
				id: "db7115feaefb4bb6a981c80d8607688d",
				dev: {
					connectionString: resolveLocalHyperdriveUrl(
						"CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE",
						"PASSWORD@DEV_HOST",
					),
				},
			}),
			// Dedicated enterprise-tier Neon database via Hyperdrive (query caching disabled).
			HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
				id: "9a6fc5ec771e4fe9a860533d6989ca77",
				dev: {
					connectionString: resolveLocalHyperdriveUrl(
						"CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE",
						"PASSWORD@DEV_HOST",
					),
				},
			}),
		},
	},
});
