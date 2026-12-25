import { describe, expect, it } from "vitest";
import roleMigrationSql from "../db/migrations/005_connector_role.sql?raw";
import {
	assertRoleLeastPrivilege,
	type QueryableClient,
	type RoleCheckRow,
} from "../scripts/role-checks.ts";

function makeClient(row: RoleCheckRow | undefined): QueryableClient {
	return {
		async query<T>() {
			return { rows: (row ? [row] : []) as Array<T> };
		},
	};
}

const SAFE_ROLE: RoleCheckRow = {
	rolname: "stockroom_app",
	rolcanlogin: true,
	rolsuper: false,
	rolcreatedb: false,
	rolcreaterole: false,
	rolreplication: false,
	rolbypassrls: false,
	is_neon_superuser: false,
	can_truncate_business_table: false,
	can_use_staging: false,
	can_create_public: false,
	can_read_migrations: false,
};

describe("Connector role security (005_connector_role.sql)", () => {
	it("creates stockroom_app in SQL with NOBYPASSRLS and no hardcoded password", () => {
		const executableSql = roleMigrationSql
			.split(/\r?\n/)
			.filter((line) => !line.trim().startsWith("--"))
			.join("\n");

		expect(executableSql).toMatch(/CREATE ROLE stockroom_app/i);
		expect(executableSql).toMatch(/\bNOBYPASSRLS\b/i);
		expect(executableSql).toMatch(/\bNOSUPERUSER\b/i);
		expect(executableSql).toMatch(/\bNOCREATEDB\b/i);
		expect(executableSql).toMatch(/\bNOCREATEROLE\b/i);
		expect(executableSql).toMatch(/\bNOREPLICATION\b/i);
		expect(executableSql).toMatch(/REVOKE\s+TRUNCATE/i);
		expect(executableSql).not.toMatch(/WITH\s+PASSWORD\s+'/i);
		expect(executableSql).not.toMatch(/GRANT\s+neon_superuser/i);
	});

	it("passes when rolbypassrls is false and no unsafe privileges exist", async () => {
		const row = await assertRoleLeastPrivilege(makeClient(SAFE_ROLE));
		expect(row.rolbypassrls).toBe(false);
		expect(row.is_neon_superuser).toBe(false);
	});

	it("fails if rolbypassrls is true", async () => {
		await expect(
			assertRoleLeastPrivilege(makeClient({ ...SAFE_ROLE, rolbypassrls: true })),
		).rejects.toThrow(/rolbypassrls = true/i);
	});

	it("fails if the role belongs to neon_superuser", async () => {
		await expect(
			assertRoleLeastPrivilege(makeClient({ ...SAFE_ROLE, is_neon_superuser: true })),
		).rejects.toThrow(/neon_superuser/i);
	});

	it("fails if the role can TRUNCATE a business table", async () => {
		await expect(
			assertRoleLeastPrivilege(makeClient({ ...SAFE_ROLE, can_truncate_business_table: true })),
		).rejects.toThrow(/TRUNCATE/i);
	});

	it("fails if the role can access staging or create objects in public", async () => {
		await expect(
			assertRoleLeastPrivilege(makeClient({ ...SAFE_ROLE, can_use_staging: true })),
		).rejects.toThrow(/staging/i);
		await expect(
			assertRoleLeastPrivilege(makeClient({ ...SAFE_ROLE, can_create_public: true })),
		).rejects.toThrow(/CREATE on the public schema/i);
	});
});
