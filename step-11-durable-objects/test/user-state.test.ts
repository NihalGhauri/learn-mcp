import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { TenantContext } from "../src/tenant.ts";
import { getUserStateName, getUserStateStub } from "../src/user-state.ts";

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

describe("UserState Durable Object tenant isolation", () => {
	it("derives deterministic org:<orgId>:user:<userId> names from verified TenantContext", () => {
		const sharedUserId = `user-${crypto.randomUUID()}`;
		const nameA = getUserStateName(makeCtx("org-alpha", sharedUserId));
		const nameB = getUserStateName(makeCtx("org-beta", sharedUserId));

		expect(nameA).toBe(`org:org-alpha:user:${sharedUserId}`);
		expect(nameB).toBe(`org:org-beta:user:${sharedUserId}`);
		expect(nameA).not.toBe(nameB);
		// Calling again with the same company + user always yields the exact same name.
		expect(getUserStateName(makeCtx("org-alpha", sharedUserId))).toBe(nameA);
	});

	it("rejects empty or separator-injected orgId/userId segments", () => {
		expect(() => getUserStateName({ orgId: "org-a:admin", userId: "u1" })).toThrow();
		expect(() => getUserStateName({ orgId: "org-a", userId: "u1:org-b" })).toThrow();
		expect(() => getUserStateName({ orgId: "../org-b", userId: "u1" })).toThrow();
		expect(() => getUserStateName({ orgId: "", userId: "u1" })).toThrow();
	});

	it("never shares state between two users with the same userId in different companies", async () => {
		const sharedUserId = `same-user-${crypto.randomUUID()}`;
		const ctxA = makeCtx(`org-a-${crypto.randomUUID()}`, sharedUserId);
		const ctxB = makeCtx(`org-b-${crypto.randomUUID()}`, sharedUserId);

		const stubA = getUserStateStub(exports, ctxA);
		const stubB = getUserStateStub(exports, ctxB);

		// Different Durable Object IDs even though userId is identical.
		expect(stubA.id.toString()).not.toBe(stubB.id.toString());

		// A fresh stub for the same company + user resolves to the exact same object ID.
		const stubAAgain = getUserStateStub(exports, ctxA);
		expect(stubAAgain.id.toString()).toBe(stubA.id.toString());

		// Writing a draft for Company A must not be visible to Company B.
		await stubA.saveDraftUpdate({
			customer_id: "C-101",
			item: { product_id: "SKU-ALPHA", quantity: 3, notes: "Company A only" },
		});

		const draftA = await stubAAgain.viewDraft();
		const draftB = await stubB.viewDraft();

		expect(draftA).not.toBeNull();
		expect(draftA?.customer_id).toBe("C-101");
		expect(draftA?.items).toEqual([
			{ product_id: "SKU-ALPHA", quantity: 3, notes: "Company A only" },
		]);
		expect(draftB).toBeNull();

		// Writing an independent draft for Company B must not affect Company A.
		await stubB.saveDraftUpdate({
			customer_id: "C-202",
			item: { product_id: "SKU-BETA", quantity: 7 },
		});

		const draftAAfter = await stubA.viewDraft();
		const draftBAfter = await stubB.viewDraft();

		expect(draftAAfter?.customer_id).toBe("C-101");
		expect(draftAAfter?.items).toHaveLength(1);
		expect(draftAAfter?.items[0]?.product_id).toBe("SKU-ALPHA");

		expect(draftBAfter?.customer_id).toBe("C-202");
		expect(draftBAfter?.items).toEqual([{ product_id: "SKU-BETA", quantity: 7 }]);
	}, 30_000); // First RPC call cold-boots the full Worker graph inside the DO isolate in Miniflare.
});
