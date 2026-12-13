import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getIdentity } from "../auth/identity";
import { account, kind, listNoteSummaries, noteSummarySchema } from "../notes/store";
import { storeError } from "./errors";

const inputSchema = z.object({
  account: account
    .optional()
    .describe('Only show notes for this customer account, for example "Karachi Foods". Matching ignores upper and lower case. Leave out to include every account.'),
  kind: kind.optional().describe("Only show notes of this kind. Leave out to include every kind."),
  limit: z
    .number({ error: "must be a whole number from 1 to 50." })
    .int({ error: "must be a whole number from 1 to 50." })
    .min(1, { error: "must be at least 1." })
    .max(50, { error: "can be at most 50. Ask for 50, then narrow with account or kind." })
    .default(20).describe("How many notes to return, newest first. 1 to 50, default 20."),
});

const outputSchema = z.object({
  notes: z.array(noteSummarySchema).describe("Matching notes, newest first, without their full text."),
  total: z.number().int().describe("How many notes matched, before the limit was applied."),
});

export function registerListNotes(server: McpServer): void {
  server.registerTool(
    "list_notes",
    {
      title: "List account notes",
      description:
        "List the user's own saved account notes, newest first, optionally for one customer account or one kind of contact. Returns each note's id, account, kind, title and date, but not its full text: use get_note with an id to read a note in full. Use this when the user asks what notes exist, what was noted about a customer, or needs a note's id.",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ account: accountFilter, kind: kindFilter, limit }) => {
      // Whose notes: from the verified token and the membership table, never from the arguments.
      const owner = getIdentity();
      let notes;
      try {
        ({ notes } = await listNoteSummaries(owner));
      } catch (error) {
        return storeError("list_notes", error, "Nothing was changed. Try the same call again in a moment.");
      }
      const wanted = accountFilter?.toLowerCase();
      const matching = notes.filter(
        (note) => (!wanted || note.account.toLowerCase() === wanted) && (!kindFilter || note.kind === kindFilter),
      );
      const shown = matching.slice(0, limit);
      const output = { notes: shown, total: matching.length };

      // An empty result is not an error: the call worked and found nothing.
      const header =
        matching.length === 0
          ? notes.length === 0
            ? "There are no notes yet. Use create_note to add one."
            : "No notes match these filters. Try without account or kind, or check the account's spelling."
          : `Showing ${shown.length} of ${matching.length} matching note(s), newest first.`;
      const lines = shown.map((n) => `- ${n.title} (${n.account}, ${n.kind}, ${n.createdAt.slice(0, 10)}) id: ${n.id}`);

      return {
        content: [{ type: "text", text: [header, ...lines].join("\n") }],
        structuredContent: output,
      };
    },
  );
}
