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

describe("notes tools over stateless /mcp", () => {
  // Run the same checks for both kinds of client the handler accepts.
  for (const lane of ["modern", "legacy"] as const) {
    it(`keeps 20 concurrent ${lane} create_note calls apart`, async () => {
      const titles = Array.from({ length: 20 }, (_, i) => `Call ${i + 1}`);

      // Fire every request at once, so they overlap inside the same Worker isolate.
      const replies = await Promise.all(
        titles.map((title) => callTool(lane, "create_note", { account: "Karachi Foods", kind: "call", title, body: `Notes for ${title}` })),
      );

      for (const [i, reply] of replies.entries()) {
        expect(reply.status).toBe(200);
        // The JSON-RPC id and the saved note must both belong to this request, never a neighbour's.
        expect(reply.error).toBeUndefined();
        expect(reply.id).toBe(reply.sentId);
        expect(reply.result?.isError).toBeFalsy();
        expect(reply.result?.structuredContent?.title).toBe(titles[i]);
      }
    });

    it(`creates, lists, reads and deletes a note across separate ${lane} requests`, async () => {
      const created = await callTool(lane, "create_note", {
        account: "Lahore Traders",
        kind: "follow_up",
        title: "Send price list",
        body: "Ali wants the price list on Friday.",
      });
      const id = created.result?.structuredContent?.id as string;
      expect(id).toMatch(/^[0-9a-f-]{36}$/);

      // A later, separate request finds the note, because it lives in KV and not in memory.
      const listed = await callTool(lane, "list_notes", { account: "lahore traders" });
      expect(listed.result?.structuredContent?.total).toBe(1);

      const read = await callTool(lane, "get_note", { id });
      expect(read.result?.structuredContent?.body).toBe("Ali wants the price list on Friday.");

      const deleted = await callTool(lane, "delete_note", { id });
      expect(deleted.result?.structuredContent?.deleted).toBe(true);

      // Once deleted, reading it again is a recoverable tool error, not a crash.
      const missing = await callTool(lane, "get_note", { id });
      expect(missing.result?.isError).toBe(true);
      expect(missing.result?.content[0]?.text).toContain("list_notes");
    });
  }
});

describe("recoverable tool errors", () => {
  // Each bad call must come back as a normal result with isError: true (not a JSON-RPC
  // error or a crash), and its text must tell the model how to fix the call.
  const cases: { name: string; tool: string; args: Record<string, unknown>; says: string[] }[] = [
    { name: "a malformed id", tool: "get_note", args: { id: "note-7" }, says: ["UUID", "list_notes"] },
    {
      name: "an unknown kind",
      tool: "create_note",
      args: { account: "Karachi Foods", kind: "phone", title: "Hi", body: "Hi" },
      says: ["call, meeting, email, follow_up, other"],
    },
    {
      name: "a title that is too long",
      tool: "create_note",
      args: { account: "Karachi Foods", title: "x".repeat(101), body: "Hi" },
      says: ["100 characters", "body"],
    },
    { name: "a blank account", tool: "create_note", args: { account: "   ", title: "Hi", body: "Hi" }, says: ["can't be empty"] },
    { name: "a limit above 50", tool: "list_notes", args: { limit: 500 }, says: ["at most 50"] },
    { name: "a note that doesn't exist", tool: "get_note", args: { id: crypto.randomUUID() }, says: ["No note has the id", "list_notes"] },
    { name: "deleting a note that doesn't exist", tool: "delete_note", args: { id: crypto.randomUUID() }, says: ["nothing was deleted", "list_notes"] },
  ];

  for (const lane of ["modern", "legacy"] as const) {
    for (const c of cases) {
      it(`${c.tool} answers ${c.name} with a recoverable ${lane} error`, async () => {
        const reply = await callTool(lane, c.tool, c.args);
        expect(reply.status).toBe(200);
        expect(reply.error).toBeUndefined();
        expect(reply.result?.isError).toBe(true);
        for (const text of c.says) expect(reply.result?.content[0]?.text).toContain(text);
      });
    }
  }
});
