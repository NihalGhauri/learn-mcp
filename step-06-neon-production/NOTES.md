# Step 06 notes: Production Data Tools on Neon: Hyperdrive, Writes and Row-Level Security

Live server: https://learn-mcp-step-06.nihalghouri321.workers.dev/mcp

## Which check catches which bug (Lesson 19.12)

Tested on `step-06-dev` (`br-long-bar-bo4n8gr2`) as the least-privilege connector role `stockroom_app` (`rolbypassrls = false`), with synthetic companies `org-matrix-a` and `org-matrix-b`, then cleaned up completely (`remaining_matrix_rows = 0`, original policy restored, temporary role membership revoked):

| Planted bug                                               | Caught by live data matrix (`scripts/data-matrix.ts`)? | Caught by query-level check (`scripts/check-queries.ts`)? | Evidence                                                                                                                                                                                                                                                                                                               |
| --------------------------------------------------------- | ------------------------------------------------------ | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. Policy with `WITH CHECK (true)`** on `public.orders` | **Yes**                                                | No (SQL text unchanged)                                   | Acting as `org-matrix-a`, inserting an `org-matrix-b` order succeeded (`BUG_1_CAUGHT_CROSS_TENANT_INSERT_SUCCEEDED`). With the real policy restored, the same insert failed with `SQLSTATE 42501`.                                                                                                                     |
| **2. Query run outside `forTenant`** (no `set_config`)    | **Yes**                                                | No (SQL text unchanged)                                   | With `app.tenant_id` unset, `stockroom_app` saw `0` rows across all 5 business tables (`customers`, `categories`, `products`, `orders`, `order_items`) instead of failing open.                                                                                                                                        |
| **3. Tool query missing `WHERE org_id = $1`**             | **No**                                                 | **Yes**                                                   | `SELECT DISTINCT org_id FROM public.orders` (no `WHERE` clause) still returned only `org-matrix-a` under `stockroom_app` because RLS hid `org-matrix-b`. `assertQueryHasOrgIdFilter` in `scripts/check-queries.ts` (run by `test/rls-security.test.ts`) fails immediately on any business query missing `org_id = $N`. |

- **Why both checks matter:** The live data matrix verifies the **database layer** (RLS policies, `WITH CHECK`, fail-closed unset tenant, `TRUNCATE` denial, and all 5 business tools acting as one company). The query-level check verifies the **application layer** (every business query explicitly filters `org_id = $N` even before RLS runs).

## Root cause fixed: `describe_schema`

- `describeSalesSchema` queried `ARRAY(SELECT att.attname ...)` from `pg_constraint` / `pg_attribute`. Because `attname` has PostgreSQL type `name`, Postgres returned `name[]` (OID `1003`). `node-postgres` (`pg-types`) does not parse OID `1003` into a JavaScript array, so it returned the string `"{org_id,customer_id}"`, causing `fk.columns.join(", ")` in `src/index.ts` to throw `TypeError`.
- Fix: cast `att.attname::text` and `::text[]` (OID `1009`), which `pg` parses into `Array<string>` — no extra privileges needed for `stockroom_app`.
- Also added `safeErrorSummary(error)` (`{ name, code }` only) across all tool catch blocks, including `list_company_members` (previously logged raw `error`), so diagnostics never leak row data, parameters, SQL text, or connection strings.

## Infrastructure & roles

- **Neon project:** `learn mcp` (`gentle-silence-06634869`, Postgres 18, `aws-us-east-2`)
  - Step 05 (untouched): `production` (`br-bitter-bread-bobvvfc1`)
  - Step 06 **production**: `step-06` (`br-young-bonus-bosuwib1`)
  - Step 06 **dev**: `step-06-dev` (`br-long-bar-bo4n8gr2`)
- **Cloudflare D1 (auth only):** `learn-mcp-step-06-auth` (`523b2c01-9b8d-41a1-997f-d888e95ba55b`)
- **Cloudflare Hyperdrive:** `learn-mcp-step-06-neon` (`d6e655f7ecf540e4830640c7743e6b49`)
  - Direct (non-pooled) `step-06` Neon endpoint, role `stockroom_app`.
  - Query caching disabled (`"caching": { "disabled": true }`) because Hyperdrive caches by SQL text/params, not transaction-local `app.tenant_id` (book lesson 19.9).
- **Two database roles:**
  - Owner role (`neondb_owner`): migrations and `scripts/seed-company.ts` only (belongs to `neon_superuser` / `BYPASSRLS` on Neon, never used by the Worker).
  - Connector role (`stockroom_app`): created in SQL (`db/migrations/005_connector_role.sql`), verified `rolbypassrls = false`, `is_neon_superuser = false`, no `CREATE` on `public`, no `staging` access, no `schema_migrations` access, no `TRUNCATE` (and `neondb_owner` also has `TRUNCATE` revoked).
- **Lesson 19.10 audit (both branches):** `secdef_funcs_reachable = 0`, `non_invoker_views_reachable = 0`, `matviews_reachable = 0`.
- **Workspace org ID seeded on both `step-06-dev` and `step-06` (production):** `a4aa9fb0-c24b-4b1b-aa79-046f9ebd7371` (`ALL IN ONE's Workspace`) — `12` customers, `4` categories, `12` products, `60` orders, `77` order_items (`demo-org` untouched: `60` orders).
- **Latest deployed Worker version:** `b1102e24-9d09-4723-8829-59df10c13546` (`describe_schema` `::text[]` fix + `safeErrorSummary` logging).

## Practice questions

Practice: _(write your answers here, e.g. `1 B, 2 C, ...`, before opening the answers in README.md)_

## Reflection

- **What I learned:** _(write in your own words)_
- **What was hard and how I got past it:** _(write in your own words)_
- **What I will learn next on my own:** _(write in your own words)_
