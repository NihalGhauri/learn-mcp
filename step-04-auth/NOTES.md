# Step 04 notes: Adding Authorization with Better Auth and D1

Live server: https://learn-mcp-step-04.nihalghouri321.workers.dev/mcp
Route: On my own
Hours: in class ___ · at home ___ · total ___
Defence video: <link>

## What I built and how to run it

The notes MCP server from steps 2 and 3 behind OAuth 2.1 with Better Auth (`@better-auth/mcp`, `@better-auth/cimd`, `jwt`, and `organization`) and Cloudflare D1.

- Run checks: `npm run typecheck`
- Run tests: `npm test -- --run`
- Deploy: `npm run deploy`
- Live URL: `https://learn-mcp-step-04.nihalghouri321.workers.dev/mcp`

## My decisions

- Kept `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL` in Worker secrets (and `.dev.vars` locally, git-ignored).
- Used `org:<orgId>:user:<userId>:note:<noteId>` KV key prefixing so every user only accesses their own notes.
- Put only `org_id` in the verified access token and looked up the caller's current role in D1's `member` table on every request.
- Enabled CIMD as preferred client registration with DCR as fallback for compatibility with Claude and ChatGPT.
- Built custom `/sign-in` and `/consent` pages with per-request CSP nonces and no `.innerHTML` interpolation.

## Practice

Practice: 1 B, 2 C, 3 D, 4 A, 5 B, 6 C, 7 A, 8 D, 9 C, 10 A, 11 B, 12 D, 13 C, 14 B, 15 A

## Reflection

- What I learned: I learned that passing note tests doesn't prove sign-in works; OAuth also needs database tables, verified tokens and its own tests.
- What was hard, and how I got past it: The hardest part was that the AI reported work as complete when it wasn't; I learned to ask for raw output, but step 4 is still unfinished.
- What I will learn next on my own: Next, I will learn how Better Auth plugins create tables and how an MCP server verifies a token.
