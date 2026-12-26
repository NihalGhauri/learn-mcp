// Registers Skills over MCP (io.modelcontextprotocol/skills) using MCP SDK v2's
// built-in SkillsExtension (`@modelcontextprotocol/server/ext/skills`).
//
// Serves two skills from ONE SkillsExtension / SkillSource (the SDK allows only
// one SkillsExtension per McpServer):
//   1. Shared `monthly-sales-review` — static markdown bundled via Vite `?raw`.
//   2. Per-company `company-playbook` — rendered per request from the caller's
//      Neon row (`public.company_playbooks`) under forced RLS via `ctx`.
//
// SDK handles: protocol method wiring (skills/list, skills/get, resources/read),
// capability advertisement, URI matching, frontmatter parsing, size/file limits,
// and SHA-256 digests.
// We still decide: which skills each caller (`TenantContext`) may see, the cache
// scope (`private` so caller-specific results never leak across tenants), and
// keeping admin-entered playbook text strictly as quoted plain data.

import type { McpServer } from "@modelcontextprotocol/server";
import {
	skillEntry,
	SkillsExtension,
	type Skill,
	type SkillSource,
} from "@modelcontextprotocol/server/ext/skills";
import monthlySalesReviewMd from "../skills/monthly-sales-review/SKILL.md?raw";
import {
	type CompanyPlaybook,
	getCompanyPlaybook,
	renderCompanyPlaybookSkill,
} from "./company-playbook.ts";
import type { TenantContext } from "./tenant.ts";
import type { TenantDatabaseBindings } from "./tenant-router.ts";

export const SKILL_URIS = {
	monthlySalesReview: "skill://monthly-sales-review/SKILL.md",
	companyPlaybook: "skill://company-playbook/SKILL.md",
} as const;

export const SHARED_SKILL_FILES = {
	monthlySalesReview: monthlySalesReviewMd,
} as const;

export type PlaybookLoader = (ctx: TenantContext) => Promise<CompanyPlaybook>;

export interface SkillsExtensionOptions {
	loadPlaybook?: PlaybookLoader;
	env?: TenantDatabaseBindings;
}

// Cache the shared skill entry Promise per isolate (identical for all tenants).
let monthlySalesReviewEntryPromise: Promise<Skill> | null = null;

function getMonthlySalesReviewEntry(): Promise<Skill> {
	if (!monthlySalesReviewEntryPromise) {
		monthlySalesReviewEntryPromise = skillEntry("monthly-sales-review", {
			"SKILL.md": monthlySalesReviewMd,
		});
	}
	return monthlySalesReviewEntryPromise;
}

async function buildCompanyPlaybook(
	ctx: TenantContext,
	loadPlaybook: PlaybookLoader,
): Promise<{ entry: Skill; markdown: string }> {
	const playbook = await loadPlaybook(ctx);
	const markdown = renderCompanyPlaybookSkill(playbook);
	// Always compute fresh SHA-256 digest & byte size via skillEntry() rather than
	// marking resources "dynamic", so clients detect changes and re-prompt approval.
	const entry = await skillEntry("company-playbook", {
		"SKILL.md": markdown,
	});
	return { entry, markdown };
}

/**
 * Create the single SkillsExtension for an authenticated caller's McpServer.
 * Always uses `cacheScope: "private"` and `ttlMs: 0` so per-company skill lists,
 * manifests, and contents never leak across tenants through any shared cache.
 */
export function createSkillsExtension(
	ctx: TenantContext,
	options: SkillsExtensionOptions = {},
): SkillsExtension {
	const loadPlaybook: PlaybookLoader =
		options.loadPlaybook ??
		(async (tenantCtx) => {
			if (!options.env) {
				throw new Error("Tenant database bindings are required to load company-playbook.");
			}
			return getCompanyPlaybook(tenantCtx, options.env);
		});

	const source: SkillSource = {
		async list() {
			const shared = await getMonthlySalesReviewEntry();
			try {
				const { entry: playbook } = await buildCompanyPlaybook(ctx, loadPlaybook);
				return { skills: [shared, playbook] };
			} catch (error) {
				// Degrade gracefully without serving stale or wrong-tenant data.
				const errorName = error instanceof Error ? error.name : typeof error;
				console.error("skills/list: failed to load company-playbook", {
					errorName,
					orgId: ctx.orgId,
				});
				return { skills: [shared] };
			}
		},
		async get(uri) {
			// Accept exact known URIs only — reject company-ID probes or traversal paths.
			if (uri === SKILL_URIS.monthlySalesReview) {
				return getMonthlySalesReviewEntry();
			}
			if (uri === SKILL_URIS.companyPlaybook) {
				const { entry } = await buildCompanyPlaybook(ctx, loadPlaybook);
				return entry;
			}
			return undefined;
		},
		async read(uri) {
			if (uri === SKILL_URIS.monthlySalesReview) {
				return {
					text: monthlySalesReviewMd,
					mimeType: "text/markdown",
				};
			}
			if (uri === SKILL_URIS.companyPlaybook) {
				const { markdown } = await buildCompanyPlaybook(ctx, loadPlaybook);
				return {
					text: markdown,
					mimeType: "text/markdown",
				};
			}
			return undefined;
		},
	};

	return new SkillsExtension({
		source,
		cacheHint: {
			ttlMs: 0,
			cacheScope: "private",
		},
		strict: true,
	});
}

/**
 * Attach the Skills over MCP extension to a per-request McpServer before connecting.
 */
export function registerSkillsExtension(
	server: McpServer,
	ctx: TenantContext,
	options: SkillsExtensionOptions = {},
): SkillsExtension {
	const extension = createSkillsExtension(ctx, options);
	extension.attach(server);
	return extension;
}
