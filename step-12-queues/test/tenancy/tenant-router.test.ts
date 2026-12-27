import { describe, expect, it } from "vitest";
import indexSource from "../../src/index.ts?raw";
import { collectTenantTargets } from "../../scripts/migrate-tenants.ts";
import {
	resolveTenantBindingName,
	resolveTenantConnectionString,
	TenantDatabaseConfigError,
} from "../../src/tenant-router.ts";

describe("Tenant router (shared vs dedicated Neon databases)", () => {
	const bindings = {
		HYPERDRIVE: { connectionString: "postgresql://shared:pw@shared.example/neondb" },
		HYPERDRIVE_ENTERPRISE: {
			connectionString: "postgresql://ent:pw@enterprise.example/stockroom_enterprise",
		},
	};

	it("routes shared-tier companies to HYPERDRIVE", () => {
		expect(resolveTenantBindingName({ tier: "shared", databaseBinding: "HYPERDRIVE" })).toBe(
			"HYPERDRIVE",
		);
		const resolved = resolveTenantConnectionString(
			{ tier: "shared", databaseBinding: "HYPERDRIVE" },
			bindings,
		);
		expect(resolved.bindingName).toBe("HYPERDRIVE");
		expect(resolved.connectionString).toContain("shared.example");
	});

	it("routes dedicated enterprise companies to HYPERDRIVE_ENTERPRISE", () => {
		expect(resolveTenantBindingName({ tier: "dedicated", databaseBinding: "HYPERDRIVE" })).toBe(
			"HYPERDRIVE_ENTERPRISE",
		);
		const resolved = resolveTenantConnectionString(
			{ tier: "dedicated", databaseBinding: "HYPERDRIVE_ENTERPRISE" },
			bindings,
		);
		expect(resolved.bindingName).toBe("HYPERDRIVE_ENTERPRISE");
		expect(resolved.connectionString).toContain("enterprise.example");
	});

	it("NEVER falls back from dedicated enterprise tier to the shared database when missing", () => {
		expect(() =>
			resolveTenantConnectionString(
				{ tier: "dedicated", databaseBinding: "HYPERDRIVE_ENTERPRISE" },
				{ HYPERDRIVE: bindings.HYPERDRIVE },
			),
		).toThrow(TenantDatabaseConfigError);
	});

	it("ensures tool code in src/index.ts never reads tier or Hyperdrive bindings directly", () => {
		// Tools must go exclusively through withTenantDb / checkTenantDatabase.
		expect(indexSource).not.toMatch(/ctx\.tier\b/);
		expect(indexSource).not.toMatch(/env\.HYPERDRIVE\b/);
		expect(indexSource).not.toMatch(/env\.HYPERDRIVE_ENTERPRISE\b/);
		expect(indexSource).toContain("withTenantDb(ctx, env");
		expect(indexSource).toContain("checkTenantDatabase(ctx, env)");
	});
});

describe("migrate-tenants target collection", () => {
	it("collects shared, enterprise, and extra tenant databases while skipping placeholders", () => {
		const targets = collectTenantTargets({
			DATABASE_URL: "postgresql://owner:pw@host/neondb",
			ENTERPRISE_DATABASE_URL: "postgresql://owner:pw@host/stockroom_enterprise",
			TENANT_DATABASE_URLS:
				"postgresql://USER:PASSWORD@HOST/skip, postgresql://owner:pw@host/extra1",
		});
		expect(targets.map((t) => t.label)).toEqual([
			"shared (HYPERDRIVE)",
			"enterprise (HYPERDRIVE_ENTERPRISE)",
			"extra-tenant-1",
		]);
	});
});
