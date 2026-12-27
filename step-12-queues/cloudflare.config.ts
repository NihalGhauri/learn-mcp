import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { bindings, defineConfig, exports, triggers } from "cf/config";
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
		name: "learn-mcp-step-12",
		compatibilityDate: "2026-12-27",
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
			AUTH_DB: bindings.d1({ id: "16f93499-c89f-4d40-ab9b-554a2ba5aae7" }),
			// Workers KV caches per-company settings under tenantKey(ctx, "settings").
			SETTINGS_KV: bindings.kv({ id: "6083e74d7abd440da5579ddb635dbe16" }),
			// Strongly consistent per-user state (draft order + write rate limit).
			USER_STATE: bindings.durableObject({
				worker: "learn-mcp-step-12",
				exportName: "UserState",
			}),
			// Background bulk order import queue (producer binding).
			// Step number in the name prevents later steps from consuming Step 12's messages.
			ORDER_IMPORTS_QUEUE: bindings.queue({
				name: "learn-mcp-step-12-order-imports",
			}),
			// Shared-tier Neon database via Hyperdrive (query caching disabled for RLS isolation).
			HYPERDRIVE: bindings.hyperdrive({
				id: "9f7a505d23bf4185b6237e145429690b",
				dev: {
					connectionString: resolveLocalHyperdriveUrl(
						"CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE",
						"PASSWORD@DEV_HOST",
					),
				},
			}),
			// HYPERDRIVE_ENTERPRISE is omitted while this Cloudflare Free account is at its
			// 10-Hyperdrive limit. `src/tenant-router.ts` fails closed for dedicated-tier tenants.
		},
		triggers: [
			// Consumer trigger: routes batches to this Worker's queue(batch, env, ctx) handler.
			triggers.queue({
				name: "learn-mcp-step-12-order-imports",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 3,
				retryDelay: 30,
				maxConcurrency: 2,
				deadLetterQueue: "learn-mcp-step-12-order-imports-dlq",
			}),
			// DLQ consumer trigger: marks exhausted messages' rows failed so imports finish
			// instead of waiting forever (an unconsumed DLQ deletes messages after 4 days,
			// or after retention period on Free). No deadLetterQueue here so it never loops.
			triggers.queue({
				name: "learn-mcp-step-12-order-imports-dlq",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 1,
				retryDelay: 60,
				maxConcurrency: 1,
			}),
		],
	},
});
