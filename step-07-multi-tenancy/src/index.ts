import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { createAuth } from "./auth";
import { mcpResourceUrl } from "./auth/build-auth";
import { renderAuthPage } from "./auth/pages";
import { safeError } from "./db/safe-error";
import { createServer } from "./server";
import { resolveTenant, type TenantContext } from "./tenant/context";
import { lookupPlacement } from "./tenant/router";

// Created once, when the Worker starts. The handler itself holds no request
// data: it calls createServer() to build a fresh McpServer for every request.
const mcpHandler = createMcpHandler(() => createServer(), { route: "/mcp" });

/**
 * Gives the MCP handler the caller's tenant context as `ctx.props`. The handler makes props
 * available to every tool, resource and prompt in this request through getMcpAuthContext(),
 * which src/tenant/context.ts wraps as getTenant(). Everything else on ctx is passed through.
 */
function withTenant(ctx: ExecutionContext, tenant: TenantContext): ExecutionContext {
  return new Proxy(ctx, {
    get(target, key) {
      if (key === "props") return tenant;
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** A JSON-RPC error with HTTP 503: the company's database couldn't be found right now. */
function unavailable(): Response {
  return Response.json(
    { jsonrpc: "2.0", id: null, error: { code: -32002, message: "The server couldn't reach your company's data just now. Try again in a moment." } },
    { status: 503 },
  );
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
 * where to sign in. Only then do we resolve the tenant context (company, user, current role, tier), once
 * for this request, and run it.
 */
function protectedMcp(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const handler = requireMcpAuth(
    createAuth(),
    async (verifiedRequest, claims) => {
      let result;
      try {
        result = await resolveTenant(env.AUTH_DB, claims, crypto.randomUUID(), lookupPlacement);
      } catch (error) {
        // The membership or placement lookup failed (D1 or Neon not answering). Say so plainly,
        // log only the error's shape, and run nothing: there is no safe default database.
        console.error("tenant context: lookup failed", safeError(error));
        return unavailable();
      }
      if (!result.ok) return forbidden(result.reason);
      return mcpHandler(verifiedRequest, env, withTenant(ctx, result.tenant));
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
      return createAuth().handler(request);
    }
    // The pages a person sees while connecting the server from Claude or ChatGPT.
    const page = renderAuthPage(pathname);
    if (page) return page;
    return new Response("Not found. The MCP endpoint is /mcp.", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
