import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getIdentity } from "../auth/identity";
import { createNote } from "../notes/store";

/**
 * ⚠️ A DELIBERATELY BAD version of create_note, kept only to compare with the good one
 * (see "Bad tool versus good tool" in NOTES.md). Everything here is a mistake on purpose:
 *
 * - Vague name: "save" says nothing about notes or customers, so tool search and the
 *   model can't tell it apart from any other "save" a user might mean.
 * - No title, no description: the model has to guess what it does and when to call it.
 * - Loose schema: one `data` field of any type, no limits, nothing required inside it.
 * - No annotations: hosts must assume the worst (may change data, may be destructive).
 * - No output schema, and it returns a bare "ok" with no id.
 *
 * It is NOT registered in createServer(), so the deployed server never offers it.
 * To watch a model struggle with it locally, add `registerBadCreateNote(server);` to
 * src/server.ts, run `npm run dev`, try it in the MCP Inspector, then remove the line.
 */
export function registerBadCreateNote(server: McpServer): void {
  server.registerTool(
    "save",
    {
      inputSchema: z.object({ data: z.any() }),
    },
    async ({ data }) => {
      // Whatever arrived (a string, an object, nothing) gets squashed into text.
      const text = typeof data === "string" ? data : JSON.stringify(data ?? "");
      await createNote(getIdentity(), {
        account: "unknown",
        kind: "other",
        title: text.slice(0, 100) || "untitled",
        body: text.slice(0, 2000) || "(empty)",
      });
      return { content: [{ type: "text", text: "ok" }] };
    },
  );
}
