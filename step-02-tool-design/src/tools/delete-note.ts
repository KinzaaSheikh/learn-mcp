import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { account, deleteNote, noteId, title } from "../notes/store";

const inputSchema = z.object({ id: noteId.describe("The id of the note to delete permanently. Call list_notes first if you don't have it.") });

const outputSchema = z.object({
  id: noteId,
  account,
  title,
  deleted: z.literal(true).describe("Always true: the note is gone."),
});

export function registerDeleteNote(server: McpServer): void {
  server.registerTool(
    "delete_note",
    {
      title: "Delete an account note",
      description:
        "Permanently delete one account note by its id. It can't be undone. Use this only when the user asks to delete or remove a specific note.",
      inputSchema,
      outputSchema,
      // Removes data for good, so hosts should ask the user first. Deleting the same id twice
      // leaves the same end state, so it is idempotent (the second call reports "not found").
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ id }) => {
      const note = await deleteNote(id);
      if (!note) {
        return {
          isError: true,
          content: [{ type: "text", text: `No note has the id ${id}, so nothing was deleted. Call list_notes to see the notes that exist and their ids.` }],
        };
      }
      const output = { id: note.id, account: note.account, title: note.title, deleted: true as const };
      return {
        content: [{ type: "text", text: `Deleted note "${note.title}" for ${note.account}.` }],
        structuredContent: output,
      };
    },
  );
}
