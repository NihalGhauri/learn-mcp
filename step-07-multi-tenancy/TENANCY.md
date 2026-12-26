# Tenancy Decision Record (`TENANCY.md`) — Step 07

## Context

Stockroom's remote MCP server serves many customer companies (_tenants_) from one Cloudflare Workers deployment: many small distributors on a shared plan, plus large enterprise retailers that require their own isolated database (and optionally their own single sign-on identity provider). A single leak between tenants would end the business.

In Steps 4–6 we established:

- Better Auth + D1 (`AUTH_DB`) for users, sessions, organizations (tenants), roles, and OAuth 2.1 tokens carrying `org_id`.
- Live per-request membership/role lookup in D1 so removals and demotions take effect on the next call.
- Neon Postgres (behind Cloudflare Hyperdrive with query caching **disabled**) with `org_id` in every primary key and foreign key, a least-privilege SQL role (`stockroom_app`, `NOBYPASSRLS`, no DDL, no `TRUNCATE`), and `ENABLE` + `FORCE ROW LEVEL SECURITY` failing closed via `current_setting('app.tenant_id', true)`.

This document chooses the isolation model for Step 07 onward and maps every place the server touches company data to one request-scoped tenant context.

---

## References

- [Neon: Multitenancy](https://neon.com/docs/guides/multitenancy) — shared tables with RLS, schema per tenant, and database/project per tenant with scale-to-zero and branching.
- [PostgreSQL: Row security policies](https://www.postgresql.org/docs/current/ddl-rowsecurity.html) & [Schemas](https://www.postgresql.org/docs/current/ddl-schemas.html).
- _The AI Agent Factory_ (Panaversity):
  - [18.9 How does one connector serve many companies?](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-a-tenant-is/) — definition of tenant and membership; the three connector models (one shared connector, one address per company, one deployment per company).
  - [18.10 Which company is this request for?](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/where-the-tenant-comes-from/) — company comes strictly from the verified token.
  - [18.12 What can still leak after the token is checked?](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-else-carries-the-company/) — keys, caches, logs, and background work must carry the company.
  - [18.14 How does a company come in, change and leave?](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/a-companys-life/) — lifecycle and closing the stale-token gap by checking membership on every request.
  - [19.7 Shared tables, or a database per company?](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/three-ways-to-keep-data-apart/) — pool, bridge, and silo models.
  - [19.9 What if the last call's company is still set?](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/one-company-per-transaction/) — transaction-local `set_config(..., true)`.
  - [19.11 How does each company keep its own rules and data?](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/each-companys-own-rules-and-data/) — per-company settings without per-company forks.
  - [19.12 How do you prove the data stays apart?](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/proving-the-data-stays-apart/) — cross-tenant tests and planted bugs.

---

## 1. Comparison of the three data isolation models

| Criterion                  | Shared schema + RLS (_pool_)                                                                                                                                                                                                                                                                                                                       | Schema per tenant (_bridge_)                                                                                                                                                                                                                                                       | Database or Neon project per tenant (_silo_)                                                                                                                                                                                                                                |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Isolation**              | Logical isolation inside shared tables, enforced by forced PostgreSQL RLS (`USING` + `WITH CHECK` on `current_setting('app.tenant_id', true)`), composite `(org_id, ...)` PKs/FKs, explicit `WHERE org_id = $1`, and a `NOBYPASSRLS` connector role. A missed policy, `BYPASSRLS` role, or unsafe cache/view can still expose other tenants' rows. | Stronger logical separation via one schema per tenant (`tenant_a.orders`, `tenant_b.orders`) routed with `SET LOCAL search_path`. A query bug is less likely to hit another schema, but tenants still share the same Postgres instance, roles, and system catalogs (`pg_catalog`). | Strongest isolation. **Database per tenant** separates tables, catalogs, and credentials behind its own Hyperdrive config. **Neon project per tenant** adds separate compute, storage, billing, region, and restore boundary — eliminating cross-tenant SQL leaks entirely. |
| **Cost**                   | **Lowest.** One Neon database, one Hyperdrive config (one connection pool within the Workers Free limit), ideal for hundreds or thousands of small or mostly idle distributors.                                                                                                                                                                    | **Low–moderate.** One compute and storage footprint, but Postgres system catalog bloat (`pg_class`, `pg_attribute`) and per-schema memory grow linearly with tenant count.                                                                                                         | **Higher per tenant, viable on Neon.** Traditional Postgres makes idle clusters expensive; Neon's scale-to-zero suspends idle computes, though each dedicated tenant still needs its own Hyperdrive config and connection budget (and paid Neon/Cloudflare plans at scale). |
| **Migrations**             | **Simplest.** Run numbered SQL migrations once per environment. Every tenant gets schema changes atomically.                                                                                                                                                                                                                                       | **Moderate–hard.** Must loop migrations across every tenant schema; a failure midway leaves schemas skewed and requires per-schema tracking and rollback logic.                                                                                                                    | **Moderate–hard.** Must run the same numbered migrations across the shared database and every dedicated tenant database via a tenant registry, with per-database status tracking (`schema_migrations` in each DB).                                                          |
| **Noisy neighbours**       | **Weakest.** One heavy query or burst shares CPU, I/O, RAM, and Hyperdrive's connection pool (`origin_connection_limit: 20` on free tier) with every tenant. Mitigate with tight query limits, pagination, indexes, and per-tenant rate limits (Durable Objects in Step 11).                                                                       | **Weak (same as shared).** Separate schemas still share the same Postgres compute, WAL, memory, and connection pool.                                                                                                                                                               | **Strongest (especially Neon project per tenant).** Each enterprise tenant has its own Hyperdrive connection pool and (with a dedicated project) its own autoscaling compute, so one customer's spike cannot slow others down.                                              |
| **Backups & restore**      | **Shared blast radius.** Branch/PITR restores the entire database; restoring a single tenant requires selective row extraction into a temp branch and re-import.                                                                                                                                                                                   | **Per-schema dump/restore is easier** (`pg_dump --schema`), though PITR still rolls back the shared database as a whole.                                                                                                                                                           | **Cleanest.** Independent branch/PITR restore per database or Neon project; offboarding a tenant is deleting one database/project after export.                                                                                                                             |
| **Compliance & residency** | **Weakest for strict enterprise deals.** Hard to satisfy contractual "dedicated database", customer-managed encryption key, or per-tenant regional data residency (GDPR/HIPAA) requirements.                                                                                                                                                       | **Slightly better for audits**, still shares the same region, compute, and cluster-wide backup boundary.                                                                                                                                                                           | **Strongest.** Separate Neon projects can live in distinct cloud regions, carry independent access credentials, support customer-specific retention/deletion guarantees, and cleanly satisfy enterprise security questionnaires.                                            |

### Companion connector layer (Book Lesson 18.9)

Orthogonal to database isolation, the MCP server itself uses **one shared Cloudflare Worker deployment** (`learn-mcp-step-07`) with **one shared connector endpoint** (`/mcp`). Tenant isolation at the connector layer comes from audience-bound OAuth 2.1 tokens carrying `org_id` plus live membership/role verification in D1 on every request — not from forking code per customer. Enterprise clients may additionally link their own OIDC identity provider to their organization via Better Auth's `@better-auth/sso` plugin so staff sign in through their corporate IdP and land directly in the right `org_id`.

---

## 2. Decision

**Use a two-tier hybrid model behind one tenant router:**

1. **Default tier — `shared` (most companies):** Shared 3NF tables in the shared Neon database with `ENABLE` + `FORCE ROW LEVEL SECURITY`, composite `(org_id, ...)` PKs/FKs, least-privilege `stockroom_app` (`NOBYPASSRLS`, no DDL, no `TRUNCATE`), explicit `WHERE org_id = $1`, and one shared Hyperdrive config (`caching.disabled = true`).
2. **Enterprise tier — `dedicated` (paying retailers that require isolation, SLA, or compliance):** A dedicated Neon database (and optionally a dedicated Neon project for regional residency or full compute isolation) reached through its own Hyperdrive config (`caching.disabled = true`), using a dedicated `stockroom_app` role and the exact same numbered migrations + forced RLS as defense in depth.

**Why not schema per tenant?**
Schema per tenant gives the worst trade-off for Stockroom: it adds migration-loop complexity and Postgres catalog bloat while **still** sharing compute, noisy-neighbour risk, backups, and regional boundaries. A dedicated Neon database/project solves enterprise requirements cleanly, and Neon's scale-to-zero makes the silo tier affordable without maintaining separate server forks.

**Invariants across both tiers:**

- Tool code **never** knows whether a company is `shared` or `dedicated`. It passes `ctx: TenantContext` to the tenant router (`forTenant(ctx, fn)`), which chooses the right Hyperdrive binding and always runs `BEGIN` → `SELECT set_config('app.tenant_id', $1, true)` → `fn(client)` → `COMMIT`/`ROLLBACK`.
- Migrations run across **every** tenant database (shared + all dedicated databases in the registry).
- Hyperdrive query caching stays **off** on **every** config (shared and dedicated) so no cached result can cross a tenant boundary.

---

## 3. Complete audit of where this server touches company data

Audited against the current `step-06-neon-production/` implementation that Step 07 copies from:

### 3.1 MCP Tools (8 existing + planned Step 07 tools)

| Surface                                                            | Store / Touchpoint         | Company data accessed                                                                     | How it gets `TenantContext` in Step 07                                                                                                                                      |
| ------------------------------------------------------------------ | -------------------------- | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `check_database` (existing)                                        | Neon via Hyperdrive        | Connection status (`current_database()`, `current_user`, `server_version`)                | Routes through `tenantRouter` for `ctx.tier` so even health checks verify the active tenant's target DB without leaking URLs or credentials.                                |
| `describe_schema` (existing)                                       | Neon via Hyperdrive        | Public 3NF table metadata + `companyRowCounts` scoped to `org_id`                         | Runs inside `forTenant(ctx, ...)` through `tenantRouter`. `org_id` comes only from `ctx.orgId`. `staging.*` remains inaccessible to `stockroom_app`.                        |
| `answer_business_question` (existing)                              | Neon via Hyperdrive        | Aggregated sales rows from `customers`, `categories`, `products`, `orders`, `order_items` | Runs inside `forTenant(ctx, ...)` through `tenantRouter`. All 10 fixed SQL queries filter `org_id = $1` with `ctx.orgId`.                                                   |
| `compare_designs` (existing)                                       | None (returns explanation) | None (`staging.flat_sales` is revoked from `stockroom_app`)                               | Receives `ctx` for consistent `organizationId: ctx.orgId` response; still makes zero `staging.*` queries.                                                                   |
| `list_orders` (existing)                                           | Neon via Hyperdrive        | Company orders, customer names, line totals; opaque keyset cursor                         | Runs inside `forTenant(ctx, ...)` through `tenantRouter`; cursor encodes only `(orderDate, orderId)` (no `orgId`).                                                          |
| `get_sales_summary` (existing)                                     | Neon via Hyperdrive        | Revenue summaries by month, product, or customer                                          | Runs inside `forTenant(ctx, ...)` through `tenantRouter`; reuses `answer_business_question` query builders with `ctx.orgId`.                                                |
| `create_order` (existing)                                          | Neon via Hyperdrive        | Inserts `orders` and `order_items` (copies `products.catalog_price`)                      | Runs inside `forTenant(ctx, ...)` through `tenantRouter` (`manageTransaction: false`); identical `"not found"` errors; rejects caller-supplied `org_id` and `unit_price`.   |
| `list_company_members` (existing)                                  | D1 (`AUTH_DB`)             | Member names, emails, roles for active company (admin/owner only)                         | Uses `ctx.orgId` and live `ctx.role` resolved once per request from D1 (never from token role claim).                                                                       |
| `list_my_companies` _(Step 07 new)_                                | D1 (`AUTH_DB`)             | Companies the signed-in user belongs to + their roles/tiers                               | Scoped strictly to `ctx.userId` from the verified token (never accepts `user_id` input).                                                                                    |
| `get_company_settings` / `update_company_settings` _(Step 07 new)_ | D1 (`AUTH_DB`) + KV cache  | Per-company settings and limits                                                           | Scoped to `ctx.orgId`; `update_company_settings` checks `ctx.role` (`admin`/`owner`); KV key built solely via `tenantKey(ctx, "settings")`.                                 |
| `invite_member` / `remove_member` _(Step 07 new)_                  | D1 (`AUTH_DB`)             | Organization memberships                                                                  | Scoped to `ctx.orgId`; admin/owner only; `remove_member` takes effect on the removed user's **next** `/mcp` call because `resolveTenantContext` re-checks D1 every request. |

### 3.2 MCP Resources and Prompts

> **Invitation email limitation (Step 07):** Better Auth's organization HTTP endpoints expect a signed-in browser session rather than the connector's OAuth token, so `invite_member` and `remove_member` write through Better Auth's database adapter inside the verified tenant context after checking the caller's live admin role. **This server sends no email.** Admins share the returned `/accept-invitation?id=...` URL out-of-band, and the server accepts an invitation **only** for a signed-in user whose **verified email (`emailVerified = true`)** matches the invitation email exactly.

| Surface       | Current status (Step 06)                                                                                   | Step 07 tenant-context plan                                                                                                                                                                                                                                                                                                             |
| ------------- | ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Resources** | **None registered** in `step-06-neon-production/src/index.ts` (KV notes resources were removed in Step 5). | Any resource added in Step 07 or later (e.g. `company://settings`, Step 9+ widgets, Step 10 skills) receives `ctx: TenantContext` from the MCP handler factory, resolves data only for `ctx.orgId`, rejects guessed URIs from other companies with identical `"not found"`, and marks caller-dependent results `cacheScope: "private"`. |
| **Prompts**   | **None registered** in `step-06-neon-production/src/index.ts` (prompts stay in Step 3 per bootcamp rules). | If any prompt is ever added, it is created inside `createMcpServer(ctx)` and never accepts `org_id` or `user_id` arguments.                                                                                                                                                                                                             |

### 3.3 Storage, Auth, Caches, and Bindings

| Store / Binding                                              | Company data stored                                                                                                                                                             | Tenant-context & key plan                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **D1 (`AUTH_DB`)**                                           | `user`, `session`, `account`, `verification`, `jwks`, `organization` (plus Step 07 `tier` / `hyperdriveKey` / settings metadata), `member`, `invitation`, SSO provider mapping. | Auth **middleware (`resolveTenantContext`)** validates the OAuth token (`sub`, `org_id`), then queries `member` for `(ctx.orgId, ctx.userId)` and `organization` for `tier` on **every request**. Removed members or demoted admins are blocked or downgraded immediately. |
| **Neon shared DB (`HYPERDRIVE`)**                            | Business tables for all `shared`-tier tenants.                                                                                                                                  | Accessed **only** via `tenantRouter` → `forTenant(ctx, fn)` (`set_config('app.tenant_id', $1, true)`), `stockroom_app` (`NOBYPASSRLS`), forced RLS, and explicit `WHERE org_id = $1`.                                                                                      |
| **Dedicated Neon DB (`HYPERDRIVE_ENTERPRISE` / router map)** | Business tables for `dedicated`-tier enterprise tenants.                                                                                                                        | Same `forTenant(ctx, fn)` path, separate Hyperdrive config with `caching.disabled = true`, same migrations, forced RLS still enabled as defense in depth.                                                                                                                  |
| **Workers KV (`SETTINGS_KV`, added in Step 07)**             | Cached per-company settings and limits (read-mostly, can tolerate brief staleness).                                                                                             | Every key **must** be built via `tenantKey(ctx, ...parts)` → `org:<orgId>:<part1>:<part2>`. Rejects empty or delimiter-injecting segments (e.g. `:`). Never reads or writes an unprefixed key.                                                                             |

### 3.4 Logs, Error Responses, and HTTP Endpoints

| Surface                                                                  | Risk                                                                                              | Tenant-context & safety plan                                                                                                                                                                                                         |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Tool catch logs (`src/index.ts`)**                                     | Logging raw errors, SQL params, or row contents can leak another tenant's data or DB credentials. | Keep `safeErrorSummary(error)` returning only `{ name, code }`; add structured `requestId` + `orgId` + `tier` tags only where needed (no emails, names, row payloads, or connection strings).                                        |
| **Postgres client errors (`src/db.ts`)**                                 | Dropped connections emit `error` events.                                                          | Error listener logs only fixed prefix + `error.message` — never the connection string or query text.                                                                                                                                 |
| **Not-found error messages**                                             | Distinguishing `"missing"` from `"belongs to another company"` leaks existence (Lesson 19.10).    | Return identical `"not found"` errors across reads, updates, and writes (`create_order`, settings, resources).                                                                                                                       |
| **OAuth endpoints (`/sign-in`, `/consent`, `/api/auth/*`)**              | Cross-org consent spoofing or leaking `localhost`.                                                | `consentReferenceId` and `customAccessTokenClaims` verify `getMemberRole(AUTH_DB, orgId, userId)` in D1 before issuing `org_id`. `BETTER_AUTH_URL` enforced in prod; CSP nonce + `no-store` + `X-Frame-Options: DENY` on HTML pages. |
| **Unauthenticated routes (`/`, `/.well-known/*`, `/mcp` without token)** | Must never expose company data.                                                                   | Return only public server/OAuth metadata or `401` with RFC 9728 `WWW-Authenticate`.                                                                                                                                                  |

### 3.5 Future Surfaces (Helpers created now in Step 07)

No Durable Objects, Queues, Workflows, Tasks, or Events exist yet in Step 06, but Step 07 defines the mandatory helpers every later step imports:

- **`tenantKey(ctx, ...parts)`** → `org:<orgId>:<part...>` (KV keys, cache keys, Step 10 skill keys).
- **`tenantObjectName(ctx, scope?)`** → `org:<orgId>:user:<userId>` or `org:<orgId>:<scope>` (Durable Objects, Step 11+).
- **`TenantEnvelope`** (`{ orgId, userId, requestId }`) → required payload envelope for Queues (Step 12), Workflows (Step 13), Tasks (Step 14), and Events (Step 15). Handlers re-verify current membership and role in D1 right before every consequential action.

---

## 4. Planned `tenant` module interface (for Step 07 Instruction 3 — no code changed yet)

```ts
export type TenantTier = "shared" | "dedicated";

export interface TenantContext {
	orgId: string; // Verified token `org_id` claim only
	userId: string; // Verified token `sub` claim only
	role: string; // Live lookup from D1 `member` table on every request
	tier: TenantTier; // Live lookup from D1 `organization` metadata on every request
	clientId: string;
	requestId: string;
}

export interface TenantEnvelope {
	orgId: string;
	userId: string;
	requestId: string;
}
```

Every `/mcp` request will:

1. Validate the OAuth access token via `requireMcpAuth`.
2. Call `resolveTenantContext(env.AUTH_DB, request, claims)` — re-checking membership, role, and tier in D1 on every request (returning `403` if removed).
3. Construct `createMcpServer(ctx)` once per verified request, passing `ctx` to every tool, resource, and prompt.
4. Route every Neon call through `tenantRouter` → `forTenant(ctx, fn)`.
5. Route every KV access through `tenantKey(ctx, ...parts)`.

---

## 5. Cross-tenant test suite results (`test/tenancy/`)

Run with `npm.cmd run typecheck` (`TYPECHECK_EXIT=0`) and `npm.cmd test` (`vp test`, Vitest v5.1.2 inside the Cloudflare Workers runtime): **9 passed (9) test files, 81 passed (81) tests** (29.06s, `TEST_EXIT=0`).

### 5.1 Tenancy test files (`test/tenancy/`)

| Test file                            | Tests | Result | What it verifies                                                                                                                                                                                                                                             |
| ------------------------------------ | ----- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `test/tenancy/tenant.test.ts`        | 7     | PASS   | `tenantKey`/`tenantObjectName`/`TenantEnvelope` helpers (including delimiter/traversal rejection), live D1 role/tier lookup ignoring spoofed JWT claims, removed member → 403, demoted admin → 403, all 13 tools reject `org_id`/`orgId`/`user_id`/`userId`. |
| `test/tenancy/tenant-router.test.ts` | 5     | PASS   | Routes `shared` → `HYPERDRIVE` and `dedicated` → `HYPERDRIVE_ENTERPRISE`, never falls back from `dedicated` to `shared`, confirms `src/index.ts` never reads `ctx.tier` or Hyperdrive bindings directly, and checks `migrate:tenants` target collection.     |
| `test/tenancy/company-tools.test.ts` | 6     | PASS   | `list_my_companies` scoping, `company_settings` validation/RBAC/upsert with `org_id`, member 403 on `invite_member`/`remove_member`, verified-email-only invitation acceptance (`emailVerified = true` + exact match), and immediate 403 after removal.      |
| `test/tenancy/sso.test.ts`           | 2     | PASS   | Rejects untrusted IdP discovery origins (`discovery_untrusted_origin`), registers an OIDC provider linked to `organizationId` only for its admin (with `defaultRole: "member"`), blocks outsiders, and scopes dual-company users to the token's `org_id`.    |
| `test/tenancy/cross-tenant.test.ts`  | 5     | PASS   | End-to-end attack matrix acting as Company A (`org-shared-a`, `shared`) against Company B (`org-enterprise-b`, `dedicated`) and another shared tenant (`org-shared-c`).                                                                                      |

### 5.2 Attack vectors verified in `test/tenancy/cross-tenant.test.ts`

| Attack vector (Company A → Company B / C)                                                                                 | Expected outcome                                                                                                                                                                       | Result |
| ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Separate database routing (`shared` vs `dedicated`)                                                                       | `org-shared-a` → `HYPERDRIVE`; `org-enterprise-b` → `HYPERDRIVE_ENTERPRISE`.                                                                                                           | PASS   |
| Guessed customer, product, and order IDs (`list_orders`, `create_order`, `get_sales_summary`, `answer_business_question`) | 0 rows for guessed `customer_id`, `OrderValidationError` / `"Product not found"` for B's IDs, JSON of summary/question/order list contains no B or C IDs/names.                        | PASS   |
| Query with `WHERE org_id = ...` removed + unset `app.tenant_id`                                                           | Unset returns 0 rows; missing `WHERE` inside `forTenant` still returns only Company A via RLS; `assertQueryHasOrgIdFilter` (`scripts/check-queries.ts`) throws on the missing `WHERE`. | PASS   |
| Legacy note tools, resource URIs, and prompts                                                                             | Legacy `*_note` tools are absent from `tools/list`; `resources/read` (`note://org-enterprise-b/secret-note`) and `prompts/get` (`summarize_notes`) return errors.                      | PASS   |
| KV keys and delimiter/traversal escapes                                                                                   | `tenantKey` prefixes `org:<orgId>:...` and rejects `:`/`../`; `getCompanySettings` hits B's PKR cache only for B and misses for A; failed update for A leaves B's KV entry intact.     | PASS   |
| Switching to a company user A doesn't belong to                                                                           | Forged token claiming `org_id = orgB` returns 403; `list_my_companies` returns only Company A.                                                                                         | PASS   |
| Cross-org `list_company_members` and `remove_member`                                                                      | `list_company_members` hides B's email and `orgId`; `remove_member` targeting B's email throws 404 and leaves B's membership intact.                                                   | PASS   |
| Access after removal from Company A                                                                                       | Removing `userA2` causes the very next `resolveTenantContext` call with the same token claims to return 403.                                                                           | PASS   |

> **Test environment note:** `test/tenancy/cross-tenant.test.ts` runs offline inside `npm test` using real D1 (`env.AUTH_DB`), an in-memory KV store implementing `SettingsKvLike`, and an in-memory RLS-enforcing Postgres simulator (enforcing transaction-local `set_config('app.tenant_id', $1, true)` and fail-closed reads). Live PostgreSQL RLS (`ENABLE` + `FORCE ROW LEVEL SECURITY`), `stockroom_app` `NOBYPASSRLS`, and revoked `TRUNCATE` were separately verified against Neon branch `step-07` (`neondb` and `stockroom_enterprise`). Existing suites (`test/index.test.ts`: 32, `test/sales-tools.test.ts`: 13, `test/rls-security.test.ts`: 5, `test/role-security.test.ts`: 6) also passed in the same run.
