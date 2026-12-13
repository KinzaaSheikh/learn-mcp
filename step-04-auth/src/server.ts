import { McpServer } from "@modelcontextprotocol/server";
import { registerSummarizeNotes } from "./prompts/summarize-notes";
import { registerAccountNotesResource } from "./resources/account-notes";
import { registerNoteResources } from "./resources/notes";
import { registerCreateNote } from "./tools/create-note";
import { registerDeleteNote } from "./tools/delete-note";
import { registerGetNote } from "./tools/get-note";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListNotes } from "./tools/list-notes";
import { registerWhoAmI } from "./tools/who-am-i";

export type ServerOptions = {
  /** Called after a note is created or deleted, so clients can be told the resource list changed. */
  onNotesChanged?: () => void;
};

/**
 * Builds a brand-new MCP server for one request.
 *
 * createMcpHandler calls this factory on every request, so each request gets
 * its own McpServer and its own registrations. Nothing here may be cached
 * in module scope: any copy of the Worker must be able to answer any request,
 * which is why the notes live in Workers KV (see src/notes/store.ts).
 *
 * The same notes are reachable all three MCP ways:
 * - tools (the model picks): list_notes, get_note, create_note, delete_note
 *   (plus who_am_i, which shows the signed-in identity every handler can read with getIdentity(),
 *   and the admin-only list_company_members)
 *
 * Every note is the signed-in user's own, in the company they connected with (see src/notes/store.ts).
 * - resources (the app or user picks): note://{id}, and notes://account/{account} for a whole account
 * - a prompt (the user picks): summarize_notes
 */
export function createServer(options: ServerOptions = {}): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-04", version: "0.1.0" });
  const notesChanged = options.onNotesChanged ?? (() => {});

  registerListNotes(server);
  registerGetNote(server);
  registerCreateNote(server, notesChanged);
  registerDeleteNote(server, notesChanged);
  registerWhoAmI(server);
  registerListCompanyMembers(server);

  registerNoteResources(server);
  registerAccountNotesResource(server);
  registerSummarizeNotes(server);

  return server;
}
