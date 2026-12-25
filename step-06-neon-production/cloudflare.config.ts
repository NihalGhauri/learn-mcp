import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

const DEV_VARS_PATH = resolve(import.meta.dirname, ".dev.vars");

/**
 * Read the local Hyperdrive connection string from the environment or git-ignored
 * `.dev.vars` (never committed). Production always uses the Hyperdrive config ID below.
 */
function resolveLocalHyperdriveUrl(): string {
	const fromEnv = process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE?.trim();
	if (fromEnv && !fromEnv.includes("PASSWORD@DEV_HOST")) {
		return fromEnv;
	}
	if (existsSync(DEV_VARS_PATH)) {
		for (const line of readFileSync(DEV_VARS_PATH, "utf8").split(/\r?\n/)) {
			const trimmed = line.trim();
			if (!trimmed || trimmed.startsWith("#")) {
				continue;
			}
			const match = /^CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE\s*=\s*(.+)$/.exec(
				trimmed,
			);
			if (match) {
				const value = match[1].trim().replace(/^(['"])(.*)\1$/, "$2");
				if (value && !value.includes("PASSWORD@DEV_HOST")) {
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
		name: "learn-mcp-step-06",
		compatibilityDate: "2026-12-25",
		compatibilityFlags: ["global_fetch_strictly_public"],
		entrypoint,
		env: {
			// D1 stays for Better Auth (users, sessions, companies, roles, OAuth) only.
			AUTH_DB: bindings.d1({ id: "523b2c01-9b8d-41a1-997f-d888e95ba55b" }),
			// Pooled Neon connection via Hyperdrive (query caching disabled for RLS isolation).
			HYPERDRIVE: bindings.hyperdrive({
				id: "d6e655f7ecf540e4830640c7743e6b49",
				dev: {
					connectionString: resolveLocalHyperdriveUrl(),
				},
			}),
		},
	},
});
