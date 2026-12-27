// Shared local environment loader for Node CLI scripts (`embed.ts`, `eval-retrieval.ts`).
//
// Precedence: process.env > .dev.vars > .embed.env
// Security:
//   - Never prints values, tokens, account IDs, or connection strings.
//   - Never reads CLOUDFLARE_API_TOKEN for Workers AI calls (use WORKERS_AI_API_TOKEN).

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT_DIR = resolve(import.meta.dirname, "..");
const DEFAULT_ENV_FILES = [resolve(ROOT_DIR, ".dev.vars"), resolve(ROOT_DIR, ".embed.env")];

export function parseEnvFile(filePath: string): Map<string, string> {
	const map = new Map<string, string>();
	if (!existsSync(filePath)) {
		return map;
	}
	for (const line of readFileSync(filePath, "utf8").split(/\r?\n/)) {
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
		if (key) {
			map.set(key, value);
		}
	}
	return map;
}

export function loadLocalEnv(files: string[] = DEFAULT_ENV_FILES): Map<string, string> {
	const merged = new Map<string, string>();
	// Read in reverse order so earlier files (`.dev.vars`) win over later fallbacks (`.embed.env`).
	for (let i = files.length - 1; i >= 0; i -= 1) {
		const parsed = parseEnvFile(files[i]);
		for (const [k, v] of parsed.entries()) {
			merged.set(k, v);
		}
	}
	return merged;
}

export function getEnvVar(name: string, localEnv: Map<string, string>): string {
	return (process.env[name] ?? localEnv.get(name) ?? "").trim();
}

export function resolveWorkersAiCredentials(localEnv: Map<string, string>): {
	accountId: string;
	apiToken: string;
} {
	// Intentionally read WORKERS_AI_API_TOKEN only — never CLOUDFLARE_API_TOKEN.
	const apiToken = getEnvVar("WORKERS_AI_API_TOKEN", localEnv);
	const accountId =
		getEnvVar("CLOUDFLARE_ACCOUNT_ID", localEnv) || getEnvVar("WORKERS_AI_ACCOUNT_ID", localEnv);

	if (!accountId && localEnv.has("CLOUDFFLARE_ACCOUNT_ID")) {
		throw new Error(
			'Found misspelled key "CLOUDFFLARE_ACCOUNT_ID" in your env file. Rename it to "CLOUDFLARE_ACCOUNT_ID".',
		);
	}
	return { accountId, apiToken };
}
