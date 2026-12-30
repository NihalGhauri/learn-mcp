// Single source of truth for multi-tenant context resolution and scoping helpers.
// Step 07: Multi-Tenant MCP Servers and Databases (Book Lessons 18.9, 18.10, 18.12, 18.14).
//
// Rules enforced here:
//   - The company (orgId) and user (userId) come ONLY from the verified OAuth token.
//   - Membership, role, and isolation tier are re-read from D1 on EVERY request,
//     so a removed member or demoted admin loses access on their very next call.
//   - KV keys, Durable Object names, and background envelopes always start with
//     or carry the verified tenant ID.

import type { AuthInfo } from "@modelcontextprotocol/server";

export const TENANT_TIERS = ["shared", "dedicated"] as const;
export type TenantTier = (typeof TENANT_TIERS)[number];

export const TENANT_DB_BINDINGS = ["HYPERDRIVE", "HYPERDRIVE_ENTERPRISE"] as const;
export type TenantDatabaseBindingName = (typeof TENANT_DB_BINDINGS)[number];

/**
 * Resolved once per verified `/mcp` request and passed to every tool, resource,
 * and prompt handler.
 */
export interface TenantContext {
	orgId: string;
	userId: string;
	role: string;
	tier: TenantTier;
	databaseBinding: TenantDatabaseBindingName;
	clientId: string;
	requestId: string;
}

/**
 * Required envelope carried by every queue message (Step 12), Workflow run
 * (Step 13), Task (Step 14), and Event (Step 15). Handlers re-check current
 * membership and role in D1 before every consequential action.
 */
export interface TenantEnvelope {
	orgId: string;
	userId: string;
	requestId: string;
}

export interface TokenClaims {
	sub?: unknown;
	org_id?: unknown;
	azp?: unknown;
	role?: unknown;
	tier?: unknown;
}

export type ResolveTenantResult =
	| { ok: true; ctx: TenantContext }
	| { ok: false; status: 403; message: string };

const SAFE_SEGMENT_RE = /^[a-zA-Z0-9._-]+$/;

function assertSafeSegment(value: string, label: string): string {
	const trimmed = value.trim();
	if (!trimmed) {
		throw new Error(`${label} cannot be empty.`);
	}
	if (trimmed.includes(":") || trimmed.includes("..") || !SAFE_SEGMENT_RE.test(trimmed)) {
		throw new Error(
			`${label} contains invalid characters (allowed: letters, digits, ".", "_", "-").`,
		);
	}
	return trimmed;
}

function normalizeTier(raw: string | null | undefined): TenantTier {
	return raw === "dedicated" ? "dedicated" : "shared";
}

function normalizeBinding(
	rawBinding: string | null | undefined,
	tier: TenantTier,
): TenantDatabaseBindingName {
	if (tier === "dedicated") {
		return "HYPERDRIVE_ENTERPRISE";
	}
	return rawBinding === "HYPERDRIVE_ENTERPRISE" ? "HYPERDRIVE_ENTERPRISE" : "HYPERDRIVE";
}

/**
 * Resolve `{ orgId, userId, role, tier, databaseBinding }` from verified token
 * claims and a live D1 lookup across `member`, `organization`, and `tenants`.
 * Never trusts `role` or `tier` claims inside the JWT.
 */
export async function resolveTenantContext(
	db: D1Database,
	claims: TokenClaims,
	requestId: string = crypto.randomUUID(),
): Promise<ResolveTenantResult> {
	const userId = typeof claims.sub === "string" ? claims.sub.trim() : "";
	const orgId = typeof claims.org_id === "string" ? claims.org_id.trim() : "";
	const clientId = typeof claims.azp === "string" ? claims.azp.trim() : "";

	if (!userId || !orgId) {
		return {
			ok: false,
			status: 403,
			message: "Forbidden: access token is missing required user or organization claims.",
		};
	}

	const row = await db
		.prepare(
			`SELECT
				m."role" AS "role",
				COALESCE(t."tier", o."tier") AS "tier",
				t."databaseBinding" AS "databaseBinding"
			 FROM "member" m
			 INNER JOIN "organization" o ON o."id" = m."organizationId"
			 LEFT JOIN "tenants" t ON t."orgId" = o."id"
			 WHERE m."organizationId" = ? AND m."userId" = ?
			 LIMIT 1`,
		)
		.bind(orgId, userId)
		.first<{ role: string; tier: string; databaseBinding: string | null }>();

	if (!row || !row.role) {
		return {
			ok: false,
			status: 403,
			message: "Forbidden: user is no longer a member of the authorized company.",
		};
	}

	const tier = normalizeTier(row.tier);
	return {
		ok: true,
		ctx: {
			orgId,
			userId,
			role: row.role,
			tier,
			databaseBinding: normalizeBinding(row.databaseBinding, tier),
			clientId,
			requestId,
		},
	};
}

/**
 * Extract the verified TenantContext attached to AuthInfo.extra by the /mcp guard.
 */
export function getTenantContextFromAuthInfo(authInfo: AuthInfo | undefined): TenantContext {
	const extra = authInfo?.extra;
	const orgId = typeof extra?.orgId === "string" ? extra.orgId : "";
	const userId = typeof extra?.userId === "string" ? extra.userId : "";
	const role = typeof extra?.role === "string" ? extra.role : "";
	const rawTier = typeof extra?.tier === "string" ? extra.tier : "";
	const rawBinding = typeof extra?.databaseBinding === "string" ? extra.databaseBinding : "";
	const requestId = typeof extra?.requestId === "string" ? extra.requestId : "";
	const clientId = authInfo?.clientId ?? "";

	if (
		!orgId ||
		!userId ||
		!role ||
		!requestId ||
		(rawTier !== "shared" && rawTier !== "dedicated") ||
		(rawBinding !== "HYPERDRIVE" && rawBinding !== "HYPERDRIVE_ENTERPRISE")
	) {
		throw new Error("Missing verified tenant context on MCP request.");
	}

	return { orgId, userId, role, tier: rawTier, databaseBinding: rawBinding, clientId, requestId };
}

/**
 * Check whether the caller's live role grants company-admin access.
 * Returns null if allowed, or a 403 message string if denied.
 */
export function requireAdminRole(ctx: Pick<TenantContext, "role">): string | null {
	if (ctx.role === "admin" || ctx.role === "owner") {
		return null;
	}
	return "Forbidden (403): Only company admins can perform this action.";
}

/**
 * Build a tenant-scoped key for Workers KV or caches: `org:<orgId>:<part1>:<part2>`.
 * Rejects empty segments, colons, path traversal, and whitespace so keys cannot
 * escape their company prefix.
 */
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: Array<string>): string {
	const org = assertSafeSegment(ctx.orgId, "orgId");
	if (parts.length === 0) {
		throw new Error("tenantKey requires at least one key segment.");
	}
	const safeParts = parts.map((part, idx) => assertSafeSegment(part, `key part[${idx}]`));
	return `org:${org}:${safeParts.join(":")}`;
}

/**
 * Build a tenant-scoped Durable Object name (Step 11+):
 *   - Default (per-user state): `org:<orgId>:user:<userId>`
 *   - Named company-wide scope: `org:<orgId>:<scope>`
 */
export function tenantObjectName(
	ctx: Pick<TenantContext, "orgId" | "userId">,
	scope?: string,
): string {
	const org = assertSafeSegment(ctx.orgId, "orgId");
	if (scope !== undefined) {
		const safeScope = assertSafeSegment(scope, "scope");
		return `org:${org}:${safeScope}`;
	}
	const user = assertSafeSegment(ctx.userId, "userId");
	return `org:${org}:user:${user}`;
}

/**
 * Create the minimal tenant envelope carried by background messages, Workflows,
 * Tasks, and Events so handlers can re-check live membership and role later.
 */
export function createTenantEnvelope(ctx: TenantContext): TenantEnvelope {
	return {
		orgId: ctx.orgId,
		userId: ctx.userId,
		requestId: ctx.requestId,
	};
}

/**
 * Look up a company's database routing (`tier`, `databaseBinding`) in D1 without
 * requiring an active user membership. Used by background consumers only to mark
 * an import `refused` or record DLQ failures in the company's own database (shared
 * or dedicated) after a user has been removed — never grants user access.
 */
export async function resolveCompanyDbContext(
	db: D1Database,
	orgId: string,
): Promise<Pick<TenantContext, "orgId" | "tier" | "databaseBinding"> | null> {
	const trimmedOrgId = orgId.trim();
	if (!trimmedOrgId) {
		return null;
	}
	const row = await db
		.prepare(
			`SELECT
				COALESCE(t."tier", o."tier") AS "tier",
				t."databaseBinding" AS "databaseBinding"
			 FROM "organization" o
			 LEFT JOIN "tenants" t ON t."orgId" = o."id"
			 WHERE o."id" = ?
			 LIMIT 1`,
		)
		.bind(trimmedOrgId)
		.first<{ tier: string | null; databaseBinding: string | null }>();
	if (!row) {
		return null;
	}
	const tier = normalizeTier(row.tier);
	return {
		orgId: trimmedOrgId,
		tier,
		databaseBinding: normalizeBinding(row.databaseBinding, tier),
	};
}
