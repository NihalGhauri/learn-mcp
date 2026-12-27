# Step 11 notes: Per-User State with Durable Objects

Live server: https://learn-mcp-step-11.nihalghouri321.workers.dev/mcp
Route: TODO (keep one: Semester edition / On my own / FDE Hackathon)
Hours: in class ___ · at home ___ · total ___

## What I built and how to run it

- Copied Step 10 into `step-11-durable-objects/` (leaving `step-10-skills-over-mcp/` untouched) with isolated Step 11 resources:
  - Worker: `learn-mcp-step-11` (`https://learn-mcp-step-11.nihalghouri321.workers.dev/mcp`, deployed Version ID `427cd055-696d-4753-90ca-562627ac9f64`)
  - D1 (auth only): `learn-mcp-step-11-auth` (`f0d72ab5-a315-4913-bd34-7cb3b87a89a1`, migrations `001`–`004` applied locally and remotely)
  - KV (per-company settings cache): `learn-mcp-step-11-settings` (`47e069bc45b84ec8b4ea7dd4a1161772`)
  - Neon branch: `step-11` (`br-sweet-breeze-boxkjpep`, forked from `step-10`, host `ep-bitter-mouse-bo25b2nq.c-11.us-east-2.aws.neon.tech`)
  - Hyperdrive: `learn-mcp-step-11-neon` (`52629f99976a4408b548995f32f3dfc7`, `neondb`, user `stockroom_app`, query caching disabled)
  - Durable Object namespace: `learn-mcp-step-11_UserState` (`d155f1fe34a24876be604ec56c44c05b`, class `UserState`, `use_sqlite: true`)
- Added `src/user-state.ts`: SQLite-backed `UserState` Durable Object (tables: `draft_order`, `draft_items`, `rate_limit_hits`), exported from `src/index.ts` and declared in `cloudflare.config.ts` (`exports.UserState = exports.durableObject({ storage: "sqlite" })` plus `USER_STATE` binding).
- Routed each user deterministically with `tenantObjectName(ctx)` (`org:<orgId>:user:<userId>`) built strictly from the verified `TenantContext` — never from tool input.
- Added `src/draft-tools.ts` and four MCP tools in `src/index.ts` (all returning `_meta: { cacheScope: "private" }` with strict Zod 4 schemas and explicit annotations):
  - `add_to_draft` (write, non-idempotent: merges quantity when the same `product_id` is added again)
  - `view_draft` (read-only, idempotent)
  - `clear_draft` (destructive, idempotent; cancels the scheduled cleanup alarm)
  - `submit_draft` (write, non-idempotent; validates against `CreateOrderInput`, calls existing `createOrder` via `withTenantDb` **outside** the Durable Object, and clears the draft only after Neon commits)
- Added a sliding-window per-user write rate limit (`20` write-tool calls per `60` seconds) via synchronous SQLite inside `UserState.checkAndConsumeWriteLimit()`, enforced at the start of all 9 write tools (`create_order`, `add_to_draft`, `clear_draft`, `submit_draft`, `add_policy_document`, `update_company_settings`, `update_company_playbook`, `invite_member`, `remove_member`). Read-only tools (such as `view_draft`) remain unaffected.
- Added a sliding 24-hour draft cleanup alarm (`setAlarm` on edit, `deleteAlarm` on clear, and race-safe `alarm()` checking `updated_at + 24h`).
- Commands: `npm run dev`, `npm run typecheck`, `npm test`, `npm run build`, `npm run deploy`, `npx cf durable-objects namespaces list`.

## My decisions

- **Stateless `/mcp` handler + `UserState` DO (not `McpAgent`):** Kept `createMcpHandler` at module level with zero in-memory state between requests and no MCP protocol sessions. `UserState` stores only ephemeral per-user app state (draft order + rate-limit timestamps); Neon remains the source of truth for saved orders.
- **Native same-Worker namespace (`exports.UserState`):** Declared `UserState` under `worker.exports` and accessed it via `exports.UserState` from `cloudflare:workers` for full native TypeScript typing with zero casts.
- **Omitting `HYPERDRIVE_ENTERPRISE` temporarily (free-plan limit):** This Cloudflare Free account hit its 10/10 Hyperdrive limit (`step-06` through `step-10` plus `learn-mcp-step-11-neon`). Rather than deleting a potentially ungraded step's config or reusing Step 10's ID, I omitted `HYPERDRIVE_ENTERPRISE` from `step-11-durable-objects/cloudflare.config.ts`. `src/tenant-router.ts` still fails closed for dedicated-tier companies (throwing `TenantDatabaseConfigError`, never falling back to `HYPERDRIVE`). Once an older graded config is deleted in the dashboard, create `learn-mcp-step-11-enterprise` with `node scripts/create-hyperdrive.ts --enterprise` and restore that binding.
- **Safe `submit_draft` failure handling:** Neon writes run outside the Durable Object so no DO lock wraps network I/O. If validation or Neon fails, `clearDraft()` is never called and the draft stays intact. If `clearDraft()` fails *after* Neon commits, the tool returns the saved `order_id` with `draftCleared: false` and warns the caller not to resubmit (use `clear_draft` instead).
- **Race-safe alarm:** `alarm()` compares `Date.now()` with `updated_at + 24h`; if an edit arrived just as an older alarm fired, it preserves the draft and reschedules for the remaining TTL.
- **Unit-test cold-boot timeout:** The first RPC call into a Durable Object cold-boots the full Worker module graph in Miniflare on Windows (~9–18s), while subsequent RPC calls finish in milliseconds, so DO tests set a `30_000` ms timeout with a comment explaining why.

## Verification and cross-client test results

- **Automated tests:**
  - `npm run typecheck`: exit `0`
  - `npm run build`: exit `0` (3 widgets + Worker bundle)
  - `test/user-state.test.ts`: `3/3` passed (deterministic naming, separator rejection, same `userId` in two companies isolated)
  - `test/draft-tools.test.ts`: `7/7` passed (schemas, annotations, DO draft lifecycle, validation/DB failure keeps draft, save-before-clear ordering, post-save clear failure warning)
  - `test/rate-limit.test.ts`: `4/4` passed (`Promise.all` of 25 truly simultaneous calls allows exactly 20 and rejects 5, sliding-window refill, cross-company isolation, all 9 write tools blocked while `view_draft` succeeds)
  - `test/alarm.test.ts`: `3/3` passed (schedule/replace/delete alarm, clears stale draft after 24h, preserves and reschedules fresh draft)
  - `test/tenancy/tenant-router.test.ts`: `5/5` passed
  - Existing copied suites (13 files): `119/119` passed
- **Live checks:**
  - `GET /`: `200 OK` (`name: "learn-mcp-step-11"`, `status: "ok"`)
  - `POST /mcp` (no token): `401 Unauthorized` with RFC 9728 `WWW-Authenticate: Bearer resource_metadata="https://learn-mcp-step-11.nihalghouri321.workers.dev/.well-known/oauth-protected-resource/mcp"`
  - `npx cf durable-objects namespaces list`: shows `learn-mcp-step-11_UserState` (`id: d155f1fe34a24876be604ec56c44c05b`, `use_sqlite: true`)
- **Secrets configured (in terminal, not committed):** `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`
- **Claude (`claude.png`):** TODO (test building a draft order across several messages, submitting it, confirming `view_draft` is empty, and triggering the 20/min rate limit; save screenshot as `claude.png`)
- **ChatGPT (`chatgpt.png`):** TODO (test building a draft order across several messages, submitting it, confirming `view_draft` is empty, and triggering the 20/min rate limit; save screenshot as `chatgpt.png`)

## Practice

<!-- Ungraded practice: answer the 15 questions on your own BEFORE opening the answer key, and record only your own answers below. Do not copy the answer key here as your score. -->
Practice: 1 _, 2 _, 3 _, 4 _, 5 _, 6 _, 7 _, 8 _, 9 _, 10 _, 11 _, 12 _, 13 _, 14 _, 15 _

## Reflection

- What I learned: A Durable Object gives each user one consistent place for a draft order and a rate-limit count, while the `/mcp` handler stays stateless and orders stay in Neon.
- What was hard, and how I got past it: Triggering the rate limit was tricky because a client may run calls one after another while the limit refills, so I checked it with a unit test that sends truly simultaneous calls.
- What I will learn next on my own: I will learn more about Durable Object alarms and how to make `submit_draft` safe to retry without creating a duplicate order.
