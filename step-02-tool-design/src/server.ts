import { McpServer } from "@modelcontextprotocol/server";
import { registerCreateNote } from "./tools/create-note";
import { registerDeleteNote } from "./tools/delete-note";
import { registerGetNote } from "./tools/get-note";
import { registerListNotes } from "./tools/list-notes";

/**
 * Builds a brand-new MCP server for one request.
 *
 * createMcpHandler calls this factory on every request, so each request gets
 * its own McpServer and its own tool registrations. Nothing here may be cached
 * in module scope: any copy of the Worker must be able to answer any request,
 * which is why the notes live in Workers KV (see src/notes/store.ts).
 */
export function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-02", version: "0.1.0" });

  registerListNotes(server);
  registerGetNote(server);
  registerCreateNote(server);
  registerDeleteNote(server);

  return server;
}
