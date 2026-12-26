// Local policy & product description embedding loader for Step 08.
//
// Splits policies/<company>/*.md into one passage per numbered rule, embeds them
// via Workers AI REST API (`@cf/baai/bge-m3`, 1,024 dimensions) â€” or via the
// offline deterministic test embedder when EMBEDDINGS_MODE=test â€” and loads them
// into Neon Postgres under FORCE ROW LEVEL SECURITY (`set_config('app.tenant_id', ...)`).
//
// Security:
//   - Reads the Workers AI token ONLY from WORKERS_AI_API_TOKEN (never
//     CLOUDFLARE_API_TOKEN, because `cf` uses CLOUDFLARE_API_TOKEN for deploys).
//   - Never prints tokens, account IDs, or connection strings.
//
// Usage:
//   npm run embed                          # real @cf/baai/bge-m3, shared DB
//   npm run embed -- --target enterprise   # dedicated enterprise DB
//   npm run embed -- --dry-run             # parse & embed without touching Neon

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "pg";
import {
	assertValidEmbeddings,
	EMBEDDING_DIMENSIONS,
	type EmbedResult,
	embedViaWorkersAiRest,
	embedWithTestModel,
	formatVectorForPg,
	isTestEmbeddingsMode,
	TEST_EMBEDDING_MODEL,
} from "../src/embeddings.ts";
import { parsePolicyDocument } from "../src/policy-parser.ts";
import { getEnvVar, loadLocalEnv, resolveWorkersAiCredentials } from "./env-loader.ts";

const ROOT_DIR = resolve(import.meta.dirname, "..");
const POLICIES_DIR = resolve(ROOT_DIR, "policies");

interface CompanyPolicySet {
	folder: string;
	orgId: string;
}

async function embedBatch(texts: string[], localEnv: Map<string, string>): Promise<EmbedResult> {
	const mode = getEnvVar("EMBEDDINGS_MODE", localEnv);
	if (isTestEmbeddingsMode({ EMBEDDINGS_MODE: mode })) {
		return {
			model: TEST_EMBEDDING_MODEL,
			vectors: assertValidEmbeddings(embedWithTestModel(texts), texts.length),
		};
	}
	const { accountId, apiToken } = resolveWorkersAiCredentials(localEnv);
	return embedViaWorkersAiRest(texts, { accountId, apiToken });
}

async function loadCompanyPolicies(
	client: Client | null,
	company: CompanyPolicySet,
	devVars: Map<string, string>,
	dryRun: boolean,
): Promise<{ docs: number; passages: number; products: number; model: string }> {
	const dir = join(POLICIES_DIR, company.folder);
	if (!existsSync(dir)) {
		throw new Error(`Policies directory not found: ${dir}`);
	}

	const files = readdirSync(dir)
		.filter((name) => name.endsWith(".md"))
		.sort((a, b) => a.localeCompare(b));

	let totalPassages = 0;
	let modelUsed = "";

	for (const file of files) {
		const content = readFileSync(join(dir, file), "utf8");
		const parsed = parsePolicyDocument(content, basename(file, ".md"));
		const embedded = await embedBatch(
			parsed.passages.map((p) => p.content),
			devVars,
		);
		modelUsed = embedded.model;
		totalPassages += parsed.passages.length;

		if (dryRun || !client) {
			console.log(
				`  [dry-run] ${company.orgId} / ${file}: ${parsed.passages.length} passages (${EMBEDDING_DIMENSIONS}d via ${embedded.model})`,
			);
			continue;
		}

		// Embed FIRST, then hold the RLS transaction only for the fast database write.
		await client.query("BEGIN");
		try {
			await client.query("SELECT set_config('app.tenant_id', $1, true)", [company.orgId]);
			await client.query(
				`INSERT INTO public.policy_documents (org_id, document_id, title, version, updated_by, updated_at)
				 VALUES ($1, $2, $3, 1, 'embed-script', NOW())
				 ON CONFLICT (org_id, document_id)
				 DO UPDATE SET
					title = EXCLUDED.title,
					version = public.policy_documents.version + 1,
					updated_by = EXCLUDED.updated_by,
					updated_at = NOW()`,
				[company.orgId, file, parsed.title],
			);
			await client.query(
				`DELETE FROM public.policy_passages
				 WHERE org_id = $1 AND document_id = $2`,
				[company.orgId, file],
			);

			for (let i = 0; i < parsed.passages.length; i += 1) {
				const passage = parsed.passages[i];
				const vectorLiteral = formatVectorForPg(embedded.vectors[i]);
				await client.query(
					`INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding, embedding_model)
					 VALUES ($1, $2, $3, $4, $5::vector, $6)`,
					[company.orgId, file, passage.line, passage.content, vectorLiteral, embedded.model],
				);
			}

			await client.query("COMMIT");
			console.log(
				`  Loaded ${company.orgId} / ${file}: ${parsed.passages.length} passages (${embedded.model})`,
			);
		} catch (error) {
			await client.query("ROLLBACK").catch(() => {});
			throw error;
		}
	}

	// Embed any products for this company that have a description but no embedding yet.
	let productsEmbedded = 0;
	if (!dryRun && client) {
		await client.query("BEGIN");
		let pendingProducts: Array<{ product_id: string; name: string; description: string }> = [];
		try {
			await client.query("SELECT set_config('app.tenant_id', $1, true)", [company.orgId]);
			const res = await client.query<{ product_id: string; name: string; description: string }>(
				`SELECT product_id, name, description
				 FROM public.products
				 WHERE org_id = $1
					AND description IS NOT NULL
					AND length(trim(description)) > 0
					AND description_embedding IS NULL
				 ORDER BY product_id ASC`,
				[company.orgId],
			);
			pendingProducts = res.rows;
			await client.query("COMMIT");
		} catch (error) {
			await client.query("ROLLBACK").catch(() => {});
			throw error;
		}

		if (pendingProducts.length > 0) {
			const texts = pendingProducts.map((p) => `${p.name}. ${p.description}`);
			const embedded = await embedBatch(texts, devVars);
			modelUsed = embedded.model;

			await client.query("BEGIN");
			try {
				await client.query("SELECT set_config('app.tenant_id', $1, true)", [company.orgId]);
				for (let i = 0; i < pendingProducts.length; i += 1) {
					const product = pendingProducts[i];
					const vectorLiteral = formatVectorForPg(embedded.vectors[i]);
					await client.query(
						`UPDATE public.products
						 SET description_embedding = $3::vector
						 WHERE org_id = $1 AND product_id = $2`,
						[company.orgId, product.product_id, vectorLiteral],
					);
				}
				await client.query("COMMIT");
				productsEmbedded = pendingProducts.length;
				console.log(`  Embedded ${productsEmbedded} product(s) for ${company.orgId}.`);
			} catch (error) {
				await client.query("ROLLBACK").catch(() => {});
				throw error;
			}
		}
	}

	return {
		docs: files.length,
		passages: totalPassages,
		products: productsEmbedded,
		model: modelUsed,
	};
}

function parseTargetArg(argv: string[]): "shared" | "enterprise" {
	const idx = argv.indexOf("--target");
	if (idx === -1) {
		return "shared";
	}
	const val = (argv[idx + 1] ?? "").trim().toLowerCase();
	if (val === "enterprise") {
		return "enterprise";
	}
	if (val === "shared") {
		return "shared";
	}
	throw new Error(`Invalid --target value "${val}". Expected "shared" or "enterprise".`);
}

function isPlaceholderUrl(url: string): boolean {
	return !url.trim() || url.includes("USER:PASSWORD@HOST") || url.includes("PASSWORD@DEV_HOST");
}

async function main(): Promise<void> {
	const argv = process.argv.slice(2);
	const dryRun = argv.includes("--dry-run");
	const target = parseTargetArg(argv);
	const devVars = loadLocalEnv();

	const companies: CompanyPolicySet[] = [
		{ folder: "company-a", orgId: getEnvVar("POLICY_ORG_A", devVars) || "org-company-a" },
		{ folder: "company-b", orgId: getEnvVar("POLICY_ORG_B", devVars) || "org-company-b" },
	];

	let client: Client | null = null;
	if (!dryRun) {
		const envName = target === "enterprise" ? "ENTERPRISE_DATABASE_URL" : "DATABASE_URL";
		const connectionString = getEnvVar(envName, devVars);
		if (isPlaceholderUrl(connectionString)) {
			throw new Error(
				`${envName} is not set. Add your step-09 Neon owner connection string to .dev.vars or pass --dry-run.`,
			);
		}
		client = new Client({ connectionString });
		client.on("error", (error) => {
			console.error("Postgres embed client error:", error.message);
		});
		await client.connect();
	}

	try {
		for (const company of companies) {
			console.log(`Embedding policies for ${company.folder} -> org_id="${company.orgId}"...`);
			const summary = await loadCompanyPolicies(client, company, devVars, dryRun);
			console.log(
				`  Done: ${summary.docs} docs, ${summary.passages} passages, ${summary.products} products (${summary.model}).`,
			);
		}
	} finally {
		if (client) {
			await client.end().catch(() => {});
		}
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main().catch((error: unknown) => {
		console.error("FAIL:", error instanceof Error ? error.message : String(error));
		process.exit(1);
	});
}
