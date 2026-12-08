import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const PROTOCOL_VERSION = "2026-07-28";

type Lane = "modern" | "legacy";

/**
 * Sends one MCP tools/call for greet to the Worker's /mcp endpoint.
 * "modern" is a 2026-07-28 client; "legacy" is an older client that sends no
 * version headers, which the handler still accepts (its legacy: "stateless" default).
 */
async function callGreet(lane: Lane, name: string, id: number): Promise<Response> {
  const headers: Record<string, string> = {
    // The handler checks Host against localhost and workers.dev, and an in-process fetch sets none.
    host: "localhost",
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  const params: Record<string, unknown> = { name: "greet", arguments: { name } };

  if (lane === "modern") {
    // The 2026-07-28 spec repeats the version, method and tool name in headers,
    // and the server rejects a request whose headers and body disagree.
    headers["mcp-protocol-version"] = PROTOCOL_VERSION;
    headers["mcp-method"] = "tools/call";
    headers["mcp-name"] = "greet";
    params._meta = {
      "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
      "io.modelcontextprotocol/clientCapabilities": {},
    };
  }

  return exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params }),
  });
}

type GreetMessage = { id: number; result?: { structuredContent: { greeting: string } }; error?: unknown };

/** Reads a JSON-RPC message from either a plain JSON body or a one-event SSE stream. */
async function readMessage(response: Response): Promise<GreetMessage> {
  const text = await response.text();
  const json = text.startsWith("{")
    ? text
    : (text.split("\n").find((line) => line.startsWith("data: ")) ?? "{}").slice("data: ".length);
  return JSON.parse(json) as GreetMessage;
}

describe("stateless /mcp", () => {
  // Run the same check for both kinds of client the handler accepts.
  for (const lane of ["modern", "legacy"] as const) {
    it(`answers 20 concurrent ${lane} greet calls, each with its own name`, async () => {
      const names = Array.from({ length: 20 }, (_, i) => `Person ${i + 1}`);

      // Fire every request at once, so they overlap inside the same Worker isolate.
      const responses = await Promise.all(names.map((name, i) => callGreet(lane, name, i + 1)));

      for (const [i, response] of responses.entries()) {
        expect(response.status).toBe(200);
        const message = await readMessage(response);
        // The JSON-RPC id and the greeting must both belong to this request, never a neighbour's.
        expect(message.error).toBeUndefined();
        expect(message.id).toBe(i + 1);
        expect(message.result?.structuredContent.greeting).toBe(
          `Hello, ${names[i]}! Welcome to Stockroom's MCP server.`,
        );
      }
    });
  }
});
