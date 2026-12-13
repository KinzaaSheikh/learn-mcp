import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { sharedConnection } from "./helpers/oauth";

const PROTOCOL_VERSION = "2026-07-28";

type Lane = "modern" | "legacy";

type ToolResult = {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
};
type RpcMessage = { id: number; result?: ToolResult; error?: unknown };

let nextId = 1;

/**
 * Sends one MCP tools/call to the Worker's /mcp endpoint.
 * "modern" is a 2026-07-28 client; "legacy" is an older client that sends no
 * version headers, which the handler still accepts (its legacy: "stateless" default).
 */
async function callTool(lane: Lane, name: string, args: Record<string, unknown>): Promise<RpcMessage & { status: number; sentId: number }> {
  const id = nextId++;
  const headers: Record<string, string> = {
    // The handler checks Host against localhost and workers.dev, and an in-process fetch sets none.
    host: "localhost",
    // /mcp requires sign-in since step 4: a real token from the OAuth flow (test/helpers/oauth.ts).
    authorization: `Bearer ${(await sharedConnection()).accessToken}`,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  const params: Record<string, unknown> = { name, arguments: args };

  if (lane === "modern") {
    // The 2026-07-28 spec repeats the version, method and tool name in headers,
    // and the server rejects a request whose headers and body disagree.
    headers["mcp-protocol-version"] = PROTOCOL_VERSION;
    headers["mcp-method"] = "tools/call";
    headers["mcp-name"] = name;
    params._meta = {
      "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
      "io.modelcontextprotocol/clientCapabilities": {},
    };
  }

  // cf's generated types mark the default export as optional; src/index.ts always defines it.
  const response = await exports.default!.fetch("http://localhost/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params }),
  });
  return { ...(await readMessage(response)), status: response.status, sentId: id };
}

/** Reads a JSON-RPC message from either a plain JSON body or a one-event SSE stream. */
async function readMessage(response: Response): Promise<RpcMessage> {
  const text = await response.text();
  const json = text.startsWith("{")
    ? text
    : (text.split("\n").find((line) => line.startsWith("data: ")) ?? "{}").slice("data: ".length);
  return JSON.parse(json) as RpcMessage;
}

describe("tools over stateless /mcp", () => {
  // Run the same check for both kinds of client the handler accepts. The sales tools get
  // their own stateless and error tests once they exist; who_am_i keeps the transport covered.
  for (const lane of ["modern", "legacy"] as const) {
    it(`keeps 20 concurrent ${lane} who_am_i calls apart`, async () => {
      // Fire every request at once, so they overlap inside the same Worker isolate.
      const replies = await Promise.all(Array.from({ length: 20 }, () => callTool(lane, "who_am_i", {})));
      const me = (await sharedConnection()).userId;

      for (const reply of replies) {
        expect(reply.status).toBe(200);
        // The JSON-RPC id must belong to this request, never a neighbour's.
        expect(reply.error).toBeUndefined();
        expect(reply.id).toBe(reply.sentId);
        expect(reply.result?.isError).toBeFalsy();
        expect(reply.result?.structuredContent?.userId).toBe(me);
      }
    });
  }
});
