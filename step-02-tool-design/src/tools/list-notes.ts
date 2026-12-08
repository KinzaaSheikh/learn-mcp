import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { account, kind, listNoteSummaries, noteSummarySchema } from "../notes/store";

const inputSchema = z.object({
  account: account
    .optional()
    .describe('Only show notes for this customer account, for example "Karachi Foods". Matching ignores upper and lower case. Leave out to include every account.'),
  kind: kind.optional().describe("Only show notes of this kind. Leave out to include every kind."),
  limit: z.number().int().min(1).max(50).default(20).describe("How many notes to return, newest first. 1 to 50, default 20."),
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
        "List saved account notes, newest first, optionally for one customer account or one kind of contact. Returns each note's id, account, kind, title and date, but not its full text: use get_note with an id to read a note in full. Use this when the user asks what notes exist, what was noted about a customer, or needs a note's id.",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ account: accountFilter, kind: kindFilter, limit }) => {
      const { notes } = await listNoteSummaries();
      const wanted = accountFilter?.toLowerCase();
      const matching = notes.filter(
        (note) => (!wanted || note.account.toLowerCase() === wanted) && (!kindFilter || note.kind === kindFilter),
      );
      const shown = matching.slice(0, limit);
      const output = { notes: shown, total: matching.length };

      const header =
        matching.length === 0
          ? "No notes match. Use create_note to add one."
          : `Showing ${shown.length} of ${matching.length} matching note(s), newest first.`;
      const lines = shown.map((n) => `- ${n.title} (${n.account}, ${n.kind}, ${n.createdAt.slice(0, 10)}) id: ${n.id}`);

      return {
        content: [{ type: "text", text: [header, ...lines].join("\n") }],
        structuredContent: output,
      };
    },
  );
}
