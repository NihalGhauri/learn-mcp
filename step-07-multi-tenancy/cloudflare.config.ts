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
		name: "learn-mcp-step-07",
		compatibilityDate: "2026-12-25",
		compatibilityFlags: ["global_fetch_strictly_public"],
		entrypoint,
		env: {
			// D1 stays for Better Auth (users, sessions, companies, roles, OAuth, tenant registry) only.
			AUTH_DB: bindings.d1({ id: "e387ef41-e8fd-4712-81be-faaecb35bb2e" }),
			// Workers KV caches per-company settings under tenantKey(ctx, "settings").
			SETTINGS_KV: bindings.kv({ id: "0047101436a744eca6f43cad9198dc72" }),
			// Shared-tier Neon database via Hyperdrive (query caching disabled for RLS isolation).
			HYPERDRIVE: bindings.hyperdrive({
				id: "5cc36d456eea4a10b203d62a1623f59c",
				dev: {
					connectionString: resolveLocalHyperdriveUrl(
						"CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE",
						"PASSWORD@DEV_HOST",
					),
				},
			}),
			// Dedicated enterprise-tier Neon database via Hyperdrive (query caching disabled).
			HYPERDRIVE_ENTERPRISE: bindings.hyperdrive({
				id: "2e9cb4e07d4d4019bb8b741924828fdd",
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
