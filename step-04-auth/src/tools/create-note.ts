import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getIdentity } from "../auth/identity";
import { account, body, createNote, kind, noteSchema, title } from "../notes/store";
import { storeError } from "./errors";

const inputSchema = z.object({
  account,
  kind: kind.default("other").describe('What kind of contact the note records. Use "other" if none fits. Default "other".'),
  title,
  body,
});

export function registerCreateNote(server: McpServer, onNotesChanged: () => void = () => {}): void {
  server.registerTool(
    "create_note",
    {
      title: "Save an account note",
      description:
        'Save a new note about a customer account, such as a call, meeting or follow-up ("called Ali at Karachi Foods, wants a price list on Friday"). Returns the saved note with its new id. Use this when the user asks to note, record, log or remember something about a customer. It always adds a new note and never changes an existing one.',
      inputSchema,
      outputSchema: noteSchema,
      // Adds data but never overwrites or removes any. Not idempotent: calling it twice saves two notes.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (input) => {
      // Whose notes: from the verified token and the membership table, never from the arguments.
      const owner = getIdentity();
      let note;
      try {
        note = await createNote(owner, input);
      } catch (error) {
        // Retrying blindly could save the same note twice, so the model is told to check first.
        return storeError("create_note", error, "The note may not have been saved. Call list_notes for this account to check before trying again, so it isn't saved twice.");
      }
      // A new note means a new note:// resource, so tell listening clients the list changed.
      onNotesChanged();
      return {
        content: [{ type: "text", text: `Saved note "${note.title}" for ${note.account} with id ${note.id}.` }],
        structuredContent: note,
      };
    },
  );
}
