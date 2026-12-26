// Fixed retrieval evaluation runner for Step 08 (Book Lesson 19.16).
//
// Evaluates `evals/retrieval.json` against the two companies' sales policies:
//   - Answerable questions pass if the expected { documentId, line } appears in
//     the top 3 passages above the similarity threshold.
//   - Off-topic questions pass if the search abstains (top similarity < threshold).
//   - Exits non-zero if either metric drops below the baseline in evals/retrieval.json.
//
// Usage:
//   EMBEDDINGS_MODE=test npm run eval:retrieval                  # offline CI mode
//   npm run eval:retrieval                                       # real @cf/baai/bge-m3 via WORKERS_AI_API_TOKEN
//   EMBEDDINGS_MODE=test npm run eval:retrieval -- --sweep       # inspect threshold trade-offs
//   EMBEDDINGS_MODE=test npm run eval:retrieval -- --compare-hybrid  # compare vector vs lexical+RRF on 3 SKU questions

import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	assertValidEmbeddings,
	cosineSimilarity,
	type EmbedResult,
	embedViaWorkersAiRest,
	embedWithTestModel,
	isTestEmbeddingsMode,
	TEST_EMBEDDING_MODEL,
} from "../src/embeddings.ts";
import { parsePolicyDocument } from "../src/policy-parser.ts";
import {
	DEFAULT_POLICY_THRESHOLD_REAL,
	DEFAULT_POLICY_THRESHOLD_TEST,
} from "../src/retrieval.ts";
import { getEnvVar, loadLocalEnv, resolveWorkersAiCredentials } from "./env-loader.ts";

const ROOT_DIR = resolve(import.meta.dirname, "..");
const POLICIES_DIR = resolve(ROOT_DIR, "policies");
const EVAL_PATH = resolve(ROOT_DIR, "evals", "retrieval.json");
const PRODUCT_CODES_PATH = resolve(ROOT_DIR, "evals", "product-codes.json");

interface EvalQuestion {
	id: string;
	company: string;
	question: string;
	expected: "abstain" | { documentId: string; line: number };
}

interface RetrievalEvalFile {
	baseline: {
		minFoundInTopThree: number;
		minCorrectAbstentions: number;
	};
	questions: EvalQuestion[];
}

interface IndexedPassage {
	company: string;
	documentId: string;
	line: number;
	content: string;
	vector: number[];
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

interface QuestionScore {
	item: EvalQuestion;
	ranked: Array<{ documentId: string; line: number; similarity: number }>;
	topSim: number;
	expectedRank: number | null;
	expectedSim: number | null;
}

function evaluateAtThreshold(scores: QuestionScore[], threshold: number) {
	let answerableTotal = 0;
	let foundInTopThree = 0;
	let abstainTotal = 0;
	let correctAbstentions = 0;

	for (const s of scores) {
		if (s.item.expected === "abstain") {
			abstainTotal += 1;
			if (s.topSim < threshold) {
				correctAbstentions += 1;
			}
		} else {
			answerableTotal += 1;
			const expected = s.item.expected;
			const hit = s.ranked
				.slice(0, 3)
				.find(
					(r) =>
						r.documentId === expected.documentId &&
						r.line === expected.line &&
						r.similarity >= threshold,
				);
			if (hit) {
				foundInTopThree += 1;
			}
		}
	}

	return { answerableTotal, foundInTopThree, abstainTotal, correctAbstentions };
}

function lexicalScore(query: string, text: string): number {
	const qTokens = query
		.toLowerCase()
		.replace(/[^\p{L}\p{N}-]+/gu, " ")
		.split(/\s+/)
		.filter((t) => t.length >= 2);
	const haystack = text.toLowerCase();
	let score = 0;
	for (const token of qTokens) {
		if (haystack.includes(token)) {
			score += /\d/.test(token) ? 3 : 1;
		}
	}
	return score;
}

async function runHybridComparison(devVars: Map<string, string>): Promise<void> {
	const data = JSON.parse(readFileSync(PRODUCT_CODES_PATH, "utf8")) as {
		products: Array<{ sku: string; name: string; description: string }>;
		questions: Array<{ id: string; question: string; expectedSku: string }>;
	};

	const productTexts = data.products.map((p) => `${p.sku} ${p.name}. ${p.description}`);
	const prodEmbed = await embedBatch(productTexts, devVars);
	const qEmbed = await embedBatch(
		data.questions.map((q) => q.question),
		devVars,
	);

	let vectorTop1 = 0;
	let hybridTop1 = 0;
	const kRrf = 60;

	console.log(`\n=== Product-code comparison (${prodEmbed.model}) ===`);
	for (let i = 0; i < data.questions.length; i += 1) {
		const q = data.questions[i];
		const vecRanked = data.products
			.map((p, idx) => ({
				sku: p.sku,
				sim: cosineSimilarity(qEmbed.vectors[i], prodEmbed.vectors[idx]),
			}))
			.sort((a, b) => b.sim - a.sim);

		const lexRanked = data.products
			.map((p) => ({
				sku: p.sku,
				lex: lexicalScore(q.question, `${p.sku} ${p.name} ${p.description}`),
			}))
			.sort((a, b) => b.lex - a.lex);

		const rrfScores = new Map<string, number>();
		vecRanked.forEach((item, rank) => {
			rrfScores.set(item.sku, (rrfScores.get(item.sku) ?? 0) + 1 / (kRrf + rank + 1));
		});
		lexRanked.forEach((item, rank) => {
			if (item.lex > 0) {
				rrfScores.set(item.sku, (rrfScores.get(item.sku) ?? 0) + 1 / (kRrf + rank + 1));
			}
		});
		const hybridRanked = [...rrfScores.entries()].sort((a, b) => b[1] - a[1]);

		const vecRank = vecRanked.findIndex((r) => r.sku === q.expectedSku) + 1;
		const hybRank = hybridRanked.findIndex(([sku]) => sku === q.expectedSku) + 1;
		if (vecRank === 1) vectorTop1 += 1;
		if (hybRank === 1) hybridTop1 += 1;

		console.log(
			`  ${q.id} ("${q.question}") -> vector rank #${vecRank} (sim ${vecRanked[vecRank - 1]?.sim.toFixed(3)}), hybrid rank #${hybRank}`,
		);
	}
	console.log(
		`Summary: vector-only top-1 ${vectorTop1}/${data.questions.length}, hybrid top-1 ${hybridTop1}/${data.questions.length}.`,
	);
}

async function main(): Promise<void> {
	const argv = process.argv.slice(2);
	const sweep = argv.includes("--sweep");
	const compareHybrid = argv.includes("--compare-hybrid");
	const devVars = loadLocalEnv();

	const evalFile = JSON.parse(readFileSync(EVAL_PATH, "utf8")) as RetrievalEvalFile;
	const mode = getEnvVar("EMBEDDINGS_MODE", devVars);
	const testMode = isTestEmbeddingsMode({ EMBEDDINGS_MODE: mode });
	const overrideRaw = getEnvVar("POLICY_SIMILARITY_THRESHOLD", devVars);
	const threshold =
		overrideRaw && Number.isFinite(Number(overrideRaw))
			? Number(overrideRaw)
			: testMode
				? DEFAULT_POLICY_THRESHOLD_TEST
				: DEFAULT_POLICY_THRESHOLD_REAL;

	// Load and parse every policy file for company-a and company-b.
	const rawPassages: Array<Omit<IndexedPassage, "vector">> = [];
	for (const company of ["company-a", "company-b"]) {
		const dir = join(POLICIES_DIR, company);
		const files = readdirSync(dir)
			.filter((name) => name.endsWith(".md"))
			.sort((a, b) => a.localeCompare(b));
		for (const file of files) {
			const parsed = parsePolicyDocument(readFileSync(join(dir, file), "utf8"), file);
			for (const passage of parsed.passages) {
				rawPassages.push({
					company,
					documentId: file,
					line: passage.line,
					content: passage.content,
				});
			}
		}
	}

	const passageEmbed = await embedBatch(
		rawPassages.map((p) => p.content),
		devVars,
	);
	const questionEmbed = await embedBatch(
		evalFile.questions.map((q) => q.question),
		devVars,
	);

	const indexed: IndexedPassage[] = rawPassages.map((p, idx) => ({
		...p,
		vector: passageEmbed.vectors[idx],
	}));

	const scores: QuestionScore[] = evalFile.questions.map((item, idx) => {
		const qVec = questionEmbed.vectors[idx];
		const ranked = indexed
			.filter((p) => p.company === item.company)
			.map((p) => ({
				documentId: p.documentId,
				line: p.line,
				similarity: cosineSimilarity(qVec, p.vector),
			}))
			.sort((a, b) => b.similarity - a.similarity);

		const expected = item.expected;
		if (expected === "abstain") {
			return {
				item,
				ranked,
				topSim: ranked[0]?.similarity ?? 0,
				expectedRank: null,
				expectedSim: null,
			};
		}
		const expIdx = ranked.findIndex(
			(r) => r.documentId === expected.documentId && r.line === expected.line,
		);
		return {
			item,
			ranked,
			topSim: ranked[0]?.similarity ?? 0,
			expectedRank: expIdx === -1 ? null : expIdx + 1,
			expectedSim: expIdx === -1 ? null : ranked[expIdx].similarity,
		};
	});

	console.log(`Retrieval eval — model: ${passageEmbed.model}, threshold: ${threshold}`);
	let worstPassingHit = 1;
	let bestOffTopic = 0;

	for (const s of scores) {
		if (s.item.expected === "abstain") {
			bestOffTopic = Math.max(bestOffTopic, s.topSim);
			const ok = s.topSim < threshold;
			console.log(
				`  [${ok ? "PASS" : "FAIL"}] ${s.item.id} (${s.item.company}) -> expected abstain, topSim=${s.topSim.toFixed(3)}`,
			);
		} else {
			const expected = s.item.expected;
			const top3 = s.ranked.slice(0, 3);
			const hit = top3.find(
				(r) =>
					r.documentId === expected.documentId &&
					r.line === expected.line &&
					r.similarity >= threshold,
			);
			if (s.expectedSim !== null) {
				worstPassingHit = Math.min(worstPassingHit, s.expectedSim);
			}
			console.log(
				`  [${hit ? "PASS" : "FAIL"}] ${s.item.id} (${s.item.company}) -> expected ${expected.documentId}:${expected.line}, rank=#${s.expectedRank ?? "?"}, sim=${(s.expectedSim ?? 0).toFixed(3)}`,
			);
		}
	}

	const summary = evaluateAtThreshold(scores, threshold);
	console.log(
		`\nFound in top 3: ${summary.foundInTopThree}/${summary.answerableTotal} (min ${evalFile.baseline.minFoundInTopThree})`,
	);
	console.log(
		`Correct abstentions: ${summary.correctAbstentions}/${summary.abstainTotal} (min ${evalFile.baseline.minCorrectAbstentions})`,
	);
	console.log(
		`Score gap: best off-topic=${bestOffTopic.toFixed(3)}, lowest expected hit=${worstPassingHit.toFixed(3)}, midpoint=${((bestOffTopic + worstPassingHit) / 2).toFixed(3)}`,
	);

	if (sweep) {
		console.log("\n=== Threshold sweep ===");
		for (let t = 0.2; t <= 0.851; t += 0.05) {
			const res = evaluateAtThreshold(scores, Number(t.toFixed(2)));
			console.log(
				`  threshold=${t.toFixed(2)}: top3=${res.foundInTopThree}/${res.answerableTotal}, abstain=${res.correctAbstentions}/${res.abstainTotal}`,
			);
		}
	}

	if (compareHybrid) {
		await runHybridComparison(devVars);
	}

	if (
		summary.foundInTopThree < evalFile.baseline.minFoundInTopThree ||
		summary.correctAbstentions < evalFile.baseline.minCorrectAbstentions
	) {
		console.error(
			`\nFAIL: Retrieval dropped below baseline (${evalFile.baseline.minFoundInTopThree} top-3, ${evalFile.baseline.minCorrectAbstentions} abstentions).`,
		);
		process.exit(1);
	}
	console.log("\nPASS: Retrieval meets or exceeds baseline.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main().catch((error: unknown) => {
		console.error("FAIL:", error instanceof Error ? error.message : String(error));
		process.exit(1);
	});
}
