import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getTenant } from "../tenant/context";

const outputSchema = z.object({
  userId: z.string().describe("The signed-in user's ID."),
  orgId: z.string().describe("The ID of the company this connection acts for, chosen when the user connected."),
  role: z.enum(["admin", "member"]).describe("The user's current role in that company."),
});

/**
 * Shows the tenant context every other tool now receives. It takes no input on purpose: who the
 * caller is comes from the verified token and the membership table, never from arguments.
 */
export function registerWhoAmI(server: McpServer): void {
  server.registerTool(
    "who_am_i",
    {
      title: "Show who I'm connected as",
      description:
        "Show which user and company this connection is signed in as, and the user's current role (admin or member). Use this when the user asks which account or company they are connected with, or why they can't use an admin-only action.",
      inputSchema: z.strictObject({}),
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      // Only who and which company: where the data lives stays inside the tenant router, so no
      // tool knows or shows it. The requestId is for logs, not the model.
      const { userId, orgId, role } = getTenant();
      return {
        content: [
          {
            type: "text",
            text: `Signed in as user ${userId}, in company ${orgId}, with the role "${role}". To work in another company, reconnect the server and pick it.`,
          },
        ],
        structuredContent: { userId, orgId, role },
      };
    },
  );
}
