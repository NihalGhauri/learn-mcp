import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "learn-mcp-step-05",
		compatibilityDate: "2026-12-25",
		compatibilityFlags: ["global_fetch_strictly_public"],
		entrypoint,
		env: {
			// D1 stays for Better Auth (users, sessions, companies, roles, OAuth) only.
			// Business data moves to Neon Postgres via DATABASE_URL (and Hyperdrive in step 6).
			AUTH_DB: bindings.d1({ id: "332a3c6e-9c9a-4a3b-9654-6e84201f88f4" }),
		},
	},
});
