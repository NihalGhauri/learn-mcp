// Multi-tenant company & lifecycle tools for Step 07 (Book Lessons 18.14, 19.11).
//
// Tools in this module:
//   - list_my_companies        (read-only, D1 scoped strictly to ctx.userId)
//   - get_company_settings     (read-only, Neon via tenant router + KV cache)
//   - update_company_settings  (admin-only, Neon via tenant router + KV invalidation)
//   - invite_member            (admin-only, Better Auth adapter; no email sent)
//   - remove_member            (admin-only, Better Auth adapter; instant revocation)
//
// Browser endpoint helper:
//   - acceptInvitationForSession (requires signed-in session + emailVerified=true
//     + exact email match; documented limit in TENANCY.md)

import { z } from "zod";
import type { AuthInstance } from "./auth.ts";
import type { QueryableDbClient } from "./sales-queries.ts";
import { requireAdminRole, type TenantContext, tenantKey } from "./tenant.ts";
import { type TenantDatabaseBindings, withTenantDb } from "./tenant-router.ts";

// ---- Constants & defaults ----

export const DEFAULT_COMPANY_SETTINGS = {
	currency: "USD",
	fiscal_year_start_month: 1,
	sales_threshold: 1000,
} as const;

const SETTINGS_CACHE_TTL_SECONDS = 60;
const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// ---- Zod 4 schemas (strict, no caller-supplied org_id or user_id) ----

export const ListMyCompaniesInput = z.object({}).strict();

export const CompanySettingsSchema = z.object({
	currency: z
		.string()
		.trim()
		.toUpperCase()
		.regex(/^[A-Z]{3}$/, "Use a 3-letter ISO 4217 currency code (e.g. USD, PKR, EUR)."),
	fiscal_year_start_month: z
		.number()
		.int("fiscal_year_start_month must be a whole number.")
		.min(1, "Use a month from 1 (January) to 12 (December).")
		.max(12, "Use a month from 1 (January) to 12 (December)."),
	sales_threshold: z
		.number()
		.finite()
		.min(0, "sales_threshold must be zero or positive.")
		.max(1_000_000_000, "sales_threshold is too large."),
});

export type CompanySettings = z.output<typeof CompanySettingsSchema>;

export const GetCompanySettingsInput = z.object({}).strict();

export const UpdateCompanySettingsInput = CompanySettingsSchema.partial()
	.strict()
	.refine((v) => Object.keys(v).length > 0, {
		message:
			"Provide at least one setting to update (currency, fiscal_year_start_month, or sales_threshold).",
	});

export type UpdateCompanySettingsParams = z.output<typeof UpdateCompanySettingsInput>;

export const InviteMemberInput = z
	.object({
		email: z.string().trim().toLowerCase().email("Provide a valid email address.").max(254),
		role: z
			.enum(["member", "admin"])
			.default("member")
			.describe("Role to grant when the invitee accepts (member or admin)."),
	})
	.strict();

export type InviteMemberParams = z.output<typeof InviteMemberInput>;

export const RemoveMemberInput = z
	.object({
		member_email: z
			.string()
			.trim()
			.toLowerCase()
			.email("Provide the member's exact email address.")
			.max(254)
			.describe("Email of the member to remove from the active company."),
	})
	.strict();

export type RemoveMemberParams = z.output<typeof RemoveMemberInput>;

// ---- Shared domain error ----

export class CompanyToolError extends Error {
	readonly status: number;

	constructor(message: string, status = 400) {
		super(message);
		this.name = "CompanyToolError";
		this.status = status;
	}
}

// ---- Minimal KV interface (works with real Workers KV and unit-test fakes) ----

export interface SettingsKvLike {
	get(key: string, type: "json"): Promise<unknown>;
	put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
	delete(key: string): Promise<void>;
}

// ---- Minimal Better Auth adapter contract ----

interface BetterAuthAdapterLike {
	create<T extends Record<string, unknown>>(args: {
		model: string;
		data: T;
	}): Promise<T & { id: string }>;
	findOne<T>(args: {
		model: string;
		where: Array<{ field: string; value: string }>;
	}): Promise<T | null>;
	update<T>(args: {
		model: string;
		where: Array<{ field: string; value: string }>;
		update: Record<string, unknown>;
	}): Promise<T | null>;
	delete(args: { model: string; where: Array<{ field: string; value: string }> }): Promise<void>;
}

async function getAuthAdapter(auth: AuthInstance): Promise<BetterAuthAdapterLike> {
	const context = await auth.$context;
	return context.adapter as unknown as BetterAuthAdapterLike;
}

// ---- 1. list_my_companies ----

export interface MyCompanyRow {
	organizationId: string;
	name: string;
	slug: string;
	role: string;
	isActive: boolean;
}

export async function listMyCompanies(
	authDb: D1Database,
	ctx: Pick<TenantContext, "userId" | "orgId">,
): Promise<{ companies: Array<MyCompanyRow>; note: string }> {
	const result = await authDb
		.prepare(
			`SELECT o."id" AS "organizationId", o."name", o."slug", m."role"
			 FROM "member" m
			 INNER JOIN "organization" o ON o."id" = m."organizationId"
			 WHERE m."userId" = ?
			 ORDER BY o."createdAt" ASC`,
		)
		.bind(ctx.userId)
		.all<{ organizationId: string; name: string; slug: string; role: string }>();

	const companies = result.results.map((row) => ({
		...row,
		isActive: row.organizationId === ctx.orgId,
	}));

	return {
		companies,
		note: "To work in another company, reconnect this MCP server and choose that company during sign-in. No tool changes the company a token speaks for.",
	};
}

// ---- 2. get_company_settings & update_company_settings (Neon RLS + KV cache) ----

export async function readCompanySettingsFromDb(
	client: QueryableDbClient,
	orgId: string,
): Promise<CompanySettings> {
	const res = await client.query<{
		currency: string;
		fiscal_year_start_month: number;
		sales_threshold: string;
	}>(
		`SELECT currency, fiscal_year_start_month, sales_threshold::text AS sales_threshold
		 FROM public.company_settings
		 WHERE org_id = $1
		 LIMIT 1`,
		[orgId],
	);
	const row = res.rows[0];
	if (!row) {
		return { ...DEFAULT_COMPANY_SETTINGS };
	}
	return {
		currency: row.currency,
		fiscal_year_start_month: Number(row.fiscal_year_start_month),
		sales_threshold: Number(row.sales_threshold),
	};
}

export async function upsertCompanySettingsInDb(
	client: QueryableDbClient,
	orgId: string,
	patch: UpdateCompanySettingsParams,
): Promise<CompanySettings> {
	const current = await readCompanySettingsFromDb(client, orgId);
	const next: CompanySettings = {
		currency: patch.currency ?? current.currency,
		fiscal_year_start_month: patch.fiscal_year_start_month ?? current.fiscal_year_start_month,
		sales_threshold: patch.sales_threshold ?? current.sales_threshold,
	};

	const res = await client.query<{
		currency: string;
		fiscal_year_start_month: number;
		sales_threshold: string;
	}>(
		`INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_at)
		 VALUES ($1, $2, $3, $4, NOW())
		 ON CONFLICT (org_id) DO UPDATE SET
			currency = EXCLUDED.currency,
			fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
			sales_threshold = EXCLUDED.sales_threshold,
			updated_at = NOW()
		 RETURNING currency, fiscal_year_start_month, sales_threshold::text AS sales_threshold`,
		[orgId, next.currency, next.fiscal_year_start_month, next.sales_threshold],
	);

	const row = res.rows[0] ?? {
		currency: next.currency,
		fiscal_year_start_month: next.fiscal_year_start_month,
		sales_threshold: String(next.sales_threshold),
	};
	return {
		currency: row.currency,
		fiscal_year_start_month: Number(row.fiscal_year_start_month),
		sales_threshold: Number(row.sales_threshold),
	};
}

export async function getCompanySettings(
	ctx: TenantContext,
	bindings: TenantDatabaseBindings,
	kv: SettingsKvLike | undefined,
): Promise<{ settings: CompanySettings; source: "cache" | "database"; cacheKey: string }> {
	const cacheKey = tenantKey(ctx, "settings");

	if (kv) {
		const cached = await kv.get(cacheKey, "json");
		const parsed = CompanySettingsSchema.safeParse(cached);
		if (parsed.success) {
			return { settings: parsed.data, source: "cache", cacheKey };
		}
	}

	const settings = await withTenantDb(ctx, bindings, (client) =>
		readCompanySettingsFromDb(client, ctx.orgId),
	);

	if (kv) {
		await kv.put(cacheKey, JSON.stringify(settings), {
			expirationTtl: SETTINGS_CACHE_TTL_SECONDS,
		});
	}

	return { settings, source: "database", cacheKey };
}

export async function updateCompanySettings(
	ctx: TenantContext,
	bindings: TenantDatabaseBindings,
	kv: SettingsKvLike | undefined,
	input: UpdateCompanySettingsParams,
): Promise<{ settings: CompanySettings; cacheCleared: boolean; cacheKey: string }> {
	const denied = requireAdminRole(ctx);
	if (denied) {
		throw new CompanyToolError(denied, 403);
	}

	const parsed = UpdateCompanySettingsInput.safeParse(input);
	if (!parsed.success) {
		const details = parsed.error.issues
			.map((i) => `${i.path.join(".") || "input"}: ${i.message}`)
			.join("; ");
		throw new CompanyToolError(`Invalid settings update (${details}).`, 400);
	}

	const settings = await withTenantDb(ctx, bindings, (client) =>
		upsertCompanySettingsInDb(client, ctx.orgId, parsed.data),
	);

	const cacheKey = tenantKey(ctx, "settings");
	let cacheCleared = false;
	if (kv) {
		await kv.delete(cacheKey);
		cacheCleared = true;
	}

	return { settings, cacheCleared, cacheKey };
}

// ---- 3. invite_member & remove_member (via Better Auth database adapter) ----

export async function inviteMember(
	auth: AuthInstance,
	authDb: D1Database,
	ctx: TenantContext,
	baseURL: string,
	input: InviteMemberParams,
): Promise<{
	invitationId: string;
	email: string;
	role: "member" | "admin";
	expiresAt: string;
	acceptUrl: string;
	note: string;
}> {
	const denied = requireAdminRole(ctx);
	if (denied) {
		throw new CompanyToolError(denied, 403);
	}

	const parsed = InviteMemberInput.safeParse(input);
	if (!parsed.success) {
		throw new CompanyToolError("Provide a valid email address and role (member or admin).", 400);
	}

	const { email, role } = parsed.data;

	// Avoid duplicating an existing membership inside this company.
	const existingMember = await authDb
		.prepare(
			`SELECT m."id"
			 FROM "member" m
			 INNER JOIN "user" u ON u."id" = m."userId"
			 WHERE m."organizationId" = ? AND lower(u."email") = ?
			 LIMIT 1`,
		)
		.bind(ctx.orgId, email)
		.first<{ id: string }>();
	if (existingMember) {
		throw new CompanyToolError("That user is already a member of this company.", 409);
	}

	const adapter = await getAuthAdapter(auth);
	const expiresAt = new Date(Date.now() + INVITATION_TTL_MS);

	const created = await adapter.create({
		model: "invitation",
		data: {
			organizationId: ctx.orgId,
			email,
			role,
			status: "pending",
			expiresAt,
			createdAt: new Date(),
			inviterId: ctx.userId,
		},
	});

	return {
		invitationId: created.id,
		email,
		role,
		expiresAt: expiresAt.toISOString(),
		acceptUrl: `${baseURL}/accept-invitation?id=${encodeURIComponent(created.id)}`,
		note: "This server sends no email. Share the accept URL with the invitee; they must sign in with a verified account whose email matches the invitation.",
	};
}

export async function removeMember(
	auth: AuthInstance,
	authDb: D1Database,
	ctx: TenantContext,
	input: RemoveMemberParams,
): Promise<{ removedEmail: string; previousRole: string }> {
	const denied = requireAdminRole(ctx);
	if (denied) {
		throw new CompanyToolError(denied, 403);
	}

	const parsed = RemoveMemberInput.safeParse(input);
	if (!parsed.success) {
		throw new CompanyToolError("Provide the member's valid email address.", 400);
	}

	const targetEmail = parsed.data.member_email;

	const target = await authDb
		.prepare(
			`SELECT m."id", m."userId", m."role", u."email"
			 FROM "member" m
			 INNER JOIN "user" u ON u."id" = m."userId"
			 WHERE m."organizationId" = ? AND lower(u."email") = ?
			 LIMIT 1`,
		)
		.bind(ctx.orgId, targetEmail)
		.first<{ id: string; userId: string; role: string; email: string }>();

	if (!target) {
		throw new CompanyToolError("Member not found in this company.", 404);
	}

	if (target.userId === ctx.userId) {
		throw new CompanyToolError(
			"You cannot remove yourself. Ask another company admin to remove your membership.",
			400,
		);
	}

	if (target.role === "owner") {
		throw new CompanyToolError("Company owners cannot be removed via this tool.", 403);
	}

	const adapter = await getAuthAdapter(auth);
	await adapter.delete({
		model: "member",
		where: [
			{ field: "id", value: target.id },
			{ field: "organizationId", value: ctx.orgId },
		],
	});

	return {
		removedEmail: target.email,
		previousRole: target.role,
	};
}

// ---- 4. Signed-in browser invitation acceptance (emailVerified + exact match) ----

export async function acceptInvitationForSession(
	auth: AuthInstance,
	authDb: D1Database,
	headers: Headers,
	invitationId: string,
): Promise<{ organizationId: string; role: string; status: "accepted" }> {
	const trimmedId = invitationId.trim();
	if (!trimmedId) {
		throw new CompanyToolError("Invitation ID is required.", 400);
	}

	const sessionResult = await auth.api.getSession({ headers });
	if (!sessionResult?.user) {
		throw new CompanyToolError("Sign in first to accept this invitation.", 401);
	}

	const user = sessionResult.user;
	if (!user.emailVerified) {
		throw new CompanyToolError(
			"Your email address must be verified before accepting an invitation (this server sends no email).",
			403,
		);
	}

	const adapter = await getAuthAdapter(auth);
	const invitation = await adapter.findOne<{
		id: string;
		organizationId: string;
		email: string;
		role: string | null;
		status: string;
		expiresAt: string | number | Date;
	}>({
		model: "invitation",
		where: [{ field: "id", value: trimmedId }],
	});

	if (!invitation) {
		throw new CompanyToolError("Invitation not found or not valid for your account.", 404);
	}

	// Check email match BEFORE status/expiry so a signed-in non-invitee cannot
	// distinguish missing, used, expired, or another user's invitation ID (Lesson 19.10).
	const sessionEmail = user.email.trim().toLowerCase();
	const invitedEmail = invitation.email.trim().toLowerCase();
	if (sessionEmail !== invitedEmail) {
		throw new CompanyToolError("Invitation not found or not valid for your account.", 404);
	}

	if (invitation.status !== "pending") {
		throw new CompanyToolError("Invitation not found or not valid for your account.", 404);
	}

	const expiresTime = new Date(invitation.expiresAt).getTime();
	if (!Number.isFinite(expiresTime) || expiresTime < Date.now()) {
		throw new CompanyToolError(
			"This invitation has expired. Ask a company admin for a new one.",
			410,
		);
	}

	const existing = await authDb
		.prepare('SELECT "id" FROM "member" WHERE "organizationId" = ? AND "userId" = ? LIMIT 1')
		.bind(invitation.organizationId, user.id)
		.first<{ id: string }>();

	const role = invitation.role === "admin" ? "admin" : "member";
	if (!existing) {
		await adapter.create({
			model: "member",
			data: {
				organizationId: invitation.organizationId,
				userId: user.id,
				role,
				createdAt: new Date(),
			},
		});
	}

	await adapter.update({
		model: "invitation",
		where: [{ field: "id", value: invitation.id }],
		update: { status: "accepted" },
	});

	return {
		organizationId: invitation.organizationId,
		role,
		status: "accepted",
	};
}
