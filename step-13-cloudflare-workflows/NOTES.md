# Step 13 notes: Durable Jobs with Cloudflare Workflows

Live server: https://learn-mcp-step-13.nihalghouri321.workers.dev/mcp
Route: On my own
Hours: in class ___ · at home ___ · total ___

## What I built and how to run it

- Copied Step 12 into `step-13-cloudflare-workflows/` (leaving `step-12-queues/` untouched) with isolated Step 13 resources:
  - Worker: `learn-mcp-step-13` (`https://learn-mcp-step-13.nihalghouri321.workers.dev/mcp`)
  - D1 (auth only): `learn-mcp-step-13-auth` (`92641c6b-239f-4e2b-b000-79e46ab2e735`, migrations `001`–`004` applied locally and remotely)
  - KV (per-company settings cache): `learn-mcp-step-13-settings` (`c2a48e01a8984eb6a39695addd6d2f98`)
  - Neon branch: `step-13` (forked from `step-12`, migration `012_sales_reports.sql` applied)
  - Hyperdrive: `learn-mcp-step-13-neon` (`cedd975ad2fd471ba5b561981c18bc51`, `neondb`, user `stockroom_app`, query caching disabled)
  - Queues:
    - Main: `learn-mcp-step-13-order-imports` (producer, 1 consumer)
    - Dead-letter queue: `learn-mcp-step-13-order-imports-dlq` (1 consumer)
  - Durable Object namespace: `learn-mcp-step-13_UserState` (`use_sqlite: true`)
  - Workflow: `learn-mcp-step-13-generate-sales-report` (`GenerateSalesReportWorkflow`)
- Added migration `db/migrations/012_sales_reports.sql`:
  - `public.sales_reports` (`PRIMARY KEY (org_id, report_id)`) tracking `created_by`, `report_year`, `status`, `current_step`, `total_orders`, `total_revenue`, `summary_json`, `approved_by`, `approved_at`, `published_at`, `failure_reason`, `finished_at`, `updated_at`.
  - `public.sales_report_pages` (`PRIMARY KEY (org_id, report_id, page_index)`) for per-page rollups.
  - Forced RLS on both tables, grants to `stockroom_app`, `TRUNCATE`/`REFERENCES`/`TRIGGER` revoked.
- Added `src/sales-report-workflow.ts` (the `generate_sales_report` Workflow):
  - Steps: `init-report`, `count-year-orders`, `read-orders-page-N` (keyset pages of 50), `compute-totals-and-save-report`, `wait-for-approval` (`step.waitForEvent`, 2-day timeout), `publish-report` (re-checks approver + starter authority), plus `mark-report-timed-out` and `mark-report-failed`.
  - Each step is idempotent (upserts keyed by org/report/page; recomputes totals from committed pages; never overwrites terminal rows).
  - Raw order rows never live in Workflow state; only compact per-page rollups.
- Added `src/sales-report-tools.ts` with three MCP tools:
  - `start_sales_report` (admin/owner, returns run ID immediately)
  - `get_report_status` (tenant-scoped, returns current step + summary when done)
  - `approve_report` (admin/owner only, sends approval event)
- Commands: `npm run dev`, `npm run typecheck`, `npm test`, `npm run build`, `npm run deploy`.

## My decisions

- **Report ID generated as `RPT-<year>-<uuid>`** so it is unique per run and safe to use as a Workflow instance ID.
- **Owning row inserted before Workflow launch** so `get_report_status` can verify company ownership immediately, even before step 1 finishes; the row is marked `failed` if launch throws.
- **Tenant ownership checked in Neon before `workflow.get`** to avoid cross-tenant existence leaks.
- **Approval waits with `step.waitForEvent`** (2 days, inside Workers Free's 3-day state retention), so the run uses no CPU while waiting.
- **Authority re-checked at publish time**: both the approver (still admin/owner) and the report starter (still a member) are re-verified in D1 right before publishing; otherwise the run ends `refused`.
- **Page cap of 200** keeps one run under Workers Free's daily 3,000-step allowance.
- **Approve endpoint does not write `published` directly**; the Workflow's publish step owns that transition, guarded by `status = 'awaiting_approval'`.

## Practice

Practice: 1 C, 2 B, 3 A, 4 D, 5 B, 6 B, 7 A, 8 C, 9 D, 10 C, 11 C, 12 A, 13 D, 14 B, 15 D

## Reflection

- **What I learned:** Durable execution with named, idempotent steps lets long, multi-stage jobs (with waits for human approval) survive crashes and redeploys, and a tool can start one and return a handle instead of blocking.
- **What was hard and how I got past it:** Getting the approval flow right — the event type must match, and authority must be re-checked at publish time, not just at approval time; I handled it by routing the publish transition through the Workflow and guarding it on `awaiting_approval`.
- **What I will learn next on my own:** How MCP Tasks (step 14) standardizes this same long-running pattern on top of the Workflow I just built.
