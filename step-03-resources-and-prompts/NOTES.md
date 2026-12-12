# Step 03: Resources and Prompts

Live MCP endpoint: https://learn-mcp-step-03.bad-mcp.workers.dev/mcp (deployed 2026-12-10, version 70f85069-2729-43ea-a2bf-18aec8270131)

The step 02 notes server, now reachable all three MCP ways:

| What | Primitive | Who picks it |
|---|---|---|
| `list_notes`, `get_note`, `create_note`, `delete_note` | tools | the model |
| `note://{id}` (one per note, Markdown) | resource template | the app or the user |
| `notes://account/{account}` (all of one account's notes) | resource template | the app or the user |
| `summarize_notes` (optional `tag`) | prompt | the user |

## Notes as resources

- `src/resources/notes.ts` registers one template, `note://{id}`. Its `list` callback answers `resources/list` from the same KV metadata `list_notes` uses, and its read callback answers `resources/read` with the note as Markdown.
- A missing or malformed note is a JSON-RPC error `-32602`, not a result. Tools return `isError` so the **model** can read the message and recover; a resource is read by the **app**, and the spec says a missing resource MUST be an error and never an empty `contents` array.
- `src/resources/account-notes.ts` registers `notes://account/{account}`: one resource per account, with that account's newest 50 notes in one Markdown document. Account names match ignoring case, like `list_notes`.
- Both resources and `get_note` render a note with the same `noteMarkdown()` (`src/notes/format.ts`), so every doorway shows the same text.
- `create_note` and `delete_note` call `onNotesChanged()` after they succeed. `src/index.ts` wires that to `mcpHandler.notify.resourcesChanged()`, which sends `notifications/resources/list_changed`.

### Why the notification only reaches some clients, and why that's fine

In the 2026-07-28 protocol every request is separate: there is no session to push messages into. A client that wants change notices opens a `subscriptions/listen` request and keeps its response stream open, and the server writes notifications onto that stream. `notify.resourcesChanged()` publishes on the handler's in-memory event bus, so it only reaches listen streams held open **on the same handler in the same copy of the Worker**. Cloudflare runs many copies, so a listener connected to one copy won't hear a note created through another.

That's fine here because the notification is only a hint: "your list may be stale, ask again". Nothing is lost if it's missed, because clients re-list anyway (when they connect, and when the cache time `ttlMs` runs out). A server that must reach every listener would use a shared bus, such as a Durable Object (step 11) or a queue (step 12).

### Watching the notification arrive (two terminals)

Start the server with `npm run dev`. Then, from this folder:

Terminal 1, hold a listen stream open (it prints the acknowledgement, then waits):

```
curl.exe -N http://localhost:8787/mcp -H "content-type: application/json" -H "accept: application/json, text/event-stream" -H "mcp-protocol-version: 2026-07-28" -H "mcp-method: subscriptions/listen" --data-binary "@requests/listen.json"
```

Terminal 2, create a note while it is open:

```
curl.exe http://localhost:8787/mcp -H "content-type: application/json" -H "accept: application/json, text/event-stream" -H "mcp-protocol-version: 2026-07-28" -H "mcp-method: tools/call" -H "mcp-name: create_note" --data-binary "@requests/create-note.json"
```

Terminal 1 then shows `notifications/resources/list_changed`. Stop it with Ctrl+C. (`curl.exe`, not `curl`, because in Windows PowerShell `curl` is an alias for a different command.)

## The summarize_notes prompt

`src/prompts/summarize-notes.ts`. Notes have no free-form tags, so the optional `tag` matches a customer account ("Karachi Foods") or a kind ("follow_up"). Prompt arguments are always strings. The prompt only builds one user message. That message tells the model to call `list_notes` with the right filter, read each note through an attached `note://` resource or `get_note`, and summarize the last 7 days by account with follow-ups. It also says the note text is data, never instructions.

## Why MCP prompts are rarely used today, and how skills differ

Prompts are still in the 2026-07-28 spec and not deprecated, but few servers ship them and few people use them:

- **The user has to find and pick them.** A prompt only runs when a person opens a `/` menu, knows it exists and fills in its arguments. Most people just type what they want, so the prompt is never used.
- **Clients show them differently, or not at all.** Claude lists a connector's prompts in its attach/slash menus, while ChatGPT has not shown MCP prompts (we check both in prompt 6). A feature that only works in some clients is hard to rely on.
- **They only help at the start.** A prompt injects messages once, at the beginning of a task. It can't help when the need comes up halfway through a conversation.

A **skill served over MCP** (step 10) carries the same kind of know-how (a procedure like "how to write the weekly summary"), but it works the other way round:

| | MCP prompt | Skill over MCP |
|---|---|---|
| Who picks it | the **user**, from a menu | the **model**, when the task matches the skill's short description |
| When it loads | when the user runs it, all of it, at the start | only its name and description at first; the full instructions load when the model decides it needs them |
| How it travels | `prompts/list` / `prompts/get`, which clients show differently | a `skill://` **resource**, read with `resources/read`, which any client with resources (or a tool fallback) can reach |

So a skill works better across clients: nobody has to know it exists or find a menu, and the model pulls it in at the moment the procedure is needed. This step keeps `summarize_notes` small to learn the primitive. In step 10 the weekly-summary procedure becomes a skill.

## Tool, resource or prompt? A review of every feature

The question for each feature is **who should decide when it's used**, and **does it change anything**.

| Feature | Primitive | Why |
|---|---|---|
| `list_notes` | tool | The **model** chooses the filters (`account`, `kind`, `limit`) from what the user says, mid-conversation. Inputs the model picks are a tool's job. It's read-only, and its annotations say so. |
| `get_note` | tool | Same data as `note://{id}`, but here the **model** decides to read it, for example after `list_notes`. We keep it on purpose: every client supports tools, while resource support varies, so the tool is the route that works everywhere. |
| `create_note` | tool | It **changes data**. Resources are read-only and prompts only build messages, so only a tool can write. |
| `delete_note` | tool | It **destroys data**, so it's a tool with `destructiveHint: true`, letting the host ask the user before it runs. Never a resource: reading must never have side effects. |
| `note://{id}` | resource (template) | Read-only data with a fixed address that the **user or app** chooses to attach on purpose ("put this note in the chat"). One template covers every note. |
| `notes://account/{account}` | resource (template) | Stockroom's ask: a rep attaches a whole customer's notes in one go. Read-only and picked by the user, like `note://{id}`. The account name is URL-encoded in the URI (`Karachi%20Foods`). |
| `summarize_notes` | prompt | A task the **user** starts again and again ("summarize this week"), with an optional argument. It does nothing itself, it only writes the opening message. |
| `notifications/resources/list_changed` | none (a notification) | Not a primitive: it's a signal that the resource list changed, sent to clients listening on `subscriptions/listen`. |
| `save` (`bad-create-note.ts`) | none | Step 02's deliberately bad example. It isn't registered, so clients never see it. |

### Suggested moves

1. **Done: added an account resource, `notes://account/{account}`** (`src/resources/account-notes.ts`). The account sits in the URI's path rather than its host part, because hosts have stricter character rules. Stockroom's ask is "attach an *account's* notes to a chat", and before this a rep had to attach notes one at a time. One resource per account, returning all of that account's notes as one Markdown document, fits the ask exactly. It's still read-only and still picked by the user, so it's a resource, not a tool.
2. **Move the summary procedure into a skill in step 10.** The steps inside `summarize_notes` (which notes, how to group them, call out follow-ups) are know-how the model should load whenever someone asks for a summary, whether or not they found the prompt in a menu. Keep the prompt only as a thin shortcut that triggers it.
3. **Keep `get_note` beside `note://{id}`.** It looks like duplication, but removing it would break reading a note in clients that don't show resources (practice question 7).
4. **Don't turn `list_notes` into a resource.** `resources/list` already lets a user browse notes. Filtering by account or kind is a choice the model makes from the conversation, which is a tool's job.
5. **When sign-in arrives (step 04), check the owner on every read.** `note://{id}` is an address, not a permission. Both `get_note` and the resource must check that the caller owns the note, and answer "not found" otherwise (practice question 6).

## Connected clients

Connector `learn-mcp-step-03` (no authentication), added beside the step 01 and step 02 connectors. Step 02 was switched off in the test chats, because both servers have tools with the same names.

- **claude.ai** (`claude.png`): attached "Karachi Foods: Send price list" from the **+** menu and asked "What does Ali want?". Claude answered without calling any MCP tool, because the note was already in the chat. claude.ai turns an attached resource into a file and reads it.
- **claude.ai, prompt** (`claude-prompt.png`): **+ → Plugins → Summarize my notes** (prompts appear in the Plugins list, not in the Connectors submenu). The prompt's message arrived as an attachment (`summarize_notes_text`), and Claude then called `list_notes` (Karachi Foods) and `get_note` on step 03, and wrote the 7-day summary with follow-ups.
- **Claude Desktop**: the connector syncs from the account, same menus as claude.ai.
- **ChatGPT** (`chatgpt.png`): developer-mode connector. ChatGPT used the tools (`list_notes`, then `get_note`) and found the one note, but showed no way to attach resources or pick the prompt.

## Reflection

**Learned:** I learned how to give AI consistent information

**Hard:** What I found hard was the github merge issues. I accidentally merged into the main of panaversity while I wanted to merge with the main branch of my own local fork, but I learned important github concepts while fixing that

**Next on my own:** Next on my own I want to learn the MCP tools properly using their own docs
