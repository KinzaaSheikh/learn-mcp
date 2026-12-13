import { ResourceNotFoundError, ResourceTemplate, type McpServer } from "@modelcontextprotocol/server";
import { noteMarkdown } from "../notes/format";
import { getIdentity } from "../auth/identity";
import { getNote, listNoteSummaries, noteId as noteIdSchema } from "../notes/store";

/**
 * Every note is also a RESOURCE at note://<id>.
 *
 * A tool is picked by the model; a resource is picked by the app or the user (for example
 * from Claude's "attach" menu). Both reach the same notes in KV: get_note and note://{id}
 * return the same note, the difference is who decides to read it. We keep the tools too,
 * because not every client shows resources yet.
 *
 * One TEMPLATE (note://{id}) covers every note, like a route /notes/:id, so we never
 * register notes one by one. Its `list` callback answers resources/list, and the read
 * callback answers resources/read for any URI that matches the pattern.
 */

export const noteUri = (id: string) => `note://${id}`;

export function registerNoteResources(server: McpServer): void {
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      // resources/list: one entry per note, newest first. Reuses the same KV metadata as
      // list_notes, so listing never reads every note's full text.
      list: async () => {
        const { notes } = await listNoteSummaries(getIdentity());
        return {
          resources: notes.map((n) => ({
            uri: noteUri(n.id),
            name: `${n.account}: ${n.title}`,
            title: `${n.account}: ${n.title}`,
            description: `A ${n.kind} note about ${n.account}, created ${n.createdAt.slice(0, 10)}.`,
            mimeType: "text/markdown",
            annotations: { lastModified: n.createdAt },
          })),
        };
      },
    }),
    {
      title: "Account note",
      description: "One saved account note (a call, meeting, email or follow-up), with its full text, as Markdown.",
      mimeType: "text/markdown",
    },
    // resources/read for note://<id>.
    async (uri, { id }) => {
      // A URI is input like any other, so it is checked with the same noteId schema the tools use.
      const parsed = noteIdSchema.safeParse(Array.isArray(id) ? id[0] : id);
      // Unlike a tool (which returns isError for the model to read), a missing resource is a
      // JSON-RPC error: the spec says -32602, and never an empty `contents` array.
      if (!parsed.success) throw new ResourceNotFoundError(uri.href, `No note at ${uri.href}: the id must be a note UUID.`);
      const note = await getNote(getIdentity(), parsed.data);
      if (!note) throw new ResourceNotFoundError(uri.href, `No note at ${uri.href}. It may have been deleted.`);
      return {
        contents: [{ uri: uri.href, mimeType: "text/markdown", text: noteMarkdown(note) }],
      };
    },
  );
}
