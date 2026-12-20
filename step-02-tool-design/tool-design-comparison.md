# Bad vs good tool design: `notes` vs `create_note`

The bad tool is in `src/bad-design.ts` as `notes`. It is exported for study only and is **not** registered by the deployed server; the server exposes only the four good tools (`list_notes`, `get_note`, `create_note`, `delete_note`).

|              | Bad: `notes`                                                    | Good: `create_note`                                                                                        |
| ------------ | --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Name         | `notes` — could mean list, read, create or delete               | `create_note` — says exactly what it does                                                                  |
| Description  | none                                                            | "Create and save a new note in the notes store. Use when the user asks to add, save or write down a note." |
| Input schema | all fields optional, no length limits, `category` is any string | `title` required 1–120 chars, `content` required 1–4000 chars, `category` enum defaulting to `"general"`   |
| Output       | text `"ok"` only, no output schema                              | typed `structuredContent` with the saved note, plus a short text summary                                   |
| Errors       | accepts empty notes and arbitrary categories                    | rejects bad input before the handler with a clear validation message                                       |
| Annotations  | none (host assumes the worst case)                              | `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`, `openWorldHint: false`           |

## Why the good version gets called correctly more often

**The name is the first search key.** Clients such as claude.ai load tools on demand by searching names and the start of descriptions for words from the user's request. "Save a note that Ali at Karachi Foods wants a price list on Friday" contains "save" and "note". `create_note` and its description match those words immediately. `notes` is ambiguous: the model cannot tell whether it lists, reads, creates or deletes, and without a description it has nothing else to go on.

**The description is the contract.** `create_note` says what it does and when to use it ("add, save or write down a note"), so the model can tell it apart from `list_notes` (see or find notes), `get_note` (read a specific note) and `delete_note` (remove a note). The bad tool has no description, so the model guesses from the name and the schema alone.

**The schema is a guardrail.** The good schema requires `title` and `content` and limits them to sensible lengths, and it makes `category` an enum so the model picks from `general`, `sales`, `support` or `follow-up`. If the model sends an empty title or `"urgent"`, the SDK rejects the call before the handler runs and returns a message naming the allowed values, which the model can fix on the next call. The bad schema marks everything optional and lets `category` be any string, so a vague call still "succeeds" — and silently saves an empty note with a category that `list_notes` filters will never match. A wrong call that fails loudly is easier to recover from than one that succeeds with bad data.

**The result confirms what happened.** The good tool returns the saved note (including its new ID) in structured content plus a readable summary. The model can tell the user what was saved and pass the ID to `get_note` or `delete_note` later. `"ok"` gives the model nothing to confirm or reuse.

**The annotations guide the host.** `create_note` is marked as a write (`readOnlyHint: false`) and not destructive, so Claude and ChatGPT can allow it under normal write permissions without treating it like a read or a delete. With no annotations, hosts default to the cautious interpretation and may ask for confirmation more often, or route the call differently.
