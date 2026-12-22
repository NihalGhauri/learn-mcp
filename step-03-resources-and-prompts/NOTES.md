https://learn-mcp-step-03.nihalghouri321.workers.dev/mcp

# Step 03 notes: Resources and Prompts: The Other Two MCP Primitives

## Why MCP prompts are rarely used, and how skills differ

MCP prompts are still part of the specification and are not deprecated, but few clients or servers use them in practice. Prompts are user-controlled: a person has to pick one from a host-provided menu or slash command and supply its arguments. Hosts vary in whether and how they show that UI, many servers only need tools, and prompt templates are a poor fit for procedures that change often or should be loaded only when the model needs them. Prompts take string-only arguments and return message templates rather than doing any work themselves. In this step `summarize_notes` is kept small: `prompts/get` returns a message telling the model to use the notes tools and `note://{id}` resources, and the model does the summarising in the chat.

A skill served over MCP (step 10) is different:

- **Who picks it:** a prompt is picked by the user from a menu. A skill is available to the model and can be loaded by the model itself when the task calls for it.
- **When it loads:** a prompt is chosen at the start of a turn and becomes a message in the conversation. A skill can be loaded on demand mid-task, only when the model recognises that it needs those instructions, so its content does not sit in the conversation when it is irrelevant.
- **Why it works better across clients:** a skill travels as server-provided data that the model reads through the standard MCP resource path (`resources/read`); hosts do not need a special slash-command menu for it. Prompt discovery depends on the host exposing `prompts/list` and `prompts/get` in its UI, so the experience varies from client to client.

## Review: tool, resource or prompt?

The three primitives differ in who chooses them and whether they can change anything: tools are chosen by the model and may have side effects, resources are read-only data chosen by the app or user, and prompts are message templates chosen by the user. Reviewing the whole server against that split:

| Feature | Primitive | Why it belongs there | Should it move? |
| --- | --- | --- | --- |
| `list_notes` | Tool | The model decides when it needs to find, filter by category, or page through notes. The category and limit arguments are chosen during the conversation, and `list_notes` returns short previews so the model can decide what to read next. A resource list cannot be filtered or sorted by the model. | No. It is also the fallback for clients that do not show resources. |
| `get_note` | Tool | The model calls it to read one specific note by ID, including its full text and structured data. The note is still data, but this is the model-driven route to it. | No, even though it overlaps with `note://{id}`. Clients differ in whether the model can read a resource on its own, so keeping `get_note` makes the same note available everywhere. `note://{id}` is the canonical attachable resource; `get_note` is the portable tool fallback. |
| `create_note` | Tool | Creating a note is a write with a side effect, so it cannot be a read-only resource or a message-only prompt. The model chooses when to save a note and supplies the content. | No. It must stay a tool. |
| `delete_note` | Tool | Deleting is a destructive write, so it must be a tool, with `destructiveHint` set so the host can warn or confirm. | No. It must stay a tool. |
| `note://{id}` (resource template, `resources/list`, `resources/read`) | Resource | A note is read-only content at a stable URI that a user or host can attach to a chat. The template also lets a client read a note by ID without listing every note first. Reading it has no side effects. | No. This is the natural primitive for notes as reference data. |
| `notifications/resources/list_changed` | Resource notification | Not a separate primitive: it is part of the resource lifecycle, telling an open `subscriptions/listen` stream that the resource list changed after a successful create or delete. | No. It supports resources and only fires after a real change. |
| `summarize_notes` (optional `tag`) | Prompt | A user starts this repeatable task from a menu or slash command and may supply a tag. `prompts/get` returns a message template that tells the model to use the notes tools and resources; the server does no summarising itself and changes nothing. | Yes. In step 10 this is better as a skill served over MCP: the model can load the procedure when the task needs it, instead of relying on the user finding a prompt in each host's UI. Keep the prompt for step 03 as a small example of the primitive. |

**What should move, and what should not.** The only clear move is `summarize_notes` from a prompt to a skill over MCP in step 10, because reusable procedures work better when the model can load them on demand and prompts are inconsistently surfaced across clients. Nothing else should change primitive: writes stay tools, and notes stay resources with tools as the model-controlled and cross-client route. Do not delete `get_note` just to avoid overlap with `note://{id}`; the overlap is deliberate while client support for resources is uneven.

**One non-primitive improvement to watch.** `resources/list` currently reads every note from KV to build its previews, and returns them all in one list. That is fine for a small notes store, but with many notes it makes the list slow and can hit Workers KV limits. If the store grows, paginate or limit the resource list and rely more on the `note://{id}` template, while keeping `list_notes` as the model's search and filtering route. That changes how resources are listed, not which primitive they are.

## Practice

Practice: 1 D, 2 A, 3 B, 4 C, 5 D, 6 A, 7 B, 8 C, 9 D, 10 B, 11 C, 12 B, 13 A, 14 D, 15 A

## Reflection

- What I learned: the model chooses tools, the app or user attaches resources, and the user picks prompts.
- What was hard, and how I got past it: telling a resource from a read-only tool; asking who should decide when the data is used helped.
- What I will learn next on my own: how to serve reusable procedures as skills over MCP.
