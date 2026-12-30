import { exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import {
	AddToDraftInput,
	DraftValidationError,
	submitDraftOrder,
	validateDraftReferencesWithClient,
} from "../src/draft-tools.ts";
import { createMcpServer } from "../src/index.ts";
import { OrderValidationError, type CreateOrderResult } from "../src/sales-queries.ts";
import type { TenantContext } from "../src/tenant.ts";
import type { DraftOrder } from "../src/user-state.ts";

function makeCtx(orgId: string, userId: string): TenantContext {
	return {
		orgId,
		userId,
		role: "member",
		tier: "shared",
		databaseBinding: "HYPERDRIVE",
		clientId: "test-client",
		requestId: crypto.randomUUID(),
	};
}

const SAMPLE_ORDER: CreateOrderResult = {
	order_id: "ORD-9001",
	customer_id: "C-101",
	customer_name: "Northwind Retail",
	order_date: "2026-12-26",
	status: "pending",
	item_count: 5,
	order_total: "125.00",
	items: [
		{
			product_id: "SKU-101",
			sku: "SKU-101",
			product_name: "Barcode Scanner",
			quantity: 5,
			unit_price: "25.00",
			line_total: "125.00",
			notes: "Rush",
		},
	],
};

function makeDraft(overrides: Partial<DraftOrder> = {}): DraftOrder {
	return {
		draftId: "draft-1",
		customer_id: "C-101",
		order_date: "2026-12-26",
		status: "pending",
		items: [{ product_id: "SKU-101", quantity: 5, notes: "Rush" }],
		updatedAt: Date.now(),
		expiresAt: Date.now() + 86_400_000,
		...overrides,
	};
}

type RegisteredTool = {
	annotations?: {
		readOnlyHint?: boolean;
		destructiveHint?: boolean;
		idempotentHint?: boolean;
		openWorldHint?: boolean;
	};
	handler: (input: Record<string, unknown>) => Promise<{
		isError?: boolean;
		content: Array<{ type: string; text: string }>;
		structuredContent?: Record<string, unknown>;
		_meta?: { cacheScope?: string };
	}>;
};

describe("Draft order tools", () => {
	it("rejects empty updates and caller-supplied tenant/user IDs", () => {
		expect(AddToDraftInput.safeParse({}).success).toBe(false);
		expect(
			AddToDraftInput.safeParse({ customer_id: "C-101", org_id: "org-evil" }).success,
		).toBe(false);
		expect(
			AddToDraftInput.safeParse({ customer_id: "C-101", user_id: "user-evil" }).success,
		).toBe(false);
		expect(
			AddToDraftInput.safeParse({ item: { product_id: "SKU-101", quantity: 0 } }).success,
		).toBe(false);
		expect(
			AddToDraftInput.safeParse({ item: { product_id: "SKU-101", quantity: 2 } }).success,
		).toBe(true);
	});

	it("registers all four draft tools with the expected annotations", () => {
		const ctx = makeCtx("org-ann", "user-ann");
		const server = createMcpServer(ctx, "https://learn-mcp-step-13.example.workers.dev");
		const tools = (server as unknown as { _registeredTools?: Record<string, RegisteredTool> })
			._registeredTools;

		expect(tools?.add_to_draft?.annotations).toEqual({
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: false,
			openWorldHint: false,
		});
		expect(tools?.view_draft?.annotations).toEqual({
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: false,
		});
		expect(tools?.clear_draft?.annotations).toEqual({
			readOnlyHint: false,
			destructiveHint: true,
			idempotentHint: true,
			openWorldHint: false,
		});
		expect(tools?.submit_draft?.annotations).toEqual({
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: false,
			openWorldHint: false,
		});
	});

	it("supports add_to_draft, view_draft, quantity merging, and clear_draft via UserState", async () => {
		const ctx = makeCtx(`org-draft-${crypto.randomUUID()}`, `user-${crypto.randomUUID()}`);
		const server = createMcpServer(ctx, "https://learn-mcp-step-13.example.workers.dev", {
			userStateNamespaces: exports,
			validateDraftReferences: async () => {},
		});
		const tools = (server as unknown as { _registeredTools: Record<string, RegisteredTool> })
			._registeredTools;

		const empty = await tools.view_draft.handler({});
		expect(empty.isError).toBeUndefined();
		expect(empty.structuredContent?.hasDraft).toBe(false);
		expect(empty._meta?.cacheScope).toBe("private");

		const add1 = await tools.add_to_draft.handler({
			customer_id: "C-101",
			item: { product_id: "SKU-101", quantity: 2, notes: "First batch" },
		});
		expect(add1.isError).toBeUndefined();
		expect(add1._meta?.cacheScope).toBe("private");

		const add2 = await tools.add_to_draft.handler({
			status: "paid",
			item: { product_id: "SKU-101", quantity: 3 },
		});
		expect(add2.isError).toBeUndefined();

		const viewed = await tools.view_draft.handler({});
		expect(viewed.structuredContent?.hasDraft).toBe(true);
		expect(viewed.structuredContent?.draft).toMatchObject({
			customer_id: "C-101",
			status: "paid",
			items: [{ product_id: "SKU-101", quantity: 5, notes: "First batch" }],
		});

		const cleared = await tools.clear_draft.handler({});
		expect(cleared.structuredContent?.cleared).toBe(true);

		const clearedAgain = await tools.clear_draft.handler({});
		expect(clearedAgain.structuredContent?.cleared).toBe(false);

		const afterClear = await tools.view_draft.handler({});
		expect(afterClear.structuredContent?.hasDraft).toBe(false);
	}, 30_000); // First DO RPC call cold-boots the Worker graph inside Miniflare.

	it("rejects missing or incomplete drafts without calling saveOrder or clearDraft", async () => {
		const saveOrder = vi.fn();
		const clearDraft = vi.fn();

		await expect(
			submitDraftOrder({
				stub: { viewDraft: vi.fn().mockResolvedValue(null), clearDraft },
				saveOrder,
			}),
		).rejects.toThrow(DraftValidationError);

		await expect(
			submitDraftOrder({
				stub: {
					viewDraft: vi.fn().mockResolvedValue(makeDraft({ customer_id: null })),
					clearDraft,
				},
				saveOrder,
			}),
		).rejects.toThrow(/customer_id/);

		await expect(
			submitDraftOrder({
				stub: {
					viewDraft: vi.fn().mockResolvedValue(makeDraft({ items: [] })),
					clearDraft,
				},
				saveOrder,
			}),
		).rejects.toThrow(/items/);

		expect(saveOrder).not.toHaveBeenCalled();
		expect(clearDraft).not.toHaveBeenCalled();
	});

	it("keeps the draft intact when createOrder fails", async () => {
		const clearDraft = vi.fn();
		const saveOrder = vi
			.fn()
			.mockRejectedValue(new OrderValidationError("Unknown customer_id."));

		await expect(
			submitDraftOrder({
				stub: {
					viewDraft: vi.fn().mockResolvedValue(makeDraft()),
					clearDraft,
				},
				saveOrder,
			}),
		).rejects.toThrow(OrderValidationError);

		expect(saveOrder).toHaveBeenCalledTimes(1);
		expect(clearDraft).not.toHaveBeenCalled();
	});

	it("saves the order in Neon BEFORE clearing the draft", async () => {
		const events: Array<string> = [];
		const outcome = await submitDraftOrder({
			stub: {
				viewDraft: vi.fn().mockResolvedValue(makeDraft()),
				clearDraft: vi.fn().mockImplementation(async () => {
					events.push("clearDraft");
					return true;
				}),
			},
			saveOrder: vi.fn().mockImplementation(async (input) => {
				events.push("saveOrder");
				expect(input.customer_id).toBe("C-101");
				expect(input.items).toEqual([{ product_id: "SKU-101", quantity: 5, notes: "Rush" }]);
				return SAMPLE_ORDER;
			}),
		});

		expect(events).toEqual(["saveOrder", "clearDraft"]);
		expect(outcome.draftCleared).toBe(true);
		expect(outcome.order.order_id).toBe("ORD-9001");
	});

	it("reports draftCleared=false when clearDraft fails after Neon already saved", async () => {
		const outcome = await submitDraftOrder({
			stub: {
				viewDraft: vi.fn().mockResolvedValue(makeDraft()),
				clearDraft: vi.fn().mockRejectedValue(new Error("DO temporarily unavailable")),
			},
			saveOrder: vi.fn().mockResolvedValue(SAMPLE_ORDER),
		});

		expect(outcome.draftCleared).toBe(false);
		expect(outcome.order.order_id).toBe("ORD-9001");
	});
});

describe("add_to_draft tenant-scoped reference validation", () => {
	const TENANT_CUSTOMERS = new Map<string, Set<string>>([
		["org-a", new Set(["C-101"])],
		["org-b", new Set(["C-202"])],
	]);
	const TENANT_PRODUCTS = new Map<string, Set<string>>([
		["org-a", new Set(["P-101"])],
		["org-b", new Set(["P-202"])],
	]);

	function makeTenantDbClient(orgId: string) {
		return {
			query: async (sql: string, params: unknown[] = []) => {
				const [pOrg, id] = params as [string, string];
				expect(pOrg).toBe(orgId);
				if (sql.includes("FROM public.customers")) {
					return { rows: TENANT_CUSTOMERS.get(pOrg)?.has(id) ? [{ customer_id: id }] : [] };
				}
				if (sql.includes("FROM public.products")) {
					return { rows: TENANT_PRODUCTS.get(pOrg)?.has(id) ? [{ product_id: id }] : [] };
				}
				throw new Error(`Unexpected SQL: ${sql}`);
			},
		};
	}

	it("accepts valid customer_id and product_id belonging to the caller's company", async () => {
		const client = makeTenantDbClient("org-a");
		await expect(
			validateDraftReferencesWithClient(client, "org-a", {
				customer_id: "C-101",
				item: { product_id: "P-101", quantity: 2 },
			}),
		).resolves.toBeUndefined();
	});

	it("rejects unknown customer_id and product_id with actionable errors", async () => {
		const client = makeTenantDbClient("org-a");
		await expect(
			validateDraftReferencesWithClient(client, "org-a", {
				customer_id: "C-999",
			}),
		).rejects.toThrow(/Customer "C-999" was not found for your company.*draft was not changed/i);

		await expect(
			validateDraftReferencesWithClient(client, "org-a", {
				item: { product_id: "P-999", quantity: 1 },
			}),
		).rejects.toThrow(/Product "P-999" was not found for your company.*find_products.*draft was not changed/i);
	});

	it("rejects another company's customer_id and product_id", async () => {
		const client = makeTenantDbClient("org-a");
		await expect(
			validateDraftReferencesWithClient(client, "org-a", {
				customer_id: "C-202",
			}),
		).rejects.toThrow(DraftValidationError);

		await expect(
			validateDraftReferencesWithClient(client, "org-a", {
				item: { product_id: "P-202", quantity: 1 },
			}),
		).rejects.toThrow(DraftValidationError);
	});

	it("leaves the existing draft untouched in UserState when add_to_draft rejects an invalid or cross-company ID", async () => {
		const ctx = makeCtx("org-a", `user-val-${crypto.randomUUID()}`);
		const client = makeTenantDbClient("org-a");
		const server = createMcpServer(ctx, "https://learn-mcp-step-13.example.workers.dev", {
			userStateNamespaces: exports,
			validateDraftReferences: (refs) =>
				validateDraftReferencesWithClient(client, ctx.orgId, refs),
		});
		const tools = (server as unknown as { _registeredTools: Record<string, RegisteredTool> })
			._registeredTools;

		const validAdd = await tools.add_to_draft.handler({
			customer_id: "C-101",
			item: { product_id: "P-101", quantity: 2 },
		});
		expect(validAdd.isError).toBeUndefined();

		// Unknown customer_id -> error, draft unchanged
		const badCustomer = await tools.add_to_draft.handler({
			customer_id: "C-999",
		});
		expect(badCustomer.isError).toBe(true);
		expect(badCustomer._meta?.cacheScope).toBe("private");
		expect(badCustomer.content[0]?.text).toMatch(/C-999.*not found.*draft was not changed/i);

		// Another company's product_id -> error, draft unchanged
		const otherProduct = await tools.add_to_draft.handler({
			item: { product_id: "P-202", quantity: 5 },
		});
		expect(otherProduct.isError).toBe(true);
		expect(otherProduct._meta?.cacheScope).toBe("private");
		expect(otherProduct.content[0]?.text).toMatch(/P-202.*not found.*draft was not changed/i);

		const viewed = await tools.view_draft.handler({});
		expect(viewed.structuredContent?.draft).toMatchObject({
			customer_id: "C-101",
			items: [{ product_id: "P-101", quantity: 2 }],
		});
	});
});
