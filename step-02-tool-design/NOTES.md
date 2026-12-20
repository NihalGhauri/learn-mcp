https://learn-mcp-step-02.nihalghouri321.workers.dev/mcp

# Step 02 notes: Designing Good Tools

## How to run

From `step-02-tool-design/`:

```powershell
npm.cmd install
npm.cmd run dev
```

`npm.cmd run dev` runs `cf dev`; the local endpoint is `http://localhost:8787/mcp` by default. If port 8787 is already in use, pass another port with `npm.cmd run dev -- --port 8788` and use `http://localhost:8788/mcp`.

No secrets are needed for this step, so there is no `.dev.vars` file. `.gitignore` ignores `.dev.vars` and keeps `.dev.vars.example`; if a later step needs local secrets, commit only `.dev.vars.example` with placeholder values, never real secrets.

## How to test

Start the dev server, then run MCP Inspector in a second terminal:

```powershell
npx.cmd @modelcontextprotocol/inspector
```

In the browser UI, choose **Streamable HTTP**, connect to `http://localhost:8787/mcp` (or your chosen port), and use the **Tools** tab. The CLI works too:

```powershell
npx.cmd @modelcontextprotocol/inspector --cli --server-url http://localhost:8787/mcp --transport http --method tools/list
```

Five realistic prompts to try in Claude and ChatGPT (they do not name any tool):

1. "Note that Ali at Karachi Foods called — he wants our price list by Friday. Put it under sales." → `create_note`
2. "What account notes do we have right now? Show me the newest ones." → `list_notes`
3. "Show me any support notes we have." → `list_notes` filtered by category
4. "Read me the full text of the note about Ali at Karachi Foods — I need the details, not just the preview." → `get_note`
5. "The note about Ali's price list is out of date now — remove it for me." → `delete_note`

**Not-found test.** Call `get_note` with a valid but unknown UUID, such as `00000000-0000-4000-8000-000000000000`. It returns `isError: true` with a recoverable message: `Note 00000000-0000-4000-8000-000000000000 was not found. Use list_notes to find valid note IDs.`

**`list_notes` regression test.** Run:

```powershell
npm.cmd test
npm.cmd run typecheck
npm.cmd run check
```

`npm.cmd test` includes "lists notes newest first and filters by category", which seeds notes in `general` and `support`, checks that `list_notes` returns all of them newest first, checks `list_notes(category="support")` and `list_notes(category="general")`, then deletes them. The other tests cover tool listing and annotations, the create/list/get/delete flow, missing-note and invalid-input errors, and 20 concurrent creates. `npm.cmd run typecheck` runs `cf workers types && tsc`; `npm.cmd run check` adds lint and formatting checks.

## How to deploy

Create the KV namespace (once per account/step):

```powershell
npx.cmd cf kv namespaces create --title learn-mcp-step-02-notes
```

Copy the namespace `id` from the output into `cloudflare.config.ts` as the `NOTES` binding:

```ts
NOTES: bindings.kv({ id: "<namespace-id>" }),
```

Then deploy from `step-02-tool-design/`:

```powershell
npx.cmd cf deploy
```

The Worker is named `learn-mcp-step-02` and is published at the live URL on line 1. In Claude and ChatGPT, add that exact URL (with `/mcp`) as a remote MCP server. The deliberately bad `notes` tool in `src/bad-design.ts` is not registered and does not appear on the server.

## Known behavior

- `list_notes` can lag by up to about a minute after `create_note` because Workers KV is eventually consistent. The empty-state message tells the model to retry `list_notes` shortly or call `get_note` with the note's ID.
- `list_notes` reads every note's value before filtering by category and applying the limit. Each KV `list()` page and each `get()` counts as a subrequest; Cloudflare's Workers limits page (checked 21 December 2026) lists 50 subrequests per invocation on Workers Free and 10,000 on Workers Paid (up to 10M), and 6 simultaneous outgoing connections per request. A large number of notes would need an index or a database (steps 5 and 11).
- Vitest uses the local KV emulation, which is not eventually consistent, so the propagation lag cannot be tested locally.

## Practice

Practice:

## Reflection

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
