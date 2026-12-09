# Step 02 notes: Designing good tools

**Live MCP URL:** https://learn-mcp-step-02.bad-mcp.workers.dev/mcp

## Connected clients

Both were tested with the same sentence, which names no tool: "Jot this down: I called Ali at Karachi Foods today and he wants our price list by Friday."

- **Claude:** picked `create_note` ("Save an account note") with account Karachi Foods and kind `call`. The screenshot `claude.png` shows the request and response.
- **ChatGPT:** started with `@learn-mcp-step-02-notes` (which chooses the connector, not the tool) and saved the note. ChatGPT's view doesn't show the tool name, so `chatgpt.png` shows its summary card. `list_notes` on the live server confirms it was a `create_note` call: the note "Price list requested by Friday" (Karachi Foods, `call`) was created at 2026-12-09T09:25:46Z.

## Bad tool versus good tool

`src/tools/bad-create-note.ts` is a deliberately bad copy of `create_note`. It is not registered on the server; it exists only for this comparison.

| | Bad: `save` | Good: `create_note` |
|---|---|---|
| Name | `save`: no noun, could mean anything | `create_note`: a verb and the thing it makes |
| Title and description | None | Says what it saves (a note about a customer account), gives an example, says when to use it and that it never changes an existing note |
| Input | `data: any`: one field, any shape, no limits | `account` (1 to 80 chars), `title` (1 to 100), `body` (1 to 2000), all required; `kind` is an enum with default `other`; every field has a description |
| Bad input | Accepted and squashed into text | Rejected with a message that says how to fix it, e.g. `kind: must be one of call, meeting, email, follow_up, other` |
| Output | `"ok"` | The saved note with its new `id`, as text and as `structuredContent` with an `outputSchema` |
| Annotations | None, so hosts assume it may be destructive and may reach the outside world | `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`, `openWorldHint: false` |

### Why the good version gets called correctly more often

1. **It gets found.** The model only sees a tool's name, description and schema, never the code. Clients like claude.ai search a connector's tools for the user's words. "Note that Ali at Karachi Foods wants a price list" matches `create_note` and its description ("note", "customer", "account"). It doesn't match `save`, so that tool may never be shown to the model at all.
2. **It doesn't get confused with other tools.** With no description, `save` could be picked for "save this file" or "save my settings". The good description says exactly what the tool is for.
3. **The arguments come out right.** `data: any` leaves the model to invent a shape. Sometimes it sends a string, sometimes `{ customer, note }`, so the account is lost and `list_notes` for "Karachi Foods" never finds the note. Required, described fields with limits tell the model exactly what to send. When it still gets something wrong, the error says how to fix it, so the retry works.
4. **The next call works.** `save` returns `"ok"` with no id, so the model can't read or delete what it just made. `create_note` returns the id, which `get_note` and `delete_note` need.
5. **The host handles it safely.** With no annotations, a host has to treat `save` as possibly destructive and may ask for confirmation on every call. `create_note`'s hints let Claude and ChatGPT treat it as an ordinary write, and keep the strong warning for `delete_note`.

## Practice

Practice: 1 C, 2 A, 3 B, 4 D, 5 A or D, 6 B, 7 A, 8 C, 9 C, 10 A or D

## Reflection

**Learned:** I learned how to create memory in cloudflare

**Hard:** Understanding how Workers KV work

**Next on my own:** I am thinking of building a similar MCP server for my e-commerce store's sales and following well written prompts and building something alone is a different challenge
