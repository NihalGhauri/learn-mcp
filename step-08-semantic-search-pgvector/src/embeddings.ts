// Shared embeddings helper for Step 08 (Book Lessons 19.13–19.16, Field Guide F4).
//
// Passages and questions MUST always be embedded by the exact same model so
// their vectors live in the same coordinate space. In production we call
// `@cf/baai/bge-m3` on Workers AI (1,024 dimensions). In unit tests and CI we
// select the deterministic offline test embedder via `EMBEDDINGS_MODE=test` so
// tests require no network access and no Cloudflare login.

export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const TEST_EMBEDDING_MODEL = "test-lexicon-v1";
export const EMBEDDING_DIMENSIONS = 1024;

export interface AiBindingLike {
	run(model: string, input: { text: string[] }): Promise<unknown>;
}

export interface EmbedEnv {
	AI?: AiBindingLike;
	EMBEDDINGS_MODE?: string;
}

export interface EmbedResult {
	model: string;
	vectors: number[][];
}

export class EmbeddingError extends Error {
	constructor(message: string, options?: { cause?: unknown }) {
		super(message, options);
		this.name = "EmbeddingError";
	}
}

export function isTestEmbeddingsMode(env?: Pick<EmbedEnv, "EMBEDDINGS_MODE">): boolean {
	return env?.EMBEDDINGS_MODE?.trim().toLowerCase() === "test";
}

/**
 * Validate loudly that we received exactly `expectedCount` vectors and that
 * every vector contains exactly 1,024 finite numbers. Never truncate or pad.
 */
export function assertValidEmbeddings(vectors: unknown, expectedCount: number): number[][] {
	if (!Array.isArray(vectors)) {
		throw new EmbeddingError(
			`Embedding model returned an invalid payload: expected an array of ${expectedCount} vectors.`,
		);
	}
	if (vectors.length !== expectedCount) {
		throw new EmbeddingError(
			`Embedding count mismatch: expected ${expectedCount} vector(s), received ${vectors.length}.`,
		);
	}

	const validated: number[][] = [];
	for (let i = 0; i < vectors.length; i += 1) {
		const row: unknown = vectors[i];
		if (!Array.isArray(row)) {
			throw new EmbeddingError(`Embedding at index ${i} is not an array of numbers.`);
		}
		if (row.length !== EMBEDDING_DIMENSIONS) {
			throw new EmbeddingError(
				`Embedding dimension mismatch at index ${i}: expected ${EMBEDDING_DIMENSIONS}, received ${row.length}.`,
			);
		}
		const clean = new Array<number>(EMBEDDING_DIMENSIONS);
		for (let j = 0; j < EMBEDDING_DIMENSIONS; j += 1) {
			const val: unknown = row[j];
			if (typeof val !== "number" || !Number.isFinite(val)) {
				throw new EmbeddingError(
					`Embedding at index ${i}, position ${j} is not a finite number.`,
				);
			}
			clean[j] = val;
		}
		validated.push(clean);
	}
	return validated;
}

/**
 * Format a validated 1,024-dimension vector as a pgvector text literal (`[v0,v1,...]`)
 * for parameterized `$1::vector` queries.
 */
export function formatVectorForPg(vector: number[]): string {
	const [checked] = assertValidEmbeddings([vector], 1);
	return `[${checked.join(",")}]`;
}

// ---- Deterministic offline test embedder (EMBEDDINGS_MODE=test) ----

// Curated concept buckets so realistic paraphrases share direction while
// off-topic queries land near zero and abstain cleanly in CI / unit tests.
const CONCEPT_LEXICON: ReadonlyArray<ReadonlyArray<string>> = [
	[
		"discount",
		"discounts",
		"discounted",
		"markdown",
		"percent",
		"off",
		"rebate",
		"promo",
		"promotion",
		"promotions",
		"price",
		"cut",
		"lower",
		"bulk",
		"volume",
		"stack",
		"stacking",
		"quote",
		"quotes",
		"seasonal",
		"approval",
		"director",
		"owner",
	],
	[
		"return",
		"returns",
		"returned",
		"refund",
		"refunds",
		"refundable",
		"exchange",
		"exchanged",
		"replace",
		"replaced",
		"replacement",
		"opened",
		"unopened",
		"packaging",
		"restocking",
		"defective",
		"faulty",
		"damaged",
		"warranty",
		"final",
		"shipping",
		"photos",
		"license",
		"subscription",
	],
	[
		"credit",
		"net",
		"invoice",
		"invoices",
		"payment",
		"pay",
		"prepay",
		"due",
		"overdue",
		"late",
		"fee",
		"terms",
		"limit",
		"grace",
		"pause",
		"cash",
		"delivery",
		"cod",
		"billing",
		"account",
		"accounts",
	],
	[
		"barcode",
		"scanner",
		"scan",
		"handheld",
		"wired",
		"wireless",
		"cordless",
		"qr",
		"checkout",
		"pos",
		"mobile",
	],
	["scale", "weigh", "weighing", "weight", "kilogram", "kilograms", "kg", "produce", "counter"],
	["printer", "receipt", "thermal", "80mm", "ink", "printing", "lane", "lanes"],
	["label", "labels", "sticker", "stickers", "adhesive", "tag", "tags", "roll", "rolls"],
	["paper", "receipts", "twenty", "consumable", "consumables"],
	["tape", "packing", "sealing", "seal", "carton", "box", "boxes", "outbound", "parcel", "parcels"],
	["rack", "shelving", "shelf", "steel", "heavy", "backroom", "storage", "bulky", "warehouse"],
	["crate", "tote", "bin", "stackable", "plastic", "40l", "liter", "sorting", "picking"],
	["pallet", "euro", "forklift", "freight", "load", "loads", "jack"],
	["cloud", "software", "plan", "annual", "subscription", "license", "alerts", "reorder", "stock"],
	["cold", "refrigerated", "refrigeration", "frozen", "vaccine", "vaccines", "freezer", "chiller"],
];

function fnv1aHash(token: string): number {
	let hash = 0x811c9dc5;
	for (let i = 0; i < token.length; i += 1) {
		hash ^= token.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return hash >>> 0;
}

function tokenize(text: string): string[] {
	return text
		.toLowerCase()
		.replace(/[^\p{L}\p{N}-]+/gu, " ")
		.split(/\s+/)
		.filter((token) => token.length >= 2);
}

function normalizeVector(vec: number[]): number[] {
	let sumSq = 0;
	for (let i = 0; i < vec.length; i += 1) {
		sumSq += vec[i] * vec[i];
	}
	const norm = Math.sqrt(sumSq);
	if (norm === 0) {
		return vec;
	}
	return vec.map((v) => v / norm);
}

/**
 * Deterministic 1,024-dimension embedder for offline unit tests and CI.
 * Never use in production — real retrieval uses `@cf/baai/bge-m3`.
 */
export function embedWithTestModel(texts: string[]): number[][] {
	return texts.map((raw) => {
		const vec = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
		const tokens = tokenize(raw);
		if (tokens.length === 0) {
			return vec;
		}

		// First slots hold weighted concept buckets (higher weight for semantic overlap).
		for (let c = 0; c < CONCEPT_LEXICON.length; c += 1) {
			const words = CONCEPT_LEXICON[c];
			let hits = 0;
			for (const token of tokens) {
				if (words.includes(token)) {
					hits += 1;
				}
			}
			if (hits > 0) {
				vec[c] += 2.0 * Math.sqrt(hits);
			}
		}

		// Remaining slots (64..1023) hold hashed token weights for exact terms and SKUs.
		const hashOffset = 64;
		const hashBuckets = EMBEDDING_DIMENSIONS - hashOffset;
		for (const token of tokens) {
			const h = fnv1aHash(token);
			const bucket = hashOffset + (h % hashBuckets);
			const sign = (h & 1) === 0 ? 1 : -1;
			// Slightly higher weight for uppercase-style codes / numbers such as SKU-204.
			const weight = /\d/.test(token) ? 1.25 : 0.75;
			vec[bucket] += sign * weight;
		}

		return normalizeVector(vec);
	});
}

function extractEmbeddingData(payload: unknown): unknown {
	if (payload && typeof payload === "object" && "data" in payload) {
		return (payload as { data?: unknown }).data;
	}
	throw new EmbeddingError(
		`Workers AI model ${EMBEDDING_MODEL} returned an unexpected response shape (missing "data").`,
	);
}

/**
 * Embed one or more texts using `@cf/baai/bge-m3` via `env.AI` (or the
 * deterministic test embedder when `EMBEDDINGS_MODE=test`).
 */
export async function embed(texts: string[], env: EmbedEnv): Promise<EmbedResult> {
	if (texts.length === 0) {
		return {
			model: isTestEmbeddingsMode(env) ? TEST_EMBEDDING_MODEL : EMBEDDING_MODEL,
			vectors: [],
		};
	}

	for (let i = 0; i < texts.length; i += 1) {
		if (!texts[i] || !texts[i].trim()) {
			throw new EmbeddingError(`Cannot embed empty text at index ${i}.`);
		}
	}

	if (isTestEmbeddingsMode(env)) {
		const vectors = assertValidEmbeddings(embedWithTestModel(texts), texts.length);
		return { model: TEST_EMBEDDING_MODEL, vectors };
	}

	if (!env.AI) {
		throw new EmbeddingError(
			`Workers AI binding "AI" is missing. Add AI: bindings.ai() in cloudflare.config.ts or set EMBEDDINGS_MODE=test for offline tests.`,
		);
	}

	const raw = await env.AI.run(EMBEDDING_MODEL, { text: texts });
	const vectors = assertValidEmbeddings(extractEmbeddingData(raw), texts.length);
	return { model: EMBEDDING_MODEL, vectors };
}

export interface WorkersAiRestOptions {
	accountId: string;
	apiToken: string;
	fetchImpl?: typeof fetch;
	batchSize?: number;
	maxRetries?: number;
	timeoutMs?: number;
}

const DEFAULT_REST_BATCH_SIZE = 32;
const DEFAULT_REST_MAX_RETRIES = 2;
const DEFAULT_REST_TIMEOUT_MS = 30_000;

function isRetryableStatus(status: number): boolean {
	return status === 429 || (status >= 500 && status <= 599);
}

/**
 * Embed texts from a local Node script via Cloudflare's Workers AI REST API.
 * Chunks requests, enforces a per-request timeout, retries transient 429/5xx
 * errors with backoff, uses an explicit token (expected from
 * WORKERS_AI_API_TOKEN, never CLOUDFLARE_API_TOKEN), and never logs the token.
 */
export async function embedViaWorkersAiRest(
	texts: string[],
	options: WorkersAiRestOptions,
): Promise<EmbedResult> {
	if (texts.length === 0) {
		return { model: EMBEDDING_MODEL, vectors: [] };
	}

	for (let i = 0; i < texts.length; i += 1) {
		if (!texts[i] || !texts[i].trim()) {
			throw new EmbeddingError(`Cannot embed empty text at index ${i}.`);
		}
	}

	const accountId = options.accountId.trim();
	const apiToken = options.apiToken.trim();
	if (!accountId || accountId.includes("your-cloudflare-account-id")) {
		throw new EmbeddingError(
			"CLOUDFLARE_ACCOUNT_ID is not set. Add it to .dev.vars (or .embed.env as WORKERS_AI_ACCOUNT_ID) or your environment.",
		);
	}
	if (!apiToken || apiToken.includes("your-workers-ai-api-token")) {
		throw new EmbeddingError(
			"WORKERS_AI_API_TOKEN is not set. Add a Workers AI-scoped token to .dev.vars (do not name it CLOUDFLARE_API_TOKEN).",
		);
	}

	const fetchFn = options.fetchImpl ?? fetch;
	const batchSize = Math.max(1, options.batchSize ?? DEFAULT_REST_BATCH_SIZE);
	const maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_REST_MAX_RETRIES);
	const timeoutMs = Math.max(1_000, options.timeoutMs ?? DEFAULT_REST_TIMEOUT_MS);
	const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${EMBEDDING_MODEL}`;

	const allVectors: number[][] = [];
	for (let offset = 0; offset < texts.length; offset += batchSize) {
		const chunk = texts.slice(offset, offset + batchSize);
		let attempt = 0;
		while (true) {
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), timeoutMs);
			let response: Response;
			try {
				response = await fetchFn(url, {
					method: "POST",
					headers: {
						Authorization: `Bearer ${apiToken}`,
						"Content-Type": "application/json",
					},
					body: JSON.stringify({ text: chunk }),
					signal: controller.signal,
				});
			} catch (error) {
				clearTimeout(timer);
				if (attempt < maxRetries) {
					attempt += 1;
					await new Promise((r) => setTimeout(r, 300 * 2 ** (attempt - 1)));
					continue;
				}
				const message = error instanceof Error ? error.message : String(error);
				throw new EmbeddingError(
					`Workers AI REST API network error on batch ${offset}: ${message}`,
					{ cause: error },
				);
			}
			clearTimeout(timer);

			if (!response.ok) {
				if (isRetryableStatus(response.status) && attempt < maxRetries) {
					attempt += 1;
					await new Promise((r) => setTimeout(r, 300 * 2 ** (attempt - 1)));
					continue;
				}
				throw new EmbeddingError(
					`Workers AI REST API request failed with HTTP ${response.status} ${response.statusText}.`,
				);
			}

			const body = (await response.json()) as {
				success?: boolean;
				result?: unknown;
				errors?: Array<{ message?: string }>;
			};
			if (!body.success) {
				const msg =
					body.errors
						?.map((e) => e.message)
						.filter(Boolean)
						.join("; ") || "unknown error";
				throw new EmbeddingError(`Workers AI REST API returned success=false: ${msg}`);
			}

			const chunkVectors = assertValidEmbeddings(extractEmbeddingData(body.result), chunk.length);
			allVectors.push(...chunkVectors);
			break;
		}
	}

	return { model: EMBEDDING_MODEL, vectors: allVectors };
}

/**
 * Compute cosine similarity in [-1, 1] for two validated vectors (used by
 * tests and offline evaluation scripts).
 */
export function cosineSimilarity(a: number[], b: number[]): number {
	const [va, vb] = assertValidEmbeddings([a, b], 2);
	let dot = 0;
	let normA = 0;
	let normB = 0;
	for (let i = 0; i < EMBEDDING_DIMENSIONS; i += 1) {
		dot += va[i] * vb[i];
		normA += va[i] * va[i];
		normB += vb[i] * vb[i];
	}
	const denom = Math.sqrt(normA) * Math.sqrt(normB);
	if (denom === 0) {
		return 0;
	}
	return dot / denom;
}
