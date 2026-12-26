// Better Auth configuration for step-08-semantic-search-pgvector.
// Acts as the OAuth 2.1 authorization server (via @better-auth/mcp) and manages
// users, sessions, companies (organizations), roles, and registered clients in D1.

import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { sso } from "@better-auth/sso";
import { betterAuth } from "better-auth";
import { jwt } from "better-auth/plugins";
import { organization } from "better-auth/plugins/organization";
import { fetchClientMetadataResource } from "./cimd-fetch.ts";

export interface AuthEnv {
	AUTH_DB: D1Database;
	BETTER_AUTH_SECRET: string;
	BETTER_AUTH_URL?: string;
	SSO_TRUSTED_IDP_ORIGINS?: string;
}

export interface CompanyMembership {
	organizationId: string;
	organizationName: string;
	role: string;
}

function isLocalOrigin(rawUrl: string): boolean {
	try {
		const { hostname } = new URL(rawUrl);
		return (
			hostname === "localhost" ||
			hostname === "127.0.0.1" ||
			hostname === "::1" ||
			hostname === "[::1]"
		);
	} catch {
		return false;
	}
}

let warnedLocalhostInProd = false;

/**
 * Normalize the base URL by stripping trailing slashes.
 * Always prefers a non-localhost BETTER_AUTH_URL when configured.
 * If BETTER_AUTH_URL is unset — or accidentally left at localhost on a deployed
 * Worker — falls back to the incoming request's non-localhost origin so OAuth
 * discovery and redirects never send Claude/ChatGPT to http://localhost:8787.
 */
export function resolveBaseUrl(
	env: Pick<AuthEnv, "BETTER_AUTH_URL">,
	fallbackOrigin?: string,
): string {
	const configured = env.BETTER_AUTH_URL?.trim().replace(/\/+$/, "");
	const fallback = fallbackOrigin?.trim().replace(/\/+$/, "");

	if (configured && !(isLocalOrigin(configured) && fallback && !isLocalOrigin(fallback))) {
		return configured;
	}

	if (fallback && !isLocalOrigin(fallback)) {
		if (!warnedLocalhostInProd) {
			warnedLocalhostInProd = true;
			console.warn(
				`BETTER_AUTH_URL is ${configured ? `set to localhost (${configured})` : "unset"}; using deployed request origin ${fallback}. Set BETTER_AUTH_URL with \`cf workers secrets update BETTER_AUTH_URL\`.`,
			);
		}
		return fallback;
	}

	return configured || fallback || "http://localhost:8787";
}

/**
 * Look up a user's current role in a specific company directly in D1.
 * Always called per request so role changes or removals take effect immediately.
 */
export async function getMemberRole(
	db: D1Database,
	organizationId: string,
	userId: string,
): Promise<string | null> {
	const row = await db
		.prepare('SELECT "role" FROM "member" WHERE "organizationId" = ? AND "userId" = ? LIMIT 1')
		.bind(organizationId, userId)
		.first<{ role: string }>();
	return row?.role ?? null;
}

/**
 * Find the user's first company membership in D1 (used as fallback when a session
 * does not yet have an activeOrganizationId).
 */
export async function getDefaultMembership(
	db: D1Database,
	userId: string,
): Promise<CompanyMembership | null> {
	const row = await db
		.prepare(
			`SELECT m."organizationId", o."name" AS "organizationName", m."role"
			 FROM "member" m
			 INNER JOIN "organization" o ON o."id" = m."organizationId"
			 WHERE m."userId" = ?
			 ORDER BY m."createdAt" ASC
			 LIMIT 1`,
		)
		.bind(userId)
		.first<CompanyMembership>();
	return row ?? null;
}

/**
 * Ensure a newly created user has a personal company (tenant) with role "admin".
 */
async function ensurePersonalCompany(
	db: D1Database,
	user: { id: string; name?: string | null; email?: string | null },
): Promise<string> {
	const existing = await getDefaultMembership(db, user.id);
	if (existing) {
		return existing.organizationId;
	}

	const orgId = crypto.randomUUID();
	const memberId = crypto.randomUUID();
	const label = user.name?.trim() || user.email?.split("@")[0]?.trim() || "Personal";
	const orgName = `${label}'s Workspace`;
	const slugBase = label
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 32);
	const slug = `${slugBase || "workspace"}-${orgId.slice(0, 8)}`;
	const now = new Date().toISOString();

	await db.batch([
		db
			.prepare('INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)')
			.bind(orgId, orgName, slug, now),
		db
			.prepare(
				'INSERT OR IGNORE INTO "tenants" ("orgId", "tier", "databaseBinding", "updatedAt") VALUES (?, ?, ?, ?)',
			)
			.bind(orgId, "shared", "HYPERDRIVE", now),
		db
			.prepare(
				'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
			)
			.bind(memberId, orgId, user.id, "admin", now),
	]);

	return orgId;
}

/**
 * Create a Better Auth instance bound to the Worker's D1 database and secrets.
 * Must be created inside the request lifecycle when `env` is resolved, or with
 * the module-level `env` imported from `cloudflare:workers`.
 */
export function createAuth(env: AuthEnv, fallbackOrigin?: string) {
	const baseURL = resolveBaseUrl(env, fallbackOrigin);
	const resource = `${baseURL}/mcp`;
	const isHttps = baseURL.startsWith("https://");

	if (!env.BETTER_AUTH_SECRET || env.BETTER_AUTH_SECRET.length < 16) {
		console.error("BETTER_AUTH_SECRET is missing or too short (expected >= 16 characters).");
	}

	const extraIdpOrigins = (env.SSO_TRUSTED_IDP_ORIGINS ?? "")
		.split(",")
		.map((s) => s.trim())
		.filter((s) => s.startsWith("https://"));

	return betterAuth({
		baseURL,
		secret: env.BETTER_AUTH_SECRET,
		database: env.AUTH_DB,
		trustedOrigins: [baseURL, "https://claude.ai", "https://chatgpt.com", ...extraIdpOrigins],
		emailAndPassword: {
			enabled: true,
			minPasswordLength: 8,
		},
		advanced: {
			useSecureCookies: isHttps,
		},
		databaseHooks: {
			user: {
				create: {
					after: async (user) => {
						await ensurePersonalCompany(env.AUTH_DB, user);
					},
				},
			},
			session: {
				create: {
					before: async (session) => {
						const membership = await getDefaultMembership(env.AUTH_DB, session.userId);
						if (!membership) {
							return { data: session };
						}
						return {
							data: {
								...session,
								activeOrganizationId:
									(session as { activeOrganizationId?: string | null }).activeOrganizationId ??
									membership.organizationId,
							},
						};
					},
				},
			},
		},
		plugins: [
			// Signs JWT access tokens and serves JWKS. Disable setting the jwt header
			// on unrelated session responses as recommended when using @better-auth/mcp.
			jwt({
				disableSettingJwtHeader: true,
			}),

			// Companies (tenants), members, and roles (owner, admin, member).
			organization({
				creatorRole: "admin",
			}),

			// OAuth 2.1 authorization server + RFC 9728 protected resource metadata.
			// CIMD (below) is the preferred registration method; DCR stays enabled as
			// the fallback allowed by the MCP spec for clients that require it.
			mcp({
				loginPage: "/sign-in",
				consentPage: "/consent",
				resource,
				scopes: ["openid", "profile", "email", "offline_access"],
				allowDynamicClientRegistration: true,
				allowUnauthenticatedClientRegistration: true,
				postLogin: {
					page: "/consent",
					shouldRedirect: async () => false,
					consentReferenceId: async ({ user, session }) => {
						const activeOrgId = (session as { activeOrganizationId?: string | null })
							.activeOrganizationId;
						if (activeOrgId) {
							const role = await getMemberRole(env.AUTH_DB, activeOrgId, user.id);
							if (role) {
								return activeOrgId;
							}
						}
						const fallbackOrgId = await ensurePersonalCompany(env.AUTH_DB, user);
						return fallbackOrgId;
					},
				},
				// Attach the verified company ID to the access token.
				// Never put the user's mutable role in the token; /mcp looks up the
				// current role from the `member` table on every request.
				customAccessTokenClaims: async ({ user, referenceId }) => {
					if (!user) {
						return {};
					}
					if (referenceId) {
						const role = await getMemberRole(env.AUTH_DB, referenceId, user.id);
						if (role) {
							return { org_id: referenceId };
						}
					}
					const defaultMembership = await getDefaultMembership(env.AUTH_DB, user.id);
					if (defaultMembership) {
						return { org_id: defaultMembership.organizationId };
					}
					return {};
				},
			}),

			// Client ID Metadata Documents (preferred client registration per MCP 2026-07-28).
			cimd({
				metadataProfile: "mcp-2026-07-28",
				fetchClientMetadataResource,
			}),

			// Per-company SSO (OIDC / SAML) linked to an organization.
			// Staff signing in through a company's linked OIDC provider are provisioned
			// into that organization with the "member" role (least privilege by default).
			sso({
				organizationProvisioning: {
					disabled: false,
					defaultRole: "member",
				},
			}),
		],
	});
}

export type AuthInstance = ReturnType<typeof createAuth>;
