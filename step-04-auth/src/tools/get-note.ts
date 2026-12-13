import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { noteMarkdown } from "../notes/format";
import { getIdentity } from "../auth/identity";
import { getNote, noteId, noteSchema } from "../notes/store";
import { storeError, toolError } from "./errors";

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
      // Whose notes: from the verified token and the membership table, never from the arguments.
      const owner = getIdentity();
      let note;
      try {
        note = await getNote(owner, id);
      } catch (error) {
        return storeError("get_note", error, "Nothing was changed. Try the same call again in a moment.");
      }
      if (!note) {
        return toolError(`No note has the id ${id}. It may have been deleted, or the id was copied wrongly. Call list_notes to see the notes that exist and their ids.`);
      }
      return {
        // Same Markdown as the note://{id} resource (src/notes/format.ts), so both doorways agree.
        content: [{ type: "text", text: noteMarkdown(note) }],
        structuredContent: note,
      };
    },
  );
}
