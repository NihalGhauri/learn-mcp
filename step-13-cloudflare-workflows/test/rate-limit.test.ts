import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createMcpServer } from "../src/index.ts";
import type { TenantContext } from "../src/tenant.ts";
import {
	getUserStateStub,
	WRITE_RATE_LIMIT,
	WRITE_RATE_WINDOW_MS,
} from "../src/user-state.ts";

function makeCtx(orgId: string, userId: string, role: string = "admin"): TenantContext {
	return {
		orgId,
		userId,
		role,
		tier: "shared",
		databaseBinding: "HYPERDRIVE",
		clientId: "test-client",
		requestId: crypto.randomUUID(),
	};
}

type RegisteredTool = {
	handler: (input: Record<string, unknown>) => Promise<{
		isError?: boolean;
		content: Array<{ type: string; text: string }>;
		_meta?: { cacheScope?: string };
	}>;
};

const WRITE_TOOL_CALLS: Array<{ name: string; input: Record<string, unknown> }> = [
	{ name: "create_order", input: { customer_id: "C-101", items: [{ product_id: "SKU-1", quantity: 1 }] } },
	{ name: "add_to_draft", input: { customer_id: "C-101" } },
	{ name: "clear_draft", input: {} },
	{ name: "submit_draft", input: {} },
	{ name: "add_policy_document", input: { documentId: "doc-1", title: "T", content: "1. Rule." } },
	{ name: "update_company_settings", input: { currency: "USD" } },
	{ name: "update_company_playbook", input: { sales_targets: "Targets" } },
	{ name: "invite_member", input: { email: "x@example.com", role: "member" } },
	{ name: "remove_member", input: { email: "x@example.com" } },
	{
		name: "bulk_import_orders",
		input: { csv: "customer_id,product_id,quantity,unit_price,order_date,status\nC-1,SKU-1,1,10,2026-12-01,pending" },
	},
];

describe("UserState per-user write rate limit", () => {
	it("allows exactly 20 truly simultaneous parallel calls and rejects the rest", async () => {
		const ctx = makeCtx(`org-rl-par-${crypto.randomUUID()}`, `user-${crypto.randomUUID()}`);
		const stub = getUserStateStub(exports, ctx);
		const nowMs = 1_700_000_000_000;

		const results = await Promise.all(
			Array.from({ length: 25 }, () => stub.checkAndConsumeWriteLimit(nowMs)),
		);

		const allowed = results.filter((r) => r.allowed);
		const rejected = results.filter((r) => !r.allowed);

		expect(allowed).toHaveLength(WRITE_RATE_LIMIT);
		expect(rejected).toHaveLength(5);

		for (const hit of rejected) {
			expect(hit.remaining).toBe(0);
			expect(hit.retryAfterSeconds).toBe(60);
			expect(hit.resetAt).toBe(new Date(nowMs + WRITE_RATE_WINDOW_MS).toISOString());
		}
	}, 30_000); // First DO RPC call cold-boots the Worker graph inside Miniflare.

	it("refills once the 60-second sliding window advances", async () => {
		const ctx = makeCtx(`org-rl-win-${crypto.randomUUID()}`, `user-${crypto.randomUUID()}`);
		const stub = getUserStateStub(exports, ctx);
		const t0 = 1_700_000_100_000;

		for (let i = 0; i < WRITE_RATE_LIMIT; i += 1) {
			const res = await stub.checkAndConsumeWriteLimit(t0 + i * 1_000);
			expect(res.allowed).toBe(true);
		}

		// Still inside the window: rejected with accurate wait time until oldest hit expires.
		const blocked = await stub.checkAndConsumeWriteLimit(t0 + 25_000);
		expect(blocked.allowed).toBe(false);
		expect(blocked.retryAfterSeconds).toBe(35);
		expect(blocked.resetAt).toBe(new Date(t0 + WRITE_RATE_WINDOW_MS).toISOString());

		// One hit aged out (t0 + 60_000): exactly one call is allowed again.
		const refilled = await stub.checkAndConsumeWriteLimit(t0 + WRITE_RATE_WINDOW_MS);
		expect(refilled.allowed).toBe(true);
		expect(refilled.remaining).toBe(0);
	}, 30_000);

	it("isolates rate limits across companies even for the same userId", async () => {
		const sharedUserId = `same-user-${crypto.randomUUID()}`;
		const stubA = getUserStateStub(exports, makeCtx(`org-a-${crypto.randomUUID()}`, sharedUserId));
		const stubB = getUserStateStub(exports, makeCtx(`org-b-${crypto.randomUUID()}`, sharedUserId));
		const nowMs = 1_700_000_200_000;

		for (let i = 0; i < WRITE_RATE_LIMIT; i += 1) {
			expect((await stubA.checkAndConsumeWriteLimit(nowMs)).allowed).toBe(true);
		}
		expect((await stubA.checkAndConsumeWriteLimit(nowMs)).allowed).toBe(false);

		// Same userId in Company B still has all 20 calls available.
		const resB = await stubB.checkAndConsumeWriteLimit(nowMs);
		expect(resB.allowed).toBe(true);
		expect(resB.remaining).toBe(WRITE_RATE_LIMIT - 1);
	}, 30_000);

	it("blocks every write tool with a clear retry message once exhausted while allowing read tools", async () => {
		const ctx = makeCtx(`org-rl-tools-${crypto.randomUUID()}`, `user-${crypto.randomUUID()}`);
		const stub = getUserStateStub(exports, ctx);
		for (let i = 0; i < WRITE_RATE_LIMIT; i += 1) {
			expect((await stub.checkAndConsumeWriteLimit()).allowed).toBe(true);
		}

		const server = createMcpServer(ctx, "https://learn-mcp-step-13.example.workers.dev", {
			userStateNamespaces: exports,
		});
		const tools = (server as unknown as { _registeredTools: Record<string, RegisteredTool> })
			._registeredTools;

		for (const call of WRITE_TOOL_CALLS) {
			const res = await tools[call.name].handler(call.input);
			expect(res.isError, `expected ${call.name} to be rate-limited`).toBe(true);
			expect(res._meta?.cacheScope).toBe("private");
			const text = res.content[0]?.text ?? "";
			expect(text).toContain("Rate limit exceeded");
			expect(text).toContain("20 write-tool calls per minute");
			expect(text).toMatch(/Wait \d+ second\(s\)/);
			expect(text).toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/);
			expect(text).toContain("Retrying sooner will fail");
		}

		// Read-only view_draft is not blocked by the write limit.
		const readRes = await tools.view_draft.handler({});
		expect(readRes.isError).toBeUndefined();
	}, 30_000);
});
