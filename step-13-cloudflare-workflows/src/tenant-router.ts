// Tenant database router (Step 07).
//
// Single place in the codebase that turns a verified TenantContext into the
// right Hyperdrive binding:
//   - "shared" tier     -> env.HYPERDRIVE (shared Neon DB + forced RLS)
//   - "dedicated" tier  -> env.HYPERDRIVE_ENTERPRISE (dedicated Neon DB + forced RLS)
//
// Security invariant:
//   A dedicated/enterprise company NEVER falls back to the shared database if
//   its binding is missing — failing loudly is safer than mixing tenants.
//   Tools never import Hyperdrive bindings or inspect ctx.tier directly.

import type { Client } from "pg";
import { checkDatabaseConnection, type DatabaseStatus, forTenant } from "./db.ts";
import type { TenantContext, TenantDatabaseBindingName } from "./tenant.ts";

export interface HyperdriveLike {
	connectionString: string;
}

export type TenantDatabaseBindings = Partial<Record<TenantDatabaseBindingName, HyperdriveLike>>;

export class TenantDatabaseConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "TenantDatabaseConfigError";
	}
}

/**
 * Determine which Hyperdrive binding serves this tenant.
 * Uses the live registry record from D1 (`tenants.databaseBinding` / `tier`).
 */
export function resolveTenantBindingName(
	ctx: Pick<TenantContext, "tier" | "databaseBinding">,
): TenantDatabaseBindingName {
	if (ctx.tier === "dedicated") {
		return "HYPERDRIVE_ENTERPRISE";
	}
	return ctx.databaseBinding === "HYPERDRIVE_ENTERPRISE" ? "HYPERDRIVE_ENTERPRISE" : "HYPERDRIVE";
}

/**
 * Resolve the connection string for this tenant without ever falling back from
 * a dedicated enterprise database to the shared database.
 */
export function resolveTenantConnectionString(
	ctx: Pick<TenantContext, "tier" | "databaseBinding">,
	bindings: TenantDatabaseBindings,
): { bindingName: TenantDatabaseBindingName; connectionString: string } {
	const bindingName = resolveTenantBindingName(ctx);
	const connectionString = bindings[bindingName]?.connectionString?.trim();
	if (!connectionString) {
		throw new TenantDatabaseConfigError(
			`Tenant database binding "${bindingName}" is not configured.`,
		);
	}
	return { bindingName, connectionString };
}

/**
 * Run business queries for this verified tenant against the right database
 * inside a transaction with `set_config('app.tenant_id', $1, true)`.
 */
export async function withTenantDb<T>(
	ctx: Pick<TenantContext, "orgId" | "tier" | "databaseBinding">,
	bindings: TenantDatabaseBindings,
	fn: (client: Client) => Promise<T>,
): Promise<T> {
	const { connectionString } = resolveTenantConnectionString(ctx, bindings);
	return forTenant({ orgId: ctx.orgId, connectionString }, fn);
}

/**
 * Run the read-only database connectivity check against this tenant's assigned
 * database (never exposes binding names, URLs, or credentials).
 */
export async function checkTenantDatabase(
	ctx: Pick<TenantContext, "tier" | "databaseBinding">,
	bindings: TenantDatabaseBindings,
): Promise<DatabaseStatus> {
	const { connectionString } = resolveTenantConnectionString(ctx, bindings);
	return checkDatabaseConnection(connectionString);
}
