import { env } from "cloudflare:workers";
import { z } from "zod";

/**
 * Notes live in Workers KV (the NOTES binding), never in the Worker's memory.
 * Cloudflare runs many copies of this Worker and may start or stop any of them
 * between two calls, so only a shared store keeps a note alive for the next call.
 *
 * Each note belongs to one user in one company, and its key says so:
 *
 *   org:<orgId>:user:<userId>:note:<noteId>
 *
 * Every function here takes the owner first and builds keys only from it, so a user can
 * only ever reach keys under their own prefix: listing scans just that prefix, and reading
 * someone else's note id simply finds nothing. The owner always comes from getIdentity()
 * (the verified token and the membership table), never from a tool argument.
 *
 * A note's full JSON is the value, and a short summary is the key's metadata, so
 * list_notes can show every note without reading each value.
 */

export const NOTE_KINDS = ["call", "meeting", "email", "follow_up", "other"] as const;

/** Most keys list_notes reads from KV. Plenty for a demo; step 5 moves real data to Postgres. */
const MAX_KEYS_SCANNED = 1000;

/** Whose notes: the company and user from the caller's verified identity. */
export type NoteOwner = { orgId: string; userId: string };

/**
 * The key prefix for one user's notes in one company. IDs are checked for ":" so an ID can
 * never break out of its segment and land inside another user's prefix.
 */
function ownerPrefix({ orgId, userId }: NoteOwner): string {
  for (const id of [orgId, userId]) {
    if (id === "" || id.includes(":")) throw new Error("Invalid owner id for a notes key.");
  }
  return `org:${orgId}:user:${userId}:note:`;
}

// Shared field schemas, reused by the tools so the limits are written once.
// Each check has its own error message. When a call breaks a rule, the SDK returns that
// message to the model as a tool error ("Input validation error: ... id: <message>"), so
// every message says what was wrong and how to fix the call, not just "Invalid input".
export const noteId = z
  .uuid({ error: "must be a note id from list_notes or create_note, a UUID like 3f1c9a2e-8b4d-4c7a-9e21-5d6f0a1b2c3d. Call list_notes to find the right id." })
  .describe('The note\'s id, as returned by create_note or list_notes, for example "3f1c9a2e-8b4d-4c7a-9e21-5d6f0a1b2c3d".');
export const account = z
  .string({ error: 'must be the customer account name as text, for example "Karachi Foods".' })
  .trim()
  .min(1, { error: 'can\'t be empty. Give the customer account name, for example "Karachi Foods".' })
  .max(80, { error: "is longer than 80 characters. Use the account's usual short name." })
  .describe('The customer account the note is about, for example "Karachi Foods".');
export const kind = z
  .enum(NOTE_KINDS, { error: `must be one of ${NOTE_KINDS.join(", ")}. Use "other" if none fits.` })
  .describe("What kind of contact the note records.");
export const title = z
  .string({ error: "must be a short headline as text." })
  .trim()
  .min(1, { error: "can't be empty. Give the note a short headline." })
  .max(100, { error: "is longer than 100 characters. Shorten the headline and put the details in body." })
  .describe("A short headline for the note, at most 100 characters.");
export const body = z
  .string({ error: "must be the note's text." })
  .trim()
  .min(1, { error: "can't be empty. Give the note's text." })
  .max(2000, { error: "is longer than 2000 characters. Shorten it, or split it into two notes." })
  .describe("The full text of the note, at most 2000 characters.");
export const createdAt = z.string().describe("When the note was created, as an ISO 8601 UTC timestamp.");

export const noteSchema = z.object({ id: noteId, account, kind, title, body, createdAt });
export const noteSummarySchema = noteSchema.omit({ body: true });

export type Note = z.infer<typeof noteSchema>;
export type NoteSummary = z.infer<typeof noteSummarySchema>;
export type NewNote = Pick<Note, "account" | "kind" | "title" | "body">;

const keyFor = (owner: NoteOwner, id: string) => `${ownerPrefix(owner)}${id}`;

export async function createNote(owner: NoteOwner, input: NewNote): Promise<Note> {
  const note: Note = { id: crypto.randomUUID(), ...input, createdAt: new Date().toISOString() };
  const summary: NoteSummary = { id: note.id, account: note.account, kind: note.kind, title: note.title, createdAt: note.createdAt };
  await env.NOTES.put(keyFor(owner, note.id), JSON.stringify(note), { metadata: summary });
  return note;
}

export async function getNote(owner: NoteOwner, id: string): Promise<Note | null> {
  return env.NOTES.get<Note>(keyFor(owner, id), "json");
}

/** Deletes a note and returns it, or returns null when there was no such note. */
export async function deleteNote(owner: NoteOwner, id: string): Promise<Note | null> {
  const note = await getNote(owner, id);
  if (note) await env.NOTES.delete(keyFor(owner, id));
  return note;
}

/** Summaries of the owner's notes (up to MAX_KEYS_SCANNED), newest first. */
export async function listNoteSummaries(owner: NoteOwner): Promise<{ notes: NoteSummary[]; scanLimitReached: boolean }> {
  const notes: NoteSummary[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.NOTES.list<NoteSummary>({ prefix: ownerPrefix(owner), cursor, limit: 1000 });
    for (const key of page.keys) if (key.metadata) notes.push(key.metadata);
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor && notes.length < MAX_KEYS_SCANNED);

  notes.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return { notes, scanLimitReached: cursor !== undefined };
}
