import { ResourceNotFoundError, ResourceTemplate, type McpServer } from "@modelcontextprotocol/server";
import { noteMarkdown } from "../notes/format";
import { getIdentity } from "../auth/identity";
import { getNote, listNoteSummaries } from "../notes/store";

/**
 * All of one account's notes as ONE resource: notes://account/{account}.
 *
 * Stockroom's ask is "attach an account's notes to a chat". With only note://{id} a rep would
 * attach notes one at a time; this gives them one thing to attach per customer.
 *
 * Account names have spaces ("Karachi Foods"), and a URI can't, so the name is URL-encoded:
 * notes://account/Karachi%20Foods. The SDK hands us the raw (still encoded) text from the
 * URI, so we decode it ourselves. The account sits in the PATH, not the host part of the URI,
 * because hosts have stricter rules about which characters they may hold.
 */

/** Most notes put into one account resource, newest first, so one attachment stays a sensible size. */
const MAX_NOTES_PER_ACCOUNT = 50;

export const accountNotesUri = (account: string) => `notes://account/${encodeURIComponent(account)}`;

export function registerAccountNotesResource(server: McpServer): void {
  server.registerResource(
    "account_notes",
    new ResourceTemplate("notes://account/{account}", {
      // resources/list: one entry per account that has at least one note.
      list: async () => {
        const { notes } = await listNoteSummaries(getIdentity());
        // Accounts match ignoring case (like list_notes), so "karachi foods" and "Karachi Foods" are one
        // account. Notes are newest first, so the name shown is the one used most recently.
        const accounts = new Map<string, { name: string; count: number; latest: string }>();
        for (const n of notes) {
          const key = n.account.toLowerCase();
          const seen = accounts.get(key);
          if (seen) seen.count++;
          else accounts.set(key, { name: n.account, count: 1, latest: n.createdAt });
        }
        return {
          resources: [...accounts.values()].map((a) => ({
            uri: accountNotesUri(a.name),
            name: `${a.name}: all notes`,
            title: `${a.name}: all notes`,
            description: `Every note about ${a.name} (${a.count}), newest first, in one document.`,
            mimeType: "text/markdown",
            annotations: { lastModified: a.latest },
          })),
        };
      },
    }),
    {
      title: "All notes for one account",
      description: "Every saved note about one customer account, newest first, as one Markdown document.",
      mimeType: "text/markdown",
    },
    // resources/read for notes://account/<encoded name>.
    async (uri, { account }) => {
      const raw = Array.isArray(account) ? account[0] : account;
      let name: string;
      try {
        name = decodeURIComponent(raw ?? "").trim();
      } catch {
        name = ""; // broken %-encoding: treated like an unknown account
      }
      // Only the caller's own notes: the owner comes from their verified identity.
      const owner = getIdentity();
      const { notes } = await listNoteSummaries(owner);
      const wanted = name.toLowerCase();
      const matching = name ? notes.filter((n) => n.account.toLowerCase() === wanted) : [];
      // No notes means no such account resource: a JSON-RPC error, never an empty document.
      if (matching.length === 0) throw new ResourceNotFoundError(uri.href, `No notes for the account "${name}".`);

      const shown = matching.slice(0, MAX_NOTES_PER_ACCOUNT);
      const full = (await Promise.all(shown.map((n) => getNote(owner, n.id)))).filter((n) => n !== null);
      const header = [
        `# Notes for ${matching[0].account}`,
        "",
        matching.length > shown.length
          ? `Showing the newest ${shown.length} of ${matching.length} notes.`
          : `${matching.length} note(s), newest first.`,
      ].join("\n");
      const text = [header, ...full.map(noteMarkdown)].join("\n\n---\n\n");
      return { contents: [{ uri: uri.href, mimeType: "text/markdown", text }] };
    },
  );
}
