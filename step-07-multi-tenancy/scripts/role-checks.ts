// Pure Postgres query helper shared by scripts/check-role.ts and Vitest tests.
// Reads pg_roles.rolbypassrls (plus neon_superuser membership and unsafe grants)
// and throws if the connector role could bypass row-level security.

export const CONNECTOR_ROLE = "stockroom_app";

export interface RoleCheckRow {
	rolname: string;
	rolcanlogin: boolean;
	rolsuper: boolean;
	rolcreatedb: boolean;
	rolcreaterole: boolean;
	rolreplication: boolean;
	rolbypassrls: boolean;
	is_neon_superuser: boolean;
	can_truncate_business_table: boolean;
	can_use_staging: boolean;
	can_create_public: boolean;
	can_read_migrations: boolean;
}

export interface QueryableClient {
	query<T = Record<string, unknown>>(
		text: string,
		values?: Array<unknown>,
	): Promise<{ rows: Array<T> }>;
}

const ROLE_SECURITY_SQL = `
SELECT
	r.rolname,
	r.rolcanlogin,
	r.rolsuper,
	r.rolcreatedb,
	r.rolcreaterole,
	r.rolreplication,
	r.rolbypassrls,
	EXISTS (
		SELECT 1
		FROM pg_auth_members am
		JOIN pg_roles grp ON grp.oid = am.roleid
		WHERE am.member = r.oid AND grp.rolname = 'neon_superuser'
	) AS is_neon_superuser,
	(
		has_table_privilege(r.rolname, 'public.customers', 'TRUNCATE')
		OR has_table_privilege(r.rolname, 'public.categories', 'TRUNCATE')
		OR has_table_privilege(r.rolname, 'public.products', 'TRUNCATE')
		OR has_table_privilege(r.rolname, 'public.orders', 'TRUNCATE')
		OR has_table_privilege(r.rolname, 'public.order_items', 'TRUNCATE')
		OR has_table_privilege(r.rolname, 'public.company_settings', 'TRUNCATE')
	) AS can_truncate_business_table,
	has_schema_privilege(r.rolname, 'staging', 'USAGE') AS can_use_staging,
	has_schema_privilege(r.rolname, 'public', 'CREATE') AS can_create_public,
	has_table_privilege(r.rolname, 'public.schema_migrations', 'SELECT') AS can_read_migrations
FROM pg_roles r
WHERE r.rolname = $1
LIMIT 1`;

/**
 * Query pg_roles and throw a descriptive Error if the role is missing, has
 * BYPASSRLS / superuser / neon_superuser privileges, or can TRUNCATE / run DDL.
 */
export async function assertRoleLeastPrivilege(
	client: QueryableClient,
	roleName: string = CONNECTOR_ROLE,
): Promise<RoleCheckRow> {
	const res = await client.query<RoleCheckRow>(ROLE_SECURITY_SQL, [roleName]);
	const row = res.rows[0];
	if (!row) {
		throw new Error(
			`Role "${roleName}" does not exist. Run migration 005_connector_role.sql first.`,
		);
	}
	if (row.rolbypassrls) {
		throw new Error(
			`Role "${roleName}" has rolbypassrls = true! Recreate it in SQL with NOBYPASSRLS (not in the Neon Console/API).`,
		);
	}
	if (row.rolsuper) {
		throw new Error(`Role "${roleName}" has rolsuper = true.`);
	}
	if (row.is_neon_superuser) {
		throw new Error(
			`Role "${roleName}" is a member of neon_superuser, which grants BYPASSRLS. Create it in SQL instead.`,
		);
	}
	if (row.rolcreatedb || row.rolcreaterole || row.rolreplication) {
		throw new Error(
			`Role "${roleName}" has excess role flags (createdb=${row.rolcreatedb}, createrole=${row.rolcreaterole}, replication=${row.rolreplication}).`,
		);
	}
	if (row.can_truncate_business_table) {
		throw new Error(
			`Role "${roleName}" has TRUNCATE privilege on a business table (RLS does not apply to TRUNCATE).`,
		);
	}
	if (row.can_use_staging) {
		throw new Error(`Role "${roleName}" has USAGE on the un-scoped staging schema.`);
	}
	if (row.can_create_public) {
		throw new Error(`Role "${roleName}" has CREATE on the public schema.`);
	}
	if (row.can_read_migrations) {
		throw new Error(`Role "${roleName}" can read public.schema_migrations.`);
	}
	return row;
}
