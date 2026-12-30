// Interactive helper to create the Step 13 Hyperdrive config without putting
// the connector role password in a chat, shell history, or committed file.
//
// Usage (in cmd.exe, PowerShell, bash, or zsh):
//   node scripts/create-hyperdrive.ts
//
// What it does:
//   1. Prompts for the `stockroom_app` password on the `step-13` Neon branch (hidden).
//   2. Verifies the password directly against Neon before calling Cloudflare.
//   3. Runs the step's pinned `cf hyperdrive create` with query caching disabled.

import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { Client } from "pg";

const CF_BIN = resolve(import.meta.dirname, "..", "node_modules", "cf", "bin", "cf");

const IS_ENTERPRISE = process.argv.includes("--enterprise");
const HYPERDRIVE_NAME = IS_ENTERPRISE ? "learn-mcp-step-13-enterprise" : "learn-mcp-step-13-neon";
const NEON_HOST = process.env.NEON_HOST?.trim() || "ep-crimson-resonance-bonpcf6w.c-11.us-east-2.aws.neon.tech";
const NEON_PORT = 5432;
const NEON_DB = IS_ENTERPRISE ? "stockroom_enterprise" : "neondb";
const NEON_USER = "stockroom_app";

function readPasswordHidden(promptText: string): Promise<string> {
	return new Promise((resolvePromise, rejectPromise) => {
		process.stdout.write(promptText);
		const stdin = process.stdin;
		if (!stdin.isTTY) {
			let data = "";
			stdin.setEncoding("utf8");
			stdin.on("data", (chunk: string) => {
				data += chunk;
			});
			stdin.on("end", () => resolvePromise(data.replace(/\r?\n$/, "")));
			stdin.on("error", rejectPromise);
			return;
		}

		let password = "";
		stdin.setEncoding("utf8");
		stdin.setRawMode(true);
		stdin.resume();

		const onData = (chunk: string) => {
			for (const ch of chunk) {
				if (ch === "\r" || ch === "\n") {
					stdin.setRawMode(false);
					stdin.pause();
					stdin.off("data", onData);
					process.stdout.write("\n");
					resolvePromise(password);
					return;
				}
				if (ch === "\u0003") {
					stdin.setRawMode(false);
					stdin.pause();
					stdin.off("data", onData);
					process.stdout.write("\n");
					rejectPromise(new Error("Cancelled."));
					return;
				}
				if (ch === "\u007f" || ch === "\b") {
					if (password.length > 0) {
						password = password.slice(0, -1);
					}
					continue;
				}
				password += ch;
			}
		};

		stdin.on("data", onData);
	});
}

async function main(): Promise<void> {
	if (!NEON_HOST || NEON_HOST === "REPLACE-WITH-STEP-13-NEON-HOST") {
		throw new Error(
			"Set NEON_HOST to your step-13 Neon branch host (without https://) before running this script.",
		);
	}
	const password = await readPasswordHidden(`Enter ${NEON_USER} password for step-13 (hidden): `);
	if (!password.trim()) {
		throw new Error("Password cannot be empty.");
	}
	if (password === "PASTE-PASSWORD-HERE") {
		throw new Error(
			"That is the placeholder text, not your real password. Set it in Neon SQL Editor on branch step-13 first.",
		);
	}

	console.log(`Checking login to ${NEON_HOST} as ${NEON_USER}...`);
	const client = new Client({
		host: NEON_HOST,
		port: NEON_PORT,
		database: NEON_DB,
		user: NEON_USER,
		password,
		ssl: { rejectUnauthorized: true },
	});
	try {
		await client.connect();
		const res = await client.query<{ usr: string; db: string }>(
			"SELECT current_user AS usr, current_database() AS db",
		);
		console.log(`Neon login OK: ${res.rows[0]?.usr}@${res.rows[0]?.db}`);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(
			`Neon rejected the credentials on branch step-13 (${message}). Make sure stockroom_app's password is set on the step-13 branch.`,
			{ cause: error },
		);
	} finally {
		await client.end().catch(() => {});
	}

	const body = JSON.stringify({
		name: HYPERDRIVE_NAME,
		origin: {
			scheme: "postgres",
			host: NEON_HOST,
			port: NEON_PORT,
			database: NEON_DB,
			user: NEON_USER,
			password,
		},
		caching: { disabled: true },
	});

	console.log(`Creating Hyperdrive config "${HYPERDRIVE_NAME}" (caching disabled)...`);
	const result = spawnSync(process.execPath, [CF_BIN, "hyperdrive", "create", "--body", body], {
		stdio: "inherit",
	});
	if (result.status !== 0) {
		process.exit(result.status ?? 1);
	}
	console.log(
		`\nDone! Delete ${IS_ENTERPRISE ? "hyperdrive-enterprise.json" : "hyperdrive.json"} if it still exists, and share ONLY the returned id.`,
	);
}

main().catch((error: unknown) => {
	console.error("ERROR:", error instanceof Error ? error.message : String(error));
	process.exit(1);
});
