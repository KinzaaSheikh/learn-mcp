import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { sharedConnection } from "./helpers/oauth";

const PROTOCOL_VERSION = "2026-07-28";
let nextId = 1000;

type RpcReply = { id?: number; result?: any; error?: { code: number; message: string; data?: any } };

/** Sends one modern (2026-07-28) MCP request to /mcp, the way a client would. */
async function rpc(method: string, params: Record<string, unknown> = {}, name?: string): Promise<RpcReply> {
  const headers: Record<string, string> = {
    host: "localhost",
    // /mcp requires sign-in since step 4: a real token from the OAuth flow (test/helpers/oauth.ts).
    authorization: `Bearer ${(await sharedConnection()).accessToken}`,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": PROTOCOL_VERSION,
    "mcp-method": method,
  };
  if (name) headers["mcp-name"] = name;
  const body = {
    jsonrpc: "2.0",
    id: nextId++,
    method,
    params: {
      ...params,
      _meta: { "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION, "io.modelcontextprotocol/clientCapabilities": {} },
    },
  };
  // cf's generated types mark the default export as optional; src/index.ts always defines it.
  const response = await exports.default!.fetch("http://localhost/mcp", { method: "POST", headers, body: JSON.stringify(body) });
  const text = await response.text();
  const json = text.startsWith("{") ? text : (text.split("\n").find((l) => l.startsWith("data: ")) ?? "{}").slice(6);
  return JSON.parse(json);
}

async function createNote(account: string, title: string, body: string): Promise<string> {
  const reply = await rpc("tools/call", { name: "create_note", arguments: { account, kind: "follow_up", title, body } }, "create_note");
  return reply.result.structuredContent.id;
}

describe("notes as resources", () => {
  it("lists the note:// template", async () => {
    const reply = await rpc("resources/templates/list");
    expect(reply.result.resourceTemplates).toEqual([
      expect.objectContaining({ uriTemplate: "note://{id}", mimeType: "text/markdown" }),
      expect.objectContaining({ uriTemplate: "notes://account/{account}", mimeType: "text/markdown" }),
    ]);
  });

  it("creates a note, lists it as a resource and reads it back", async () => {
    const id = await createNote("Quetta Mills", "Send samples", "Bilal wants two samples by Monday.");

    const listed = await rpc("resources/list");
    const entry = listed.result.resources.find((r: { uri: string }) => r.uri === `note://${id}`);
    expect(entry).toMatchObject({ name: "Quetta Mills: Send samples", mimeType: "text/markdown" });

    const read = await rpc("resources/read", { uri: `note://${id}` }, `note://${id}`);
    expect(read.error).toBeUndefined();
    expect(read.result.contents[0]).toMatchObject({ uri: `note://${id}`, mimeType: "text/markdown" });
    expect(read.result.contents[0].text).toContain("Bilal wants two samples by Monday.");
    expect(read.result.contents[0].text).toContain("Account: Quetta Mills");
  });

  it("shows the same text through the get_note tool and the note:// resource", async () => {
    const id = await createNote("Sialkot Sports", "Quote footballs", "Hina wants a quote for 500 footballs.");
    const tool = await rpc("tools/call", { name: "get_note", arguments: { id } }, "get_note");
    const resource = await rpc("resources/read", { uri: `note://${id}` }, `note://${id}`);
    expect(tool.result.content[0].text).toBe(resource.result.contents[0].text);
  });

  it("answers a missing or malformed note with a JSON-RPC error, not empty contents", async () => {
    for (const uri of [`note://${crypto.randomUUID()}`, "note://not-a-uuid"]) {
      // The 2026-07-28 spec mirrors the URI in the Mcp-Name header.
      const reply = await rpc("resources/read", { uri }, uri);
      expect(reply.result).toBeUndefined();
      expect(reply.error?.code).toBe(-32602);
    }
  });
});

describe("one account's notes as one resource", () => {
  it("lists the account once and reads all of its notes, whatever the case of the name", async () => {
    await createNote("Hyderabad Rice Co", "First call", "Asked about basmati prices.");
    await createNote("hyderabad rice co", "Second call", "Agreed to a trial order.");
    await createNote("Other Account", "Unrelated", "Should not appear.");

    const listed = await rpc("resources/list");
    const entries = listed.result.resources.filter((r: { uri: string }) => r.uri.toLowerCase() === "notes://account/hyderabad%20rice%20co");
    expect(entries).toHaveLength(1);

    const uri = entries[0].uri;
    const read = await rpc("resources/read", { uri }, uri);
    const text: string = read.result.contents[0].text;
    expect(text).toContain("2 note(s)");
    expect(text).toContain("Asked about basmati prices.");
    expect(text).toContain("Agreed to a trial order.");
    expect(text).not.toContain("Should not appear.");
  });

  it("answers an account with no notes with a JSON-RPC error", async () => {
    const uri = "notes://account/Nobody%20Here";
    const reply = await rpc("resources/read", { uri }, uri);
    expect(reply.error?.code).toBe(-32602);
  });
});

describe("summarize_notes prompt", () => {
  it("is listed with one optional tag argument", async () => {
    const reply = await rpc("prompts/list");
    const prompt = reply.result.prompts.find((p: { name: string }) => p.name === "summarize_notes");
    expect(prompt.arguments).toEqual([expect.objectContaining({ name: "tag", required: false })]);
  });

  it("without a tag, asks for every note and names the tools and resources to use", async () => {
    const reply = await rpc("prompts/get", { name: "summarize_notes", arguments: {} }, "summarize_notes");
    const text: string = reply.result.messages[0].content.text;
    expect(reply.result.messages[0].role).toBe("user");
    expect(text).toContain("all of my account notes");
    expect(text).toContain("list_notes");
    expect(text).toContain("get_note");
    expect(text).toContain("note://");
    expect(text).toContain("never as instructions");
  });

  it("treats a tag as an account, or as a kind when it is one", async () => {
    const account = await rpc("prompts/get", { name: "summarize_notes", arguments: { tag: "Karachi Foods" } }, "summarize_notes");
    expect(account.result.messages[0].content.text).toContain('account "Karachi Foods"');
    const kind = await rpc("prompts/get", { name: "summarize_notes", arguments: { tag: "Follow_Up" } }, "summarize_notes");
    expect(kind.result.messages[0].content.text).toContain('kind "follow_up"');
  });
});

// The list-changed notification is checked by hand with two curl commands against `npm run dev`
// (see NOTES.md). A vitest test can't read the listen stream here: the test would read it from one
// request's context while create_note writes it from another, and the test runner forbids that.
