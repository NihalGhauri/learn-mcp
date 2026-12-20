import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "learn-mcp-step-02",
		compatibilityDate: "2026-12-20",
		entrypoint,
		env: {
			NOTES: bindings.kv({ id: "1f33cd6c74234b33a943853b8e3db159" }),
		},
	},
});
