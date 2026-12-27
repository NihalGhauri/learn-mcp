# Step 12 notes: Background Work with Queues

Live server: https://learn-mcp-step-12.nihalghouri321.workers.dev/mcp
Route: TODO (keep one: Semester edition / On my own / FDE Hackathon)
Hours: in class ___ · at home ___ · total ___

## What I built and how to run it

- Copied Step 11 into `step-12-queues/` (leaving `step-11-durable-objects/` untouched) with isolated Step 12 resources:
  - Worker: `learn-mcp-step-12` (`https://learn-mcp-step-12.nihalghouri321.workers.dev/mcp`, deployed Version ID `df658926-633a-40b5-8441-f7a928008fdd`)
  - D1 (auth only): `learn-mcp-step-12-auth` (`16f93499-c89f-4d40-ab9b-554a2ba5aae7`, migrations `001`–`004` applied locally and remotely)
  - KV (per-company settings cache): `learn-mcp-step-12-settings` (`6083e74d7abd440da5579ddb635dbe16`)
  - Neon branch: `step-12` (`br-wild-credit-bopbuw5i`, forked from `step-11`, host `ep-young-night-bocxzyvm.c-11.us-east-2.aws.neon.tech`, migration `011_bulk_imports.sql` applied; sample data seeded into `b52da7f8-2588-4edd-ba3e-ceb9394af86e`)
  - Hyperdrive: `learn-mcp-step-12-neon` (`9f7a505d23bf4185b6237e145429690b`, `neondb`, user `stockroom_app`, query caching disabled)
  - Queues:
    - Main: `learn-mcp-step-12-order-imports` (`c839ae0ec724494f96a273e29a708dd0`, 1 producer, 1 consumer)
    - Dead-letter queue: `learn-mcp-step-12-order-imports-dlq` (`dae59dd8354e4b3a9d8c6de9dd1f4703`, 0 producers, 1 consumer)
  - Durable Object namespace: `learn-mcp-step-12_UserState` (`use_sqlite: true`)
- Added migration `db/migrations/011_bulk_imports.sql`:
  - `public.imports` (`PRIMARY KEY (org_id, import_id)`) tracking `created_by`, `status`, `total_rows`, `total_batches`, `failure_reason`, and timestamps.
  - `public.import_errors` (`PRIMARY KEY (org_id, import_id, row_number)`) for idempotent per-row errors.
  - Nullable `import_id` and `import_row_number` columns on `public.orders` with partial unique index `orders_org_import_row_uidx` on `(org_id, import_id, import_row_number) WHERE import_id IS NOT NULL`.
  - Forced RLS (`USING` and `WITH CHECK` on `current_setting('app.tenant_id', true)`), grants to `stockroom_app`, and `TRUNCATE`/`REFERENCES`/`TRIGGER` revoked.
- Added `src/bulk-import.ts`, `src/bulk-import-consumer.ts`, and two MCP tools in `src/index.ts`:
  - `bulk_import_orders` (admin/owner only, write-rate-limited, `_meta: { cacheScope: "private" }`, annotations `false/false/false/false`): validates CSV headers and size limits (`256 KiB`, `1,000` rows), rejects forbidden tenant/company headers, records `public.imports`, splits rows into batches of `50` wrapped in the Step 7 `TenantEnvelope`, sends via `ORDER_IMPORTS_QUEUE`, and returns `import_id` right away.
  - Queue consumer (`learn-mcp-step-12-order-imports`): validates messages with Zod, reads `orgId`/`userId` from the tenant envelope, re-checks live D1 membership and role right before writing (refusing remaining batches if removed or demoted), verifies import ownership in Neon via `withTenantDb` (forced RLS), inserts valid orders idempotently with per-row savepoints, classifies retryable vs. non-retryable errors, and recomputes import status from committed row counts.
  - DLQ consumer (`learn-mcp-step-12-order-imports-dlq`): marks un-imported exhausted rows failed in `public.import_errors` and recomputes import status so the import finishes instead of waiting until retention expires.
  - `get_import_status` (read-only, `_meta: { cacheScope: "private" }`, annotations `true/false/true/false`): scoped to `org_id = ctx.orgId AND created_by = ctx.userId`, returning authoritative counts, `finished`, top-10 grouped `error_summary` plus explicit `error_summary_omitted_reasons`/`error_summary_omitted_rows`, paginated `errors` in both text content and `structuredContent`, and `next_error_offset`.
- Commands: `npm run dev`, `npm run typecheck`, `npm test`, `npm run build`, `npm run deploy`, `npx cf queues metrics get <queue-id>`.

## My decisions

- **Admin/owner role required for bulk imports:** Reused `requireAdminRole(ctx)` (`owner`/`admin` only) so both a mid-import removal and a mid-import demotion (`admin` → `member`) are refused in the consumer.
- **`resolveCompanyDbContext` for refusals and DLQ:** Added a company-only DB routing lookup in `src/tenant.ts` so a removed user's import can still be marked `refused` (and DLQ rows marked failed) in that company's assigned database without granting user access or falling back across tiers.
- **Deterministic idempotency & derived counts:** Derived `order_id` as `${importId}-R${rowNumber}` alongside partial unique index `orders_org_import_row_uidx` and `ON CONFLICT DO NOTHING` on `orders`, `order_items`, and `import_errors`. Progress counts (`rows_done`, `rows_failed`) are computed with `COUNT(*)` from committed rows rather than incremented counters that could double-count on retry.
- **Per-row savepoints & exact FK reporting:** Wrapped each row insert in `SAVEPOINT import_row` so one bad row records its error without rolling back valid rows. Passed explicit `fkTarget` (`"customer"` / `"product"`) plus Postgres constraint names (`orders_org_id_customer_id_fkey`, `order_items_org_id_product_id_fkey`) to `classifyRowDbError` so missing IDs are always named precisely even without `error.detail`.
- **Wrong-column rows & CSV sanitization:** Data rows with the wrong column count keep their original 1-based `rowNumber`, count toward the `1,000`-row limit, and record a per-row failure instead of rejecting the whole CSV (bad headers and unclosed quotes still reject the whole file). Untrusted CSV text in error reasons and `rawPreview` is stripped of line breaks/control characters via `sanitizeCsvText`, truncated, and labeled as untrusted data.
- **Keeping `HYPERDRIVE_ENTERPRISE` omitted:** This Cloudflare Free account is at its 10-Hyperdrive limit; `src/tenant-router.ts` continues to fail closed for dedicated-tier tenants.
- **Stale client schema diagnosis:** After adding `error_summary_omitted_reasons`, `error_summary_omitted_rows`, and `error_offset` (15 → 18 fields), previously connected clients holding the cached 15-field `outputSchema` threw `data must NOT have additional properties`. Refreshing/reconnecting the connector updates `tools/list` to the 18-field schema, verified through a real `@modelcontextprotocol/client` `Client` + `InMemoryTransport` test suite.

## Looking ahead: file uploads

In this step, the CSV travels as text inside the `bulk_import_orders` tool argument, so it passes through the model's context and is capped at `256 KiB` / `1,000` rows. Once clients support MCP's experimental File Uploads extension, `bulk_import_orders` would instead return a pre-signed upload URL to Cloudflare R2 under an `org:<orgId>:` key; the client would upload the CSV directly over HTTPS, and the tool + queue consumer would read chunks from R2 by object key so large files never pass through the model's context.

## Verification and cross-client test results

- **Automated tests & typecheck:**
  - `npm run typecheck`: exit `0`
  - `test/bulk-import.test.ts` (`12/12`), `test/bulk-import-consumer.test.ts` (`13/13`), `test/bulk-import-mcp-client.test.ts` (`6/6`), plus all other 17 suites (`136/136` in prior full run before adding 2 consumer tests). Note: automated unit tests use an in-memory Postgres fake for Neon, while D1 and `UserState` DO run in real local Miniflare.
- **Real Neon `step-12` branch (`br-wild-credit-bopbuw5i`) checks as `stockroom_app` (rolled back):**
  - Duplicate `(org_id, import_id, import_row_number)` rejected even with a different `order_id` (`order_count: 1`, `error_count: 1`, `leftover_imp_dup_check: 0`).
  - No `app.tenant_id` set: `0` rows visible across `customers`, `orders`, `imports`, `import_errors`.
  - Cross-company read (`app.tenant_id = 'org-cross-b'`): `0` customers, `0` orders, `0` imports.
  - Cross-company `INSERT` into `public.imports`, `public.orders`, and `public.import_errors`: blocked with `SQLSTATE 42501` (row-level security violation).
  - Seeded company `b52da7f8-2588-4edd-ba3e-ceb9394af86e` verified as `stockroom_app`: `12` customers, `12` products, `60` orders, `77` order items.
- **Live checks:**
  - `GET /`: `200 OK` (`name: "learn-mcp-step-12"`, `status: "ok"`)
  - `POST /mcp` (no token): `401 Unauthorized` with RFC 9728 `WWW-Authenticate` header
  - Queue metrics (`cf queues metrics get`): main backlog `0`, DLQ backlog `0`
- **Secrets configured (in terminal, not committed):** `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`
- **Claude (`claude.png`):** TODO (save screenshot showing import started + final status with failed rows)
- **ChatGPT (`chatgpt.png`):** TODO (save screenshot showing import started + final status with failed rows)

## Practice

<!-- Ungraded practice: answer on your own without AI before checking the answer key. -->
Practice: 1 B, 2 D, 3 A, 4 C, 5 D, 6 B, 7 A, 8 C, 9 D, 10 A, 11 B, 12 A, 13 B, 14 D, 15 C

## Reflection

- What I learned: Queues let a tool return an import ID right away while the Worker processes rows in the background, and because delivery is at-least-once, every write must be idempotent.
- What was hard, and how I got past it: Making retries safe without creating duplicate orders; I got past it by keying each row on import ID and row number, and separating errors worth retrying from bad rows.
- What I will learn next on my own: I will learn Cloudflare Workflows on my own, to see when a job with ordered steps and waits fits better than a Queue.
