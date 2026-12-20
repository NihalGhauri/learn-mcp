# Step 01 notes: Hello World: A Minimal Remote MCP Server on Cloudflare

Live server: https://learn-mcp-step-01.nihalghouri321.workers.dev/mcp
Route: <Semester edition / On my own / FDE Hackathon — keep one>
Hours: in class ___ · at home ___ · total ___

## What I built and how to run it

A minimal remote MCP server on Cloudflare Workers, served at `/mcp` with Cloudflare's stateless `createMcpHandler` (`agents/mcp/server`) and MCP SDK v2 (`@modelcontextprotocol/server`). It has two tools:

- `greet` takes a required `name` string and returns a friendly greeting.
- `get_time` takes an optional IANA `timezone` (defaults to UTC) and returns the current time.

The handler is created once at module level, and its factory builds a fresh `McpServer` and registers the tools on every request, so no request data is kept in module scope.

From `step-01-hello-world/` (commands shown with `.cmd` for Windows PowerShell):

```powershell
npm.cmd install
npm.cmd run dev -- --port 8787
```

The local endpoint is `http://localhost:8787/mcp`. To inspect it, run `npx.cmd @modelcontextprotocol/inspector` in a second terminal, choose **Streamable HTTP**, and connect to `http://localhost:8787/mcp`.

## Test

```powershell
npm.cmd test
npm.cmd run typecheck
npm.cmd run check
```

`npm.cmd test` runs Vitest in the Workers runtime with `@cloudflare/vitest-plugin`. The tests check `tools/list` and `greet`, then send 20 concurrent `greet` calls with different names and confirm each response carries its own name. `npm.cmd run typecheck` runs `cf workers types && tsc`, and `npm.cmd run check` adds lint and formatting checks.

## Deploy

```powershell
npx.cmd cf auth login
npx.cmd cf deploy
```

Sign in once through the browser, then deploy. The Worker is named `learn-mcp-step-01` in `cloudflare.config.ts` and is published at the live URL at the top of this file. In clients, add that exact URL (with `/mcp`) as a remote MCP server: in Claude under **Customize → Connectors**, and in ChatGPT as a custom MCP server.

## My decisions

<Write in your own words: choices you made, including anything Claude proposed that you changed, refused or fixed, and why.>

## Practice

Practice: <your answers, written before you opened the key; for example: 1 B, 2 D, 3 A, ...>

## Reflection

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
