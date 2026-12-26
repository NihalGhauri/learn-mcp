// Live EXPLAIN (ANALYZE, BUFFERS) helper for Step 08 retrieval queries.
//
// Shows whether Postgres chooses a sequential scan or the HNSW vector index
// at the table's current size, plus actual pg_total_relation_size storage stats.
//
// Usage:
//   npm run explain:retrieval                 # default planner plan
//   npm run explain:retrieval -- --force-index # SET LOCAL enable_seqscan = off to compare

import { pathToFileURL } from "node:url";
import { Client } from "pg";
import {
	EMBEDDING_MODEL,
	embedWithTestModel,
	formatVectorForPg,
	isTestEmbeddingsMode,
} from "../src/embeddings.ts";
import { getEnvVar, loadLocalEnv } from "./env-loader.ts";

function isPlaceholderUrl(url: string): boolean {
	return !url.trim() || url.includes("USER:PASSWORD@HOST") || url.includes("PASSWORD@DEV_HOST");
}

async function main(): Promise<void> {
	const forceIndex = process.argv.includes("--force-index");
	const localEnv = loadLocalEnv();
	const connectionString = getEnvVar("DATABASE_URL", localEnv);
	if (isPlaceholderUrl(connectionString)) {
		throw new Error(
			"DATABASE_URL is not set. Add your step-10 Neon connection string to .dev.vars first.",
		);
	}

	const orgId = getEnvVar("POLICY_ORG_A", localEnv) || "org-company-a";
	const model = isTestEmbeddingsMode({ EMBEDDINGS_MODE: getEnvVar("EMBEDDINGS_MODE", localEnv) })
		? "test-lexicon-v1"
		: EMBEDDING_MODEL;
	const vectorLiteral = formatVectorForPg(
		embedWithTestModel(["maximum discount percent approved accounts"])[0],
	);

	const client = new Client({ connectionString });
	client.on("error", (error) => {
		console.error("Postgres explain client error:", error.message);
	});
	await client.connect();

	try {
		await client.query("BEGIN");
		await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);

		const countRes = await client.query<{ cnt: string }>(
			"SELECT count(*)::text AS cnt FROM public.policy_passages WHERE org_id = $1",
			[orgId],
		);
		const sizeRes = await client.query<{
			table_size: string;
			index_size: string;
			total_size: string;
			has_hnsw: boolean;
		}>(
			`SELECT
				pg_size_pretty(pg_relation_size('public.policy_passages')) AS table_size,
				pg_size_pretty(pg_indexes_size('public.policy_passages')) AS index_size,
				pg_size_pretty(pg_total_relation_size('public.policy_passages')) AS total_size,
				EXISTS (
					SELECT 1 FROM pg_indexes
					WHERE schemaname = 'public'
						AND tablename = 'policy_passages'
						AND indexname = 'policy_passages_embedding_hnsw_idx'
				) AS has_hnsw`,
		);

		const stats = sizeRes.rows[0];
		console.log(`org_id="${orgId}" | visible passages=${countRes.rows[0]?.cnt ?? "0"}`);
		console.log(
			`storage: table=${stats?.table_size}, indexes=${stats?.index_size}, total=${stats?.total_size}, hnsw_index=${stats?.has_hnsw}`,
		);

		if (forceIndex) {
			await client.query("SET LOCAL enable_seqscan = off");
			console.log("\n=== EXPLAIN (ANALYZE, BUFFERS) with enable_seqscan = off ===");
		} else {
			console.log("\n=== EXPLAIN (ANALYZE, BUFFERS) default planner ===");
		}

		const explainRes = await client.query<{ "QUERY PLAN": string }>(
			`EXPLAIN (ANALYZE, BUFFERS)
			 SELECT p.document_id, p.line, p.content, (p.embedding <=> $2::vector) AS distance
			 FROM public.policy_passages p
			 WHERE p.org_id = $1 AND p.embedding_model = $3
			 ORDER BY p.embedding <=> $2::vector ASC
			 LIMIT 3`,
			[orgId, vectorLiteral, model],
		);

		const planLines = explainRes.rows.map((r) => r["QUERY PLAN"]);
		for (const line of planLines) {
			console.log(`  ${line}`);
		}
		const usedHnsw = planLines.some((line) => line.includes("policy_passages_embedding_hnsw_idx"));
		console.log(
			`\nResult: ${usedHnsw ? "USED HNSW vector index." : "Did NOT use HNSW vector index (Seq Scan is faster/exact at this small size)."}`,
		);

		await client.query("ROLLBACK");
	} finally {
		await client.end().catch(() => {});
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main().catch((error: unknown) => {
		console.error("FAIL:", error instanceof Error ? error.message : String(error));
		process.exit(1);
	});
}
