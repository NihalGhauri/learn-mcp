Live /mcp URL: https://learn-mcp-step-08.nihalghouri321.workers.dev/mcp

# Step 08: Search by Meaning with pgvector

## Retrieval evaluation

Measured with `npm run eval:retrieval -- --sweep --compare-hybrid` using the real `@cf/baai/bge-m3` model (1,024 dimensions) on `evals/retrieval.json` (12 questions: 5 answerable + 1 off-topic per company).

| Measure | Result |
|---|---|
| Found in the top three | 10 / 10 (all 10 ranked #1) |
| Correct abstentions | 2 / 2 |
| Policy search threshold | 0.6 (shown by the live server) |
| Product search threshold | 0.45 (shown by the live server) |

Why I chose the threshold: On the real `@cf/baai/bge-m3` sweep, the trickiest off-topic question (`a-off-topic-travel`, international flight reimbursement) scored **0.476**, the second off-topic question (`b-off-topic-france`) scored **0.272**, and the lowest expected hit (`a-defective-scanner`) scored **0.750**, giving a midpoint of **0.613**. The sweep stayed `10/10` top-3 and `2/2` abstentions from `0.50` through `0.70`. At `0.50`, travel reimbursement was only `0.024` below the cutoff; setting the policy threshold to **0.6** gives `+0.124` headroom above the trickiest off-topic query and `-0.150` below the weakest real hit.

Offline CI baseline (`EMBEDDINGS_MODE=test`, `test-lexicon-v1`, threshold `0.3`): `10/10` found in top 3, `2/2` correct abstentions (best off-topic `0.170`, lowest hit `0.604`, midpoint `0.387`).

### Product-code hybrid check (`evals/product-codes.json`)

| Question | Vector-only rank (`@cf/baai/bge-m3`) | Hybrid rank (words + exact SKU + RRF) |
|---|---|---|
| `SKU-204` | #2 (`0.515`) | #1 |
| `Do you sell SKU-401?` | #2 (`0.507`) | #1 |
| `Price and details for SKU-502` | #1 (`0.544`) | #1 |

Summary: vector-only top-1 **1/3**, hybrid top-1 **3/3** — so hybrid search was added to `find_products`.

### Live Neon `EXPLAIN (ANALYZE, BUFFERS)` (`step-08`, `org-company-a`, 15 visible / 30 total rows)

| Run | Plan chosen | Est. cost | Exec time | Table / Indexes / Total |
|---|---|---|---|---|
| Before HNSW (`008`) | `Bitmap Index Scan on policy_passages_pkey` → `top-N heapsort` | `9.52..9.53` | `0.131 ms` | `8,192 B` / `16 kB` / `224 kB` |
| After HNSW (`009`, default) | `Seq Scan on policy_passages` → `top-N heapsort` | `1.46..1.47` | `0.137 ms` | `8,192 B` / `264 kB` / `472 kB` |
| After HNSW (`enable_seqscan = off`) | `Index Scan using policy_passages_pkey` → `top-N heapsort` | `8.17..8.17` | `0.116 ms` | `8,192 B` / `264 kB` / `472 kB` |

At this small size, Postgres skips the HNSW index (`+248 kB` for 30 vectors) because scanning 15 tenant rows in one memory page or via the primary key is cheaper and 100% exact.

## Live server check (26 December 2026)

Run with Claude on a company with no sample data. 12 of 16 tools were run.

- Database connection, company list, members, settings and schema: responded correctly
- Order list, sales summary and business question: returned empty results
- Product search and policy search: reported no match
- Invalid date `2026-13-45`: rejected
- Order with a fake customer and product: rejected ("Customer not found")
- `compare_designs` (`revenue_by_city`): unavailable to the app role
- Not run: `add_policy_document`, `invite_member`, `remove_member`, `update_company_settings`

Still to test with data: cited policy answers, product search by meaning, and isolation between two companies.

## Defence recording

Link: TODO

## Practice questions

Practice: 1 _, 2 _, 3 _, 4 _, 5 _, 6 _, 7 _, 8 _, 9 _, 10 _, 11 _, 12 _, 13 _, 14 _, 15 _

## Reflection

What I learned: 

What was hard and how I got past it: 

What I will learn next on my own: 
