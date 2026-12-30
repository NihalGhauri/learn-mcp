// Semantic retrieval helpers for Step 08 (Book Lessons 19.13–19.16, Field Guide F4).
//
// Security & correctness rules:
//   - The company (`orgId`) comes ONLY from the verified TenantContext — never from tool input.
//   - Embedding runs OUTSIDE the Postgres transaction so no Hyperdrive/Neon connection
//     sits idle waiting on Workers AI.
//   - Every query runs inside `withTenantDb(ctx, env, ...)` (which sets transaction-local
//     `app.tenant_id` on the tenant's assigned shared or dedicated database) AND also
//     carries an explicit `WHERE org_id = $1` filter (defense in depth).
//   - Results below the similarity threshold abstain cleanly with no passages/products.

import { z } from "zod";
import {
	embed,
	type EmbedEnv,
	EmbeddingError,
	formatVectorForPg,
	isTestEmbeddingsMode,
} from "./embeddings.ts";
import { parsePolicyDocument } from "./policy-parser.ts";
import type { QueryableDbClient } from "./sales-queries.ts";
import { requireAdminRole, type TenantContext } from "./tenant.ts";
import { type TenantDatabaseBindings, withTenantDb } from "./tenant-router.ts";

// Tuned from real @cf/baai/bge-m3 eval sweep (evals/retrieval.json):
//   best off-topic = 0.476, lowest expected hit = 0.750, midpoint = 0.613.
// 0.60 leaves +0.124 above the trickiest off-topic query and -0.150 below the weakest hit.
export const DEFAULT_POLICY_THRESHOLD_REAL = 0.6;
export const DEFAULT_POLICY_THRESHOLD_TEST = 0.3;
export const DEFAULT_PRODUCT_THRESHOLD_REAL = 0.45;
export const DEFAULT_PRODUCT_THRESHOLD_TEST = 0.25;

export const POLICY_ABSTAIN_MESSAGE =
	"The company's policies do not cover this question. Tell the user plainly that the policies do not cover it and suggest asking their manager.";

export const PRODUCT_ABSTAIN_MESSAGE =
	"No products in the company's catalog match this description closely enough. Tell the user no matching product was found.";

export interface RetrievalThresholdEnv extends EmbedEnv {
	POLICY_SIMILARITY_THRESHOLD?: string;
	PRODUCT_SIMILARITY_THRESHOLD?: string;
}

function parseThresholdOverride(raw: string | undefined): number | null {
	if (!raw || !raw.trim()) {
		return null;
	}
	const num = Number(raw.trim());
	if (!Number.isFinite(num) || num <= 0 || num > 1) {
		return null;
	}
	return num;
}

export function resolvePolicyThreshold(env?: RetrievalThresholdEnv): number {
	const override = parseThresholdOverride(env?.POLICY_SIMILARITY_THRESHOLD);
	if (override !== null) {
		return override;
	}
	return isTestEmbeddingsMode(env) ? DEFAULT_POLICY_THRESHOLD_TEST : DEFAULT_POLICY_THRESHOLD_REAL;
}

export function resolveProductThreshold(env?: RetrievalThresholdEnv): number {
	const override = parseThresholdOverride(env?.PRODUCT_SIMILARITY_THRESHOLD);
	if (override !== null) {
		return override;
	}
	return isTestEmbeddingsMode(env)
		? DEFAULT_PRODUCT_THRESHOLD_TEST
		: DEFAULT_PRODUCT_THRESHOLD_REAL;
}

function roundScore(value: number | string): number {
	const num = typeof value === "number" ? value : Number(value);
	return Number.isFinite(num) ? Number(num.toFixed(4)) : 0;
}

// ---- Zod 4 schemas (strict, wrapped in z.object, no org_id/user_id input) ----

export const SearchSalesPolicyInput = z
	.object({
		question: z
			.string()
			.trim()
			.min(3, "Enter a question of at least 3 characters.")
			.max(500, "Keep the question under 500 characters."),
		limit: z.number().int().min(1).max(3).default(3),
	})
	.strict();

export type SearchSalesPolicyInputType = z.infer<typeof SearchSalesPolicyInput>;

export const PolicyPassageResultSchema = z.object({
	documentId: z.string(),
	title: z.string(),
	line: z.number().int().positive(),
	content: z.string(),
	distance: z.number(),
	similarity: z.number(),
});

export const SearchSalesPolicyOutput = z.object({
	organizationId: z.string(),
	abstained: z.boolean(),
	threshold: z.number(),
	model: z.string(),
	message: z.string().optional(),
	passages: z.array(PolicyPassageResultSchema),
});

export type PolicyPassageHit = z.infer<typeof PolicyPassageResultSchema>;

export interface PolicySearchResult {
	abstained: boolean;
	threshold: number;
	model: string;
	message?: string;
	passages: PolicyPassageHit[];
}

export const FindProductsInput = z
	.object({
		query: z
			.string()
			.trim()
			.min(2, "Enter a product description of at least 2 characters.")
			.max(300, "Keep the query under 300 characters."),
		limit: z.number().int().min(1).max(5).default(3),
	})
	.strict();

export type FindProductsInputType = z.infer<typeof FindProductsInput>;

export const ProductMatchSchema = z.object({
	productId: z.string(),
	sku: z.string(),
	name: z.string(),
	categoryName: z.string(),
	catalogPrice: z.string(),
	description: z.string(),
	distance: z.number(),
	similarity: z.number(),
	matchedBy: z.enum(["vector", "words", "hybrid"]).optional(),
});

export const FindProductsOutput = z.object({
	organizationId: z.string(),
	abstained: z.boolean(),
	threshold: z.number(),
	model: z.string(),
	message: z.string().optional(),
	products: z.array(ProductMatchSchema),
});

export type ProductMatch = z.infer<typeof ProductMatchSchema>;

export interface ProductSearchResult {
	abstained: boolean;
	threshold: number;
	model: string;
	message?: string;
	products: ProductMatch[];
}

// ---- Parameterized pgvector queries (defense in depth: org_id filter + forced RLS) ----

export async function queryPolicyPassages(
	client: QueryableDbClient,
	orgId: string,
	queryVector: number[],
	options: { limit: number; threshold: number; model: string },
): Promise<PolicySearchResult> {
	const vectorLiteral = formatVectorForPg(queryVector);
	const res = await client.query<{
		document_id: string;
		title: string;
		line: number;
		content: string;
		distance: number | string;
		similarity: number | string;
	}>(
		`SELECT
			p.document_id,
			d.title,
			p.line,
			p.content,
			(p.embedding <=> $2::vector) AS distance,
			(1 - (p.embedding <=> $2::vector)) AS similarity
		 FROM public.policy_passages p
		 INNER JOIN public.policy_documents d
			ON d.org_id = p.org_id
			AND d.document_id = p.document_id
		 WHERE p.org_id = $1
			AND d.org_id = $1
			AND p.embedding_model = $3
		 ORDER BY p.embedding <=> $2::vector ASC, p.document_id ASC, p.line ASC
		 LIMIT $4`,
		[orgId, vectorLiteral, options.model, options.limit],
	);

	const matches: PolicyPassageHit[] = [];
	for (const row of res.rows) {
		const similarity = roundScore(row.similarity);
		const distance = roundScore(row.distance);
		if (similarity >= options.threshold) {
			matches.push({
				documentId: row.document_id,
				title: row.title,
				line: Number(row.line),
				content: row.content,
				distance,
				similarity,
			});
		}
	}

	if (matches.length === 0) {
		return {
			abstained: true,
			threshold: options.threshold,
			model: options.model,
			message: POLICY_ABSTAIN_MESSAGE,
			passages: [],
		};
	}

	return {
		abstained: false,
		threshold: options.threshold,
		model: options.model,
		passages: matches,
	};
}

const PRODUCT_CODE_RE = /\bSKU-[A-Z0-9-]+\b/gi;
const RRF_K = 60;

export function extractProductCodes(query: string): string[] {
	const matches = query.match(PRODUCT_CODE_RE) ?? [];
	return Array.from(new Set(matches.map((m) => m.toUpperCase())));
}

export async function queryProductsByMeaning(
	client: QueryableDbClient,
	orgId: string,
	queryVector: number[],
	options: { limit: number; threshold: number; model: string; queryText?: string },
): Promise<ProductSearchResult> {
	const vectorLiteral = formatVectorForPg(queryVector);
	const candidateLimit = Math.max(options.limit * 2, 6);

	const vecRes = await client.query<{
		product_id: string;
		sku: string;
		name: string;
		category_name: string;
		catalog_price: string;
		description: string;
		distance: number | string;
		similarity: number | string;
	}>(
		`SELECT
			p.product_id,
			p.sku,
			p.name,
			c.name AS category_name,
			p.catalog_price::text AS catalog_price,
			p.description,
			(p.description_embedding <=> $2::vector) AS distance,
			(1 - (p.description_embedding <=> $2::vector)) AS similarity
		 FROM public.products p
		 INNER JOIN public.categories c
			ON c.org_id = p.org_id
			AND c.category_id = p.category_id
		 WHERE p.org_id = $1
			AND c.org_id = $1
			AND p.description IS NOT NULL
			AND p.description_embedding IS NOT NULL
		 ORDER BY p.description_embedding <=> $2::vector ASC, p.sku ASC
		 LIMIT $3`,
		[orgId, vectorLiteral, candidateLimit],
	);

	// Word-match + exact-SKU candidates (hybrid search earned its place when
	// evals/product-codes.json showed vector-only top-1 2/3 vs hybrid 3/3).
	const queryText = options.queryText?.trim() ?? "";
	const productCodes = extractProductCodes(queryText);
	const lexRows: Array<{
		product_id: string;
		sku: string;
		name: string;
		category_name: string;
		catalog_price: string;
		description: string;
		exact_sku_match: boolean;
		text_rank: number | string;
	}> = [];

	if (queryText.length > 0 && productCodes.length > 0) {
		const lexRes = await client.query<{
			product_id: string;
			sku: string;
			name: string;
			category_name: string;
			catalog_price: string;
			description: string;
			exact_sku_match: boolean;
			text_rank: number | string;
		}>(
			`SELECT
				p.product_id,
				p.sku,
				p.name,
				c.name AS category_name,
				p.catalog_price::text AS catalog_price,
				COALESCE(p.description, '') AS description,
				(upper(p.sku) = ANY($3::text[])) AS exact_sku_match,
				ts_rank_cd(
					to_tsvector('english', p.sku || ' ' || p.name || ' ' || COALESCE(p.description, '')),
					websearch_to_tsquery('english', $2)
				) AS text_rank
			 FROM public.products p
			 INNER JOIN public.categories c
				ON c.org_id = p.org_id
				AND c.category_id = p.category_id
			 WHERE p.org_id = $1
				AND c.org_id = $1
				AND (
					upper(p.sku) = ANY($3::text[])
					OR to_tsvector('english', p.sku || ' ' || p.name || ' ' || COALESCE(p.description, ''))
						@@ websearch_to_tsquery('english', $2)
				)
			 ORDER BY exact_sku_match DESC, text_rank DESC, p.sku ASC
			 LIMIT $4`,
			[orgId, queryText, productCodes, candidateLimit],
		);
		lexRows.push(...lexRes.rows);
	}

	// Merge passing vector hits and exact/word hits using Reciprocal Rank Fusion.
	const merged = new Map<
		string,
		{ item: ProductMatch; score: number; fromVector: boolean; fromWords: boolean }
	>();

	const passingVec = vecRes.rows.filter((row) => roundScore(row.similarity) >= options.threshold);
	passingVec.forEach((row, index) => {
		const similarity = roundScore(row.similarity);
		const distance = roundScore(row.distance);
		merged.set(row.product_id, {
			item: {
				productId: row.product_id,
				sku: row.sku,
				name: row.name,
				categoryName: row.category_name,
				catalogPrice: row.catalog_price,
				description: row.description,
				distance,
				similarity,
			},
			score: 1 / (RRF_K + index + 1),
			fromVector: true,
			fromWords: false,
		});
	});

	lexRows.forEach((row, index) => {
		const boost = row.exact_sku_match ? 1.5 : 1;
		const rrf = boost / (RRF_K + index + 1);
		const existing = merged.get(row.product_id);
		if (existing) {
			existing.score += rrf;
			existing.fromWords = true;
		} else {
			const vecFallback = vecRes.rows.find((v) => v.product_id === row.product_id);
			merged.set(row.product_id, {
				item: {
					productId: row.product_id,
					sku: row.sku,
					name: row.name,
					categoryName: row.category_name,
					catalogPrice: row.catalog_price,
					description: row.description,
					distance: vecFallback ? roundScore(vecFallback.distance) : 1,
					similarity: vecFallback ? roundScore(vecFallback.similarity) : 0,
				},
				score: rrf,
				fromVector: false,
				fromWords: true,
			});
		}
	});

	const matches = [...merged.values()]
		.sort((a, b) => b.score - a.score || b.item.similarity - a.item.similarity)
		.slice(0, options.limit)
		.map((entry) => ({
			...entry.item,
			matchedBy: (entry.fromVector && entry.fromWords
				? "hybrid"
				: entry.fromWords
					? "words"
					: "vector") as "vector" | "words" | "hybrid",
		}));

	if (matches.length === 0) {
		return {
			abstained: true,
			threshold: options.threshold,
			model: options.model,
			message: PRODUCT_ABSTAIN_MESSAGE,
			products: [],
		};
	}

	return {
		abstained: false,
		threshold: options.threshold,
		model: options.model,
		products: matches,
	};
}

export class PolicyDocumentError extends Error {
	constructor(message: string, options?: { cause?: unknown }) {
		super(message, options);
		this.name = "PolicyDocumentError";
	}
}

export const AddPolicyDocumentInput = z
	.object({
		documentId: z
			.string()
			.trim()
			.min(1, "documentId is required.")
			.max(80, "Keep documentId under 80 characters.")
			.regex(
				/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/,
				"documentId may contain only letters, digits, dots, underscores, and hyphens (for example, returns.md).",
			),
		title: z.string().trim().min(2).max(120).optional(),
		content: z.string().min(1, "Policy document content cannot be empty."),
	})
	.strict();

export type AddPolicyDocumentInputType = z.infer<typeof AddPolicyDocumentInput>;

export const AddPolicyDocumentOutput = z.object({
	organizationId: z.string(),
	documentId: z.string(),
	title: z.string(),
	version: z.number().int().positive(),
	passageCount: z.number().int().positive(),
	model: z.string(),
	replacedPrevious: z.boolean(),
});

export interface AddPolicyDocumentResult {
	documentId: string;
	title: string;
	version: number;
	passageCount: number;
	model: string;
	replacedPrevious: boolean;
}

export interface PolicyPassageWrite {
	line: number;
	content: string;
	vector: number[];
}

export async function replacePolicyDocumentInDb(
	client: QueryableDbClient,
	orgId: string,
	updatedBy: string,
	doc: {
		documentId: string;
		title: string;
		model: string;
		passages: PolicyPassageWrite[];
	},
): Promise<{ version: number; replacedPrevious: boolean; passageCount: number }> {
	const upsertRes = await client.query<{ version: number }>(
		`INSERT INTO public.policy_documents (org_id, document_id, title, version, updated_by, updated_at)
		 VALUES ($1, $2, $3, 1, $4, NOW())
		 ON CONFLICT (org_id, document_id)
		 DO UPDATE SET
			title = EXCLUDED.title,
			version = public.policy_documents.version + 1,
			updated_by = EXCLUDED.updated_by,
			updated_at = NOW()
		 RETURNING version`,
		[orgId, doc.documentId, doc.title, updatedBy],
	);
	const version = Number(upsertRes.rows[0]?.version ?? 1);

	await client.query(
		`DELETE FROM public.policy_passages
		 WHERE org_id = $1 AND document_id = $2`,
		[orgId, doc.documentId],
	);

	for (const passage of doc.passages) {
		const vectorLiteral = formatVectorForPg(passage.vector);
		await client.query(
			`INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding, embedding_model)
			 VALUES ($1, $2, $3, $4, $5::vector, $6)`,
			[orgId, doc.documentId, passage.line, passage.content, vectorLiteral, doc.model],
		);
	}

	return {
		version,
		replacedPrevious: version > 1,
		passageCount: doc.passages.length,
	};
}

export async function addPolicyDocument(
	ctx: Pick<TenantContext, "orgId" | "userId" | "role" | "tier" | "databaseBinding">,
	env: EmbedEnv & TenantDatabaseBindings,
	input: AddPolicyDocumentInputType,
): Promise<AddPolicyDocumentResult> {
	// Check live admin role BEFORE parsing/embedding so members never spend AI quota.
	const denied = requireAdminRole(ctx);
	if (denied) {
		throw new PolicyDocumentError(denied);
	}

	let parsed: ReturnType<typeof parsePolicyDocument>;
	try {
		parsed = parsePolicyDocument(input.content, input.title ?? input.documentId);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new PolicyDocumentError(message, { cause: error });
	}

	const title = input.title?.trim() || parsed.title;

	// Embed OUTSIDE the Postgres transaction so no DB connection sits idle.
	let embedded: Awaited<ReturnType<typeof embed>>;
	try {
		embedded = await embed(
			parsed.passages.map((p) => p.content),
			env,
		);
	} catch (error) {
		if (error instanceof EmbeddingError) {
			throw new PolicyDocumentError(
				`Could not embed policy document passages: ${error.message}`,
				{ cause: error },
			);
		}
		throw error;
	}

	const written = await withTenantDb(ctx, env, (client) =>
		replacePolicyDocumentInDb(client, ctx.orgId, ctx.userId, {
			documentId: input.documentId,
			title,
			model: embedded.model,
			passages: parsed.passages.map((p, index) => ({
				line: p.line,
				content: p.content,
				vector: embedded.vectors[index],
			})),
		}),
	);

	return {
		documentId: input.documentId,
		title,
		version: written.version,
		passageCount: written.passageCount,
		model: embedded.model,
		replacedPrevious: written.replacedPrevious,
	};
}

// ---- Orchestrators: embed OUTSIDE transaction, query INSIDE withTenantDb ----

export async function searchSalesPolicy(
	ctx: Pick<TenantContext, "orgId" | "tier" | "databaseBinding">,
	env: RetrievalThresholdEnv & TenantDatabaseBindings,
	input: SearchSalesPolicyInputType,
): Promise<PolicySearchResult> {
	const embedded = await embed([input.question], env);
	const threshold = resolvePolicyThreshold(env);
	return withTenantDb(ctx, env, (client) =>
		queryPolicyPassages(client, ctx.orgId, embedded.vectors[0], {
			limit: input.limit,
			threshold,
			model: embedded.model,
		}),
	);
}

export async function findProducts(
	ctx: Pick<TenantContext, "orgId" | "tier" | "databaseBinding">,
	env: RetrievalThresholdEnv & TenantDatabaseBindings,
	input: FindProductsInputType,
): Promise<ProductSearchResult> {
	const embedded = await embed([input.query], env);
	const threshold = resolveProductThreshold(env);
	return withTenantDb(ctx, env, (client) =>
		queryProductsByMeaning(client, ctx.orgId, embedded.vectors[0], {
			limit: input.limit,
			threshold,
			model: embedded.model,
			queryText: input.query,
		}),
	);
}
