# Step 04: Auth

Live MCP endpoint: https://learn-mcp-step-04.bad-mcp.workers.dev/mcp (deployed 2026-12-12, version d6f0924d-bbf8-4407-ba36-03f43395116e)

The step 03 notes server, now behind sign-in. Every user belongs to a company with a role, and sees only their own notes.

## What was built

| Piece | Where | What it does |
|---|---|---|
| Better Auth on D1 | `src/auth/build-auth.ts`, `migrations/` | Email and password sign-in, sessions, companies and roles (organization plugin), and the OAuth 2.1 server (`mcp()`, `jwt()`, `cimd()`). D1 database `learn-mcp-step-04-auth` holds only auth data. |
| Personal company | `session.create.before` hook | A user's first sign-in creates "<name>'s company" with them as admin, and every session starts in one of their companies. |
| Sign-in pages | `src/auth/pages.ts` | `/sign-in` (with "Create an account"), `/consent` (shows which app is asking) and `/select-company`. Strict CSP, no framing. |
| Protected `/mcp` | `src/index.ts` | `requireMcpAuth` checks the token's signature, issuer, audience (`<url>/mcp`) and expiry. No token, or a bad one, gets 401 with `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`, which is how Claude and ChatGPT find where to sign in. |
| Identity in tools | `src/auth/identity.ts` | The user (`sub`) and company (`org_id`) come from the verified token. The role is looked up in the `member` table on every request, so a removal or demotion counts on the next call. A removed member gets 403. No tool takes a user or company ID as input. |
| Per-user notes | `src/notes/store.ts` | Every KV key is `org:<orgId>:user:<userId>:note:<noteId>`, and listing reads only the caller's prefix. Someone else's note ID answers "no such note". |
| `who_am_i` | `src/tools/who-am-i.ts` | Shows the caller's user, company and role. |
| `list_company_members` | `src/tools/list-company-members.ts` | Admin only. A member gets `403 Forbidden: only company admins can list company members…`. |

## How Claude and ChatGPT registered

Both used **Client ID Metadata Documents (CIMD)**, the spec's preferred way, not Dynamic Client Registration. The live `oauthClient` table has exactly two clients, and each `client_id` is an HTTPS URL that our server fetched:

| Client | client_id | Redirect URI |
|---|---|---|
| Claude | `https://claude.ai/oauth/mcp-oauth-client-metadata` | `https://claude.ai/api/mcp/auth_callback` |
| ChatGPT | `https://chatgpt.com/oauth/client.json` | `https://chatgpt.com/connector_platform_oauth_redirect` |

Dynamic Client Registration stays on only as the fallback the 2026-07-28 spec still allows for clients without CIMD.

## Security review

Run with prompt 8. The tests are in `test/security.test.ts` and `test/auth.test.ts`. 63 of 63 tests pass, and the typecheck is clean.

| Area | Result | Test |
|---|---|---|
| Token signature | An unsigned (`alg: none`) token and a real token with an edited `org_id` are both refused with 401. | security |
| Token audience | A token issued without our `/mcp` resource is refused, so a token meant for something else can't be replayed here. | security |
| Made-up or missing token | 401 with the discovery header. | mcp-auth |
| Redirect URIs | Registering a plain-http (non-localhost) or `javascript:` redirect URI is refused. An authorize request with a redirect URI the client didn't register never sends the code there. | security |
| CIMD fetcher | Refuses 301, 302, 303, 307 and 308 (so a client's metadata URL can't bounce our server elsewhere) and lets 304 Not Modified through, because Better Auth revalidates a cached document with `If-None-Match`. | auth |
| Secret | `.dev.vars` is git-ignored and only `.dev.vars.example` is committed. The deployed `BETTER_AUTH_SECRET` was generated into a temporary file and passed to `cf deploy --secrets-file`, so no one saw it. **Fixed:** the server now refuses to start with a missing or short (under 32 characters) secret. Better Auth only refuses its public default secret when `NODE_ENV` is `production`, which a Worker doesn't set. | security |
| Password guessing | **Found and fixed:** the live server had no rate limit (six wrong passwords in a row all got 401), because Better Auth only enables it when `NODE_ENV` is `production`. It is now on for the deployed server: 3 sign-in or sign-up attempts per 10 seconds per address, counted in D1 (`migrations/0002_rate_limit.sql`) by `cf-connecting-ip`, which a client can't forge. | security |
| CORS | No `Access-Control-Allow-Origin` on `/api/auth`, and cookie requests from another site are refused (`INVALID_ORIGIN`). `/mcp` refuses a request from a web page on another site even with a valid token (the MCP handler checks `Origin`). Claude and ChatGPT connect from their servers, so they don't need CORS. | security |

Both fixes are live (migration 0002 applied to the remote D1 database and the Worker redeployed on 2026-12-12). Checked on the live server: three wrong passwords get 401, the fourth gets 429 Too Many Requests.

## Connected clients

- **claude.ai** (`claude.png`): signed in through our `/sign-in` and `/consent` pages, then asked "who am i". Claude called `who_am_i` and showed my user ID, company ID and the admin role.
- **Claude Desktop** (`claude-desktop.png`): the connector synced from my account, with no second sign-in. Asked "who am i", Claude called `who_am_i` through the step 04 connector and showed the same user ID, company ID and admin role as claude.ai and ChatGPT.
- **ChatGPT** (`chatgpt.png`): signed in with the same account and asked "who am i". ChatGPT called `who_am_i` and showed the **same** user and company IDs as Claude, so both apps act as one user in one company.
- **Own notes in both apps** (`claude-notes.png`, `claude-notes-list.png`, `chatgpt-notes.png`): Claude created "Step 4 test note" and listed it. ChatGPT, with `@learn-mcp-step-04`, listed the same single note. The step 04 KV namespace holds only that note, under `org:<orgId>:user:<userId>:note:<noteId>`.
- **Lesson: same tool names on two servers.** With the step 03 connector also on, ChatGPT first answered from step 03 (no sign-in, the "Karachi Foods" note), and Claude had to choose between the two servers. When several connectors share tool names, turn off the old one or name the connector in the prompt.

Practice: 1 C, 2 C, 3 C, 4 B, 5 A, 6 B, 7 D, 8 D, 9 C, 10 A, 11 B, 12 D, 13 C, 14 B, 15 D (score 8/15; missed 1, 3, 4, 5, 6, 7, 15)

Defence video: TODO

## Reflection

**Learned:** Authentication and how that works

**Hard:** Understanding how to keep things secure is hard, and how security is applied included pretty complicated concepts. I kept making Claude drill me on it until I had a better grasp of it

**Next on my own:** I plan on continuing making Claude drill me on Authentication and Authorization questions, look up videos on this and learn it thoroughly. It is considered to be the most crucial skill in the AI space right now and I can't make mistakes in something as sensitive as user's information
