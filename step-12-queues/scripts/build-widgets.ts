// Build each React widget independently into a single self-contained HTML file
// inside `dist-widgets/` so Cloudflare Workers can import and serve them as
// `ui://` MCP Apps resources without runtime filesystem access or CDN fetches.
//
// Usage:
//   npm run build:widgets

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

const ROOT_DIR = resolve(import.meta.dirname, "..");
const WIDGETS_DIR = resolve(ROOT_DIR, "widgets");
const OUT_DIR = resolve(ROOT_DIR, "dist-widgets");

const WIDGET_ENTRIES = ["orders-table", "sales-chart", "order-form"] as const;

const FORBIDDEN_BUNDLE_PATTERNS: Array<{ label: string; regex: RegExp }> = [
	{ label: "external script URL", regex: /<script[^>]+src=["']https?:\/\//i },
	{ label: "external stylesheet URL", regex: /<link[^>]+href=["']https?:\/\//i },
	{ label: "ChatGPT-specific window.openai API", regex: /\bwindow\.openai\b/ },
];

const FORBIDDEN_SOURCE_PATTERNS: Array<{ label: string; regex: RegExp }> = [
	{ label: "React dangerouslySetInnerHTML", regex: /\bdangerouslySetInnerHTML\b/ },
	{ label: "direct innerHTML assignment", regex: /\.innerHTML\s*=/ },
	{ label: "ChatGPT-specific window.openai API", regex: /\bwindow\.openai\b/ },
];

function validateWidgetSource(name: string, entryDir: string): void {
	const files = readdirSync(entryDir, { recursive: true, withFileTypes: true });
	for (const entry of files) {
		if (!entry.isFile() || !/\.(ts|tsx|js|jsx|html)$/.test(entry.name)) {
			continue;
		}
		const content = readFileSync(resolve(entry.parentPath, entry.name), "utf8");
		for (const rule of FORBIDDEN_SOURCE_PATTERNS) {
			if (rule.regex.test(content)) {
				throw new Error(
					`Widget "${name}" source (${entry.name}) failed safety check: found ${rule.label}.`,
				);
			}
		}
	}
}

function validateSelfContainedBundle(name: string, html: string): void {
	if (!html.toLowerCase().includes("<!doctype html>")) {
		throw new Error(`Widget "${name}" output is missing <!doctype html>.`);
	}
	if (/<script[^>]+src=["']\.\//i.test(html) || /<link[^>]+href=["']\.\//i.test(html)) {
		throw new Error(
			`Widget "${name}" still references an external relative asset; vite-plugin-singlefile did not inline everything.`,
		);
	}
	for (const rule of FORBIDDEN_BUNDLE_PATTERNS) {
		if (rule.regex.test(html)) {
			throw new Error(`Widget "${name}" failed sandbox check: found ${rule.label}.`);
		}
	}
}

async function buildAllWidgets(): Promise<void> {
	rmSync(OUT_DIR, { recursive: true, force: true });
	mkdirSync(OUT_DIR, { recursive: true });

	console.log(`Building ${WIDGET_ENTRIES.length} self-contained MCP App widgets...`);
	validateWidgetSource("shared", resolve(WIDGETS_DIR, "shared"));

	for (const name of WIDGET_ENTRIES) {
		const entryHtml = resolve(WIDGETS_DIR, `${name}.html`);
		if (!existsSync(entryHtml)) {
			throw new Error(`Missing widget HTML entry: ${entryHtml}`);
		}
		validateWidgetSource(name, resolve(WIDGETS_DIR, name));

		// Build one HTML entry per Vite pass so vite-plugin-singlefile inlines all
		// JS, CSS, and React code into a single standalone HTML file with zero chunks.
		await build({
			configFile: false,
			root: WIDGETS_DIR,
			logLevel: "warn",
			plugins: [react(), viteSingleFile()],
			build: {
				outDir: OUT_DIR,
				emptyOutDir: false,
				target: "es2022",
				assetsInlineLimit: 100 * 1024 * 1024,
				cssCodeSplit: false,
				minify: true,
				rollupOptions: {
					input: entryHtml,
				},
			},
		});

		const outputPath = resolve(OUT_DIR, `${name}.html`);
		if (!existsSync(outputPath)) {
			throw new Error(`Expected single-file output not found: ${outputPath}`);
		}

		const html = readFileSync(outputPath, "utf8");
		validateSelfContainedBundle(name, html);

		const bytes = statSync(outputPath).size;
		const kb = (bytes / 1024).toFixed(1);
		console.log(`  built dist-widgets/${name}.html (${kb} KiB)`);
	}

	console.log("All MCP App widgets built and verified.");
}

buildAllWidgets().catch((error: unknown) => {
	console.error("Widget build failed:", error instanceof Error ? error.message : String(error));
	process.exit(1);
});
