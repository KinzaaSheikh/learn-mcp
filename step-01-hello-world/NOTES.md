# Step 01 notes: Hello World MCP server

**Live MCP URL:** https://learn-mcp-step-01.bad-mcp.workers.dev/mcp

A minimal remote MCP server for Stockroom, on Cloudflare Workers over Streamable HTTP, with no auth yet. It has two read-only tools: `greet` (required `name`) and `get_time` (optional IANA `timezone`, UTC when left out).

## How it works

- `src/index.ts` creates the handler once, when the Worker starts, with Cloudflare's stateless `createMcpHandler` (`agents/mcp/server`), and serves it at `/mcp`. Every other path returns 404.
- `src/server.ts` holds `createServer()`. The handler calls it on every request, so each request gets a brand-new `McpServer` (MCP SDK v2, `@modelcontextprotocol/server`) with the tools registered. Nothing about a request is kept in module scope.
- `src/tools/greet.ts` and `src/tools/get-time.ts` define the tools: Zod input and output schemas with limits, `readOnlyHint` annotations, structured content plus a short text summary, and a recoverable error for an invalid timezone.

## Run it locally

From `step-01-hello-world`:

```
npm install
npm run typecheck   # wrangler types && tsc (prints nothing when there are no errors)
npm run dev         # http://localhost:8787/mcp
```

## Test it

- **Unit test:** `npm test` runs `test/stateless.test.ts` inside the Workers runtime (Vitest 5 with `@cloudflare/vitest-plugin`, the renamed Workers test pool). It sends 20 concurrent `greet` calls with different names, as a 2026-07-28 client and as an older client, and checks that every reply carries its own id and name.
- **MCP Inspector:** with `npm run dev` running, run `npx -y @modelcontextprotocol/inspector@2.17.0`. On the Servers page, clone the HTTP example card, set its URL to `http://localhost:8787/mcp`, connect, then use **Tools → List Tools** and **Run Tool**.
- **Inspector CLI (no browser):** `npx -y @modelcontextprotocol/inspector@2.17.0 --cli http://localhost:8787/mcp --transport http --method tools/call --tool-name greet --tool-arg name=Kinza`

## Deploy

```
npx wrangler login   # once, approves Wrangler in the browser
npm run deploy       # publishes the Worker learn-mcp-step-01
```

The Cloudflare account's workers.dev subdomain is `bad-mcp`, so the URL is `https://learn-mcp-step-01.bad-mcp.workers.dev/mcp`. The first deploy needed the account's email verified first (Cloudflare error 10034).

## Connected clients

- **Claude:** added once under Customize → Connectors → Add custom connector, with **No sign-in**. Screenshot: `claude.png`.
- **ChatGPT:** added under Plugins → Add custom MCP server, with **No authentication**, then called with `@learn-mcp-step-01`. Screenshot: `chatgpt.png`.

## What I learned

- **Why the server is built per request:** I tested a shared module-level `McpServer`. Requests from 2026-07-28 clients still passed, but overlapping requests from older clients failed, because one server was attached to several requests at once. From step 4, a shared server could also leak one user's request data to another user's request.
- **2026-07-28 requests repeat the method and tool name in headers** (`Mcp-Method`, `Mcp-Name`, `MCP-Protocol-Version`), and the server rejects a request whose headers and body disagree.

## Versions

agents 0.34.1, @modelcontextprotocol/server 2.4.0 (the exact version `agents` requires), zod 4.6.7, TypeScript 7.0.2 (type-check only), wrangler 4.171.0 (4.170.0 pulled in a package with a high-severity advisory), Vitest 5.1.2, @cloudflare/vitest-plugin 1.10.3, @types/node 26.6.11. Compatibility date 2026-12-01, with no `nodejs_compat` flag.

## Reflection

**Learned:** I didn't know anything about deploying MCPs and cloudflare before

**Hard:** Understanding the server component of building and deploying MCPs

**Next on my own:** understand what cloudflare is, what kind of things it abstracts away, and become better at making MCP servers
