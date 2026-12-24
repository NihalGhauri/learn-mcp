import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "learn-mcp-step-04",
		compatibilityDate: "2026-12-23",
		compatibilityFlags: ["global_fetch_strictly_public"],
		entrypoint,
		env: {
			NOTES: bindings.kv({ id: "6caeab86c9444444a354523ec038bef8" }),
			AUTH_DB: bindings.d1({ id: "bcf16b0c-80cc-42b0-a6b8-afd6f353e4d0" }),
		},
	},
});
