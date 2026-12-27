import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { bindings, defineConfig, exports } from "cf/config";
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
		name: "learn-mcp-step-11",
		compatibilityDate: "2026-12-26",
		compatibilityFlags: ["global_fetch_strictly_public"],
		entrypoint,
		// SQLite-backed Durable Object class exported from src/index.ts.
		exports: {
			UserState: exports.durableObject({ storage: "sqlite" }),
		},
		env: {
			// Workers AI binding for @cf/baai/bge-m3 embeddings (1,024 dimensions).
			AI: bindings.ai(),
			// D1 stays for Better Auth (users, sessions, companies, roles, OAuth, tenant registry) only.
			AUTH_DB: bindings.d1({ id: "f0d72ab5-a315-4913-bd34-7cb3b87a89a1" }),
			// Workers KV caches per-company settings under tenantKey(ctx, "settings").
			SETTINGS_KV: bindings.kv({ id: "47e069bc45b84ec8b4ea7dd4a1161772" }),
			// Strongly consistent per-user state (draft order + write rate limit).
			USER_STATE: bindings.durableObject({
				worker: "learn-mcp-step-11",
				exportName: "UserState",
			}),
			// Shared-tier Neon database via Hyperdrive (query caching disabled for RLS isolation).
			HYPERDRIVE: bindings.hyperdrive({
				id: "52629f99976a4408b548995f32f3dfc7",
				dev: {
					connectionString: resolveLocalHyperdriveUrl(
						"CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE",
						"PASSWORD@DEV_HOST",
					),
				},
			}),
			// HYPERDRIVE_ENTERPRISE is temporarily omitted because this Cloudflare Free account is at
			// its 10-Hyperdrive limit (steps 06-10 + step-11-neon = 10/10). `src/tenant-router.ts`
			// fails closed for dedicated-tier tenants (never falling back to HYPERDRIVE). Once an
			// older graded step's Hyperdrive config is deleted in the dashboard, run
			// `node scripts/create-hyperdrive.ts --enterprise` and restore this binding with its id.
		},
	},
});
