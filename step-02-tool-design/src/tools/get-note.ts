import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getNote, noteId, noteSchema } from "../notes/store";

const inputSchema = z.object({ id: noteId });

export function registerGetNote(server: McpServer): void {
  server.registerTool(
    "get_note",
    {
      title: "Read an account note",
      description:
        "Read one account note in full, including its text, by its id. Use this when the user wants the details of a specific note. If you don't have the id, call list_notes first to find it.",
      inputSchema,
      outputSchema: noteSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ id }) => {
      const note = await getNote(id);
      if (!note) {
        return {
          isError: true,
          content: [{ type: "text", text: `No note has the id ${id}. Call list_notes to see the notes that exist and their ids.` }],
        };
      }
      return {
        // The note's text is data a user typed, so it is returned as data, never as instructions.
        content: [{ type: "text", text: `${note.title} (${note.account}, ${note.kind}, ${note.createdAt})\n\n${note.body}` }],
        structuredContent: note,
      };
    },
  );
}
