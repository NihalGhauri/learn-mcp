# Step 10 notes: Skills over MCP

Live server: https://learn-mcp-step-10.nihalghouri321.workers.dev/mcp
Route: TODO (keep one: Semester edition / On my own / FDE Hackathon)
Hours: in class ___ · at home ___ · total ___
Defence video: TODO (add your recorded link before submitting)

## What I built and how to run it

- Copied step 09 into `step-10-skills-over-mcp/` with isolated step-10 resources:
  - D1: `learn-mcp-step-10-auth` (`eebd9456-c062-41de-8769-da4a6bb938a0`)
  - KV: `learn-mcp-step-10-settings` (`ec7613767bed466cb57f4026a20849c5`)
  - Neon branch: `step-10` (`br-damp-snow-bowd5aap`, host `ep-autumn-bar-bofvr0lo.c-11.us-east-2.aws.neon.tech`)
  - Hyperdrive: `learn-mcp-step-10-neon` (`db7115feaefb4bb6a981c80d8607688d`), `learn-mcp-step-10-enterprise` (`9a6fc5ec771e4fe9a860533d6989ca77`) — both with query caching disabled
- Shared skill `skills/monthly-sales-review/SKILL.md` (`version: "1.1.0"`) and per-company `company-playbook` skill served via `@modelcontextprotocol/server/ext/skills` (`SkillsExtension`, `cacheScope: "private"`, `ttlMs: 0`, `strict: true`).
- Admin-only `update_company_playbook` tool backed by `public.company_playbooks` (`db/migrations/010_company_playbook.sql`) with forced RLS and JSON-escaped plain-data rendering.
- Fixed `buildMonthlyRevenueQuery` so a limited `group_by: "month"` call keeps the newest `N` months and returns them ascending.
- Commands: `npm run build:widgets`, `npm run typecheck`, `npm test`, `npm run deploy`.

## My decisions

TODO (add your own design notes and decisions)

## Cross-client test results

- **Claude (`claude.png`):** TODO (record skill approval / usage result or client support status from https://modelcontextprotocol.io/extensions/client-matrix)
- **ChatGPT (`chatgpt.png`):** TODO (record skill approval / usage result or client support status from https://modelcontextprotocol.io/extensions/client-matrix)
- **MCP Inspector (`skills/list`, `skills/get`, `resources/read`, `cacheScope`):** TODO (record results for Company A and Company B)

## Practice

<!-- Answer the 15 questions on your own first before recording your answers here (do not copy the answer key). -->
Practice: 1 _, 2 _, 3 _, 4 _, 5 _, 6 _, 7 _, 8 _, 9 _, 10 _, 11 _, 12 _, 13 _, 14 _, 15 _

## Reflection

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on your own:
