import { builtinModules } from "node:module";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

// Keep Node built-ins (both bare names like "events" and "node:events") external
// so workerd supplies them at runtime while Rolldown pre-bundles CommonJS `pg`.
const nodeBuiltins = [...builtinModules, ...builtinModules.map((mod) => `node:${mod}`)];

export default defineConfig({
	plugins: [cloudflareTest({ config: true, remoteBindings: false })],
	test: {
		deps: {
			optimizer: {
				ssr: {
					enabled: true,
					include: ["pg", "@xmldom/xmldom", "samlify", "fast-xml-parser"],
					rolldownOptions: {
						external: nodeBuiltins,
					},
				},
			},
		},
	},
});
