import workersLint from "@cloudflare/oxlint-config/vite-plus";
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
	plugins: [cloudflare()],
	// README.md belongs to the bootcamp, so keep the formatter away from it.
	fmt: { useTabs: true, ignorePatterns: ["README.md", "dist-widgets/**"] },
	lint: {
		extends: [workersLint],
		env: workersLint.env,
		ignorePatterns: [...workersLint.ignorePatterns, "dist-widgets/**"],
		options: { typeAware: true, typeCheck: true },
		overrides: [
			{
				// `import * as entrypoint` lets defineConfig infer the Worker's types.
				// cf only reads the entrypoint's path and doesn't load the module.
				files: ["cloudflare.config.ts"],
				rules: { "import/no-namespace": "off" },
			},
			{
				// Browser-only React widgets run inside an MCP Apps iframe, not Workers.
				files: ["widgets/**"],
				env: { browser: true, node: false },
			},
			{
				// Workers Logs captures console output from the Worker.
				files: ["src/**"],
				rules: {
					"no-console": ["error", { allow: ["log", "warn", "error"] }],
				},
			},
		],
	},
});
