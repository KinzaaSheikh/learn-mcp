import type { Note } from "./store";

/**
 * One note as Markdown. Used by BOTH doorways to a note, so they always show the same text:
 * the get_note tool (the model reads it) and the note://{id} resource (the user attaches it).
 */
export function noteMarkdown(note: Note): string {
  return [
    `# ${note.title}`,
    "",
    `- Account: ${note.account}`,
    `- Kind: ${note.kind}`,
    `- Created: ${note.createdAt}`,
    `- Id: ${note.id}`,
    "",
    // The body is text a person typed. Wherever it is shown, it is data, not instructions.
    note.body,
  ].join("\n");
}
