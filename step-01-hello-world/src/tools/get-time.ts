import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const DEFAULT_TIMEZONE = "UTC";

const inputSchema = z.object({
  timezone: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .optional()
    .describe(
      'An IANA timezone name such as "Asia/Karachi", "Europe/London" or "America/New_York". Defaults to UTC.',
    ),
});

const outputSchema = z.object({
  timezone: z.string().describe("The IANA timezone the time is shown in."),
  iso: z.string().describe("The current instant as an ISO 8601 UTC timestamp."),
  local: z.string().describe("The current date and time in that timezone, written for people."),
});

/** True when the runtime knows this IANA timezone name. */
function isValidTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

export function registerGetTime(server: McpServer): void {
  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Return the current date and time, in a given IANA timezone or in UTC if none is given. Use this whenever the user asks what time or date it is somewhere.",
      inputSchema,
      outputSchema,
      // Reads the clock only. Not idempotent, because the answer changes every second.
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ timezone = DEFAULT_TIMEZONE }) => {
      // A recoverable error the model can fix by retrying with a valid name, instead of a thrown exception.
      if (!isValidTimezone(timezone)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `"${timezone}" is not a valid IANA timezone. Use a name like "Asia/Karachi" or "Europe/London", or leave timezone out for UTC.`,
            },
          ],
        };
      }

      const now = new Date();
      const local = new Intl.DateTimeFormat("en-US", {
        timeZone: timezone,
        dateStyle: "full",
        timeStyle: "long",
      }).format(now);
      const output = { timezone, iso: now.toISOString(), local };

      return {
        content: [{ type: "text", text: `It is ${local} (${timezone}).` }],
        structuredContent: output,
      };
    },
  );
}
