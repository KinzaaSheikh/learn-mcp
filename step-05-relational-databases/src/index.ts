import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { auth } from "./auth";
import { mcpResourceUrl } from "./auth/build-auth";
import { type Identity, resolveIdentity } from "./auth/identity";
import { renderAuthPage } from "./auth/pages";
import { createServer } from "./server";

// Created once, when the Worker starts. The handler itself holds no request
// data: it calls createServer() to build a fresh McpServer for every request.
//
// When a note is created or deleted, the tools call onNotesChanged, which publishes
// notifications/resources/list_changed to every client that holds a subscriptions/listen
// stream open on THIS handler (in this copy of the Worker). See NOTES.md for why that's fine here.
const mcpHandler = createMcpHandler(
  () => createServer({ onNotesChanged: () => mcpHandler.notify.resourcesChanged() }),
  { route: "/mcp" },
);

/**
 * Gives the MCP handler the caller's identity as `ctx.props`. The handler makes props
 * available to every tool, resource and prompt in this request through getMcpAuthContext(),
 * which src/auth/identity.ts wraps as getIdentity(). Everything else on ctx is passed through.
 */
function withIdentity(ctx: ExecutionContext, identity: Identity): ExecutionContext {
  return new Proxy(ctx, {
    get(target, key) {
      if (key === "props") return identity;
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** A JSON-RPC error with HTTP 403: the token is valid, but this user may not use this company. */
function forbidden(reason: string): Response {
  return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: reason } }, { status: 403 });
}

/**
 * /mcp, behind sign-in. requireMcpAuth checks the bearer token's signature (against our
 * own JWKS, in-process), issuer, audience (it must be for <url>/mcp) and expiry. With no
 * token, or a bad one, it answers 401 with a WWW-Authenticate header that points to
 * /.well-known/oauth-protected-resource/mcp, which is how Claude and ChatGPT discover
 * where to sign in. Only then do we look up the user's current role and run the request.
 */
function protectedMcp(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const handler = requireMcpAuth(
    auth,
    async (verifiedRequest, claims) => {
      const result = await resolveIdentity(env.AUTH_DB, claims);
      if (!result.ok) return forbidden(result.reason);
      return mcpHandler(verifiedRequest, env, withIdentity(ctx, result.identity));
    },
    { resource: mcpResourceUrl(env.BETTER_AUTH_URL) },
  );
  return handler(request);
}

export default {
  fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (pathname === "/mcp") {
      return protectedMcp(request, env, ctx);
    }
    // Better Auth: sign-in, companies, and the OAuth server (authorize, token, JWKS, client
    // registration). The discovery documents MCP clients look for first live under
    // /.well-known/ (oauth-protected-resource and oauth-authorization-server).
    if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) {
      return auth.handler(request);
    }
    // The pages a person sees while connecting the server from Claude or ChatGPT.
    const page = renderAuthPage(pathname);
    if (page) return page;
    return new Response("Not found. The MCP endpoint is /mcp.", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
