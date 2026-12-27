import { describe, expect, it } from "vitest";
import companyACredit from "../policies/company-a/credit-terms.md?raw";
import companyADiscounts from "../policies/company-a/discounts.md?raw";
import companyAReturns from "../policies/company-a/returns.md?raw";
import companyBCredit from "../policies/company-b/credit-terms.md?raw";
import companyBDiscounts from "../policies/company-b/discounts.md?raw";
import companyBReturns from "../policies/company-b/returns.md?raw";
import {
	assertValidEmbeddings,
	cosineSimilarity,
	embed,
	EMBEDDING_DIMENSIONS,
	EMBEDDING_MODEL,
	EmbeddingError,
	embedViaWorkersAiRest,
	formatVectorForPg,
	TEST_EMBEDDING_MODEL,
} from "../src/embeddings.ts";
import { parsePolicyDocument } from "../src/policy-parser.ts";

describe("embed() and dimension guards", () => {
	it("uses the deterministic offline test embedder when EMBEDDINGS_MODE=test", async () => {
		const first = await embed(["Can I give a 15% discount to a new customer?"], {
			EMBEDDINGS_MODE: "test",
		});
		const second = await embed(["Can I give a 15% discount to a new customer?"], {
			EMBEDDINGS_MODE: "test",
		});

		expect(first.model).toBe(TEST_EMBEDDING_MODEL);
		expect(first.vectors).toHaveLength(1);
		expect(first.vectors[0]).toHaveLength(EMBEDDING_DIMENSIONS);
		expect(first.vectors[0]).toEqual(second.vectors[0]);
	});

	it("calls @cf/baai/bge-m3 on env.AI in normal mode and validates 1,024 dimensions", async () => {
		const calls: Array<{ model: string; text: string[] }> = [];
		const validVec = new Array<number>(EMBEDDING_DIMENSIONS).fill(0.01);

		const result = await embed(["hello", "world"], {
			AI: {
				async run(model, input) {
					calls.push({ model, text: input.text });
					return { shape: [2, EMBEDDING_DIMENSIONS], data: [validVec, validVec] };
				},
			},
		});

		expect(calls).toEqual([{ model: EMBEDDING_MODEL, text: ["hello", "world"] }]);
		expect(result.model).toBe(EMBEDDING_MODEL);
		expect(result.vectors).toHaveLength(2);
		expect(result.vectors[0]).toHaveLength(EMBEDDING_DIMENSIONS);
	});

	it("fails loudly if env.AI returns wrong dimensions, wrong count, or non-finite numbers", async () => {
		await expect(
			embed(["hello"], {
				AI: {
					async run() {
						return { data: [new Array<number>(768).fill(0.1)] };
					},
				},
			}),
		).rejects.toThrow(EmbeddingError);

		await expect(
			embed(["hello", "world"], {
				AI: {
					async run() {
						return { data: [new Array<number>(EMBEDDING_DIMENSIONS).fill(0.1)] };
					},
				},
			}),
		).rejects.toThrow(/count mismatch/i);

		const badVec = new Array<number>(EMBEDDING_DIMENSIONS).fill(0.1);
		badVec[42] = Number.NaN;
		await expect(
			embed(["hello"], {
				AI: {
					async run() {
						return { data: [badVec] };
					},
				},
			}),
		).rejects.toThrow(/finite number/i);

		await expect(
			embed(["hello"], {
				AI: {
					async run() {
						return { wrong: true };
					},
				},
			}),
		).rejects.toThrow(/missing "data"/i);
	});

	it("fails loudly if env.AI binding is missing outside test mode", async () => {
		await expect(embed(["hello"], {})).rejects.toThrow(/AI.*missing/i);
	});

	it("formats validated 1,024-dimension vectors for pgvector", () => {
		const vec = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
		vec[0] = 0.5;
		const literal = formatVectorForPg(vec);
		expect(literal.startsWith("[0.5,0,")).toBe(true);
		expect(literal.endsWith("]")).toBe(true);
		expect(() => assertValidEmbeddings([[1, 2, 3]], 1)).toThrow(/dimension mismatch/i);
	});

	it("scores paraphrases higher than unrelated policies and off-topic questions", async () => {
		const env = { EMBEDDINGS_MODE: "test" };
		const discountRule = parsePolicyDocument(companyADiscounts, "discounts.md").passages[0].content;
		const returnRule = parsePolicyDocument(companyAReturns, "returns.md").passages[0].content;

		const { vectors } = await embed(
			[
				"can I lower the price with a 15 percent markdown?",
				discountRule,
				returnRule,
				"what is the capital city of France?",
			],
			env,
		);

		const simDiscount = cosineSimilarity(vectors[0], vectors[1]);
		const simReturn = cosineSimilarity(vectors[0], vectors[2]);
		const simOffTopic = cosineSimilarity(vectors[3], vectors[1]);

		expect(simDiscount).toBeGreaterThan(simReturn);
		expect(simDiscount).toBeGreaterThan(simOffTopic);
		expect(simOffTopic).toBeLessThan(0.3);
	});
});

describe("parsePolicyDocument() and sample company policies", () => {
	it("splits both companies' policies into one passage per numbered rule with exact line numbers", () => {
		const docs = [
			{ id: "a/discounts", raw: companyADiscounts },
			{ id: "a/returns", raw: companyAReturns },
			{ id: "a/credit", raw: companyACredit },
			{ id: "b/discounts", raw: companyBDiscounts },
			{ id: "b/returns", raw: companyBReturns },
			{ id: "b/credit", raw: companyBCredit },
		];

		for (const doc of docs) {
			const parsed = parsePolicyDocument(doc.raw, doc.id);
			expect(parsed.passages).toHaveLength(5);
			expect(parsed.passages.map((p) => p.line)).toEqual([3, 4, 5, 6, 7]);
		}

		// Company B must have a lower standard discount limit than Company A.
		expect(companyADiscounts).toContain("15 percent");
		expect(companyBDiscounts).toContain("8 percent");
	});

	it("rejects documents without numbered rules", () => {
		expect(() => parsePolicyDocument("# Empty\n\nJust a paragraph.", "empty")).toThrow(
			/no numbered rules/i,
		);
	});
});

describe("embedViaWorkersAiRest() production hardening", () => {
	it("batches large inputs and retries transient HTTP 429/5xx responses", async () => {
		const validVec = new Array<number>(EMBEDDING_DIMENSIONS).fill(0.01);
		const calls: number[] = [];
		let failOnce = true;

		const result = await embedViaWorkersAiRest(["one", "two", "three"], {
			accountId: "acc-test-123",
			apiToken: "tok-test-secret",
			batchSize: 2,
			maxRetries: 1,
			fetchImpl: async (_url, init) => {
				const parsed = JSON.parse(String(init?.body)) as { text: string[] };
				calls.push(parsed.text.length);
				if (failOnce) {
					failOnce = false;
					return new Response("rate limited", { status: 429, statusText: "Too Many Requests" });
				}
				return Response.json({
					success: true,
					result: { data: parsed.text.map(() => validVec) },
				});
			},
		});

		expect(calls).toEqual([2, 2, 1]);
		expect(result.model).toBe(EMBEDDING_MODEL);
		expect(result.vectors).toHaveLength(3);
	});

	it("fails loudly without leaking token on HTTP 401 or missing credentials", async () => {
		await expect(
			embedViaWorkersAiRest(["hello"], {
				accountId: "",
				apiToken: "tok-secret",
			}),
		).rejects.toThrow(/CLOUDFLARE_ACCOUNT_ID/);

		await expect(
			embedViaWorkersAiRest(["hello"], {
				accountId: "acc-123",
				apiToken: "tok-never-print-this",
				maxRetries: 0,
				fetchImpl: async () => new Response("unauthorized", { status: 401, statusText: "Unauthorized" }),
			}),
		).rejects.toSatisfy(
			(err: unknown) =>
				err instanceof EmbeddingError &&
				err.message.includes("401") &&
				!err.message.includes("tok-never-print-this"),
		);
	});
});
