import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { TenantContext } from "../src/tenant.ts";
import { DRAFT_TTL_MS, getUserStateStub } from "../src/user-state.ts";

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

describe("UserState 24-hour draft cleanup alarm", () => {
	it("schedules a 24-hour alarm on edit, replaces it on later edits, and deletes it on clear", async () => {
		const ctx = makeCtx(`org-alarm-sched-${crypto.randomUUID()}`, `user-${crypto.randomUUID()}`);
		const stub = getUserStateStub(exports, ctx);
		const t1 = Date.now();
		const t2 = t1 + 60_000;

		await stub.saveDraftUpdate(
			{ customer_id: "C-101", item: { product_id: "SKU-1", quantity: 1 } },
			t1,
		);
		const alarm1 = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
		expect(alarm1).toBe(t1 + DRAFT_TTL_MS);

		// A later edit replaces the single active alarm (sliding 24h expiry).
		await stub.saveDraftUpdate({ item: { product_id: "SKU-1", quantity: 2 } }, t2);
		const alarm2 = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
		expect(alarm2).toBe(t2 + DRAFT_TTL_MS);

		// Clearing the draft removes the scheduled alarm so the object stays asleep.
		await stub.clearDraft();
		const alarmAfterClear = await runInDurableObject(stub, (_instance, state) =>
			state.storage.getAlarm(),
		);
		expect(alarmAfterClear).toBeNull();
	}, 30_000); // First DO RPC call cold-boots the Worker graph inside Miniflare.

	it("clears a draft left untouched for 24 hours when the alarm fires", async () => {
		const ctx = makeCtx(`org-alarm-exp-${crypto.randomUUID()}`, `user-${crypto.randomUUID()}`);
		const stub = getUserStateStub(exports, ctx);
		const staleTime = Date.now() - DRAFT_TTL_MS - 5_000;

		await stub.saveDraftUpdate(
			{ customer_id: "C-101", item: { product_id: "SKU-STALE", quantity: 4 } },
			staleTime,
		);
		expect(await stub.viewDraft()).not.toBeNull();

		const ran = await runDurableObjectAlarm(stub);
		expect(ran).toBe(true);
		expect(await stub.viewDraft()).toBeNull();
		const remainingAlarm = await runInDurableObject(stub, (_instance, state) =>
			state.storage.getAlarm(),
		);
		expect(remainingAlarm).toBeNull();
	}, 30_000);

	it("keeps a recently edited draft and reschedules if an alarm fires early", async () => {
		const ctx = makeCtx(`org-alarm-keep-${crypto.randomUUID()}`, `user-${crypto.randomUUID()}`);
		const stub = getUserStateStub(exports, ctx);
		const freshTime = Date.now();

		await stub.saveDraftUpdate(
			{ customer_id: "C-202", item: { product_id: "SKU-FRESH", quantity: 2 } },
			freshTime,
		);

		const ran = await runDurableObjectAlarm(stub);
		expect(ran).toBe(true);

		const draft = await stub.viewDraft();
		expect(draft).not.toBeNull();
		expect(draft?.customer_id).toBe("C-202");
		expect(draft?.items).toEqual([{ product_id: "SKU-FRESH", quantity: 2 }]);

		const rescheduled = await runInDurableObject(stub, (_instance, state) =>
			state.storage.getAlarm(),
		);
		expect(rescheduled).toBe(freshTime + DRAFT_TTL_MS);
	}, 30_000);
});
