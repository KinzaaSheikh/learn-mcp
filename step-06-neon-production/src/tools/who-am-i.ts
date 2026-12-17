import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getIdentity } from "../auth/identity";

const outputSchema = z.object({
  userId: z.string().describe("The signed-in user's ID."),
  orgId: z.string().describe("The ID of the company this connection acts for, chosen when the user connected."),
  role: z.enum(["admin", "member"]).describe("The user's current role in that company."),
});

/**
 * Shows the identity every other tool now receives. It takes no input on purpose: who the
 * caller is comes from the verified token and the membership table, never from arguments.
 */
export function registerWhoAmI(server: McpServer): void {
  server.registerTool(
    "who_am_i",
    {
      title: "Show who I'm connected as",
      description:
        "Show which user and company this connection is signed in as, and the user's current role (admin or member). Use this when the user asks which account or company they are connected with, or why they can't use an admin-only action.",
      inputSchema: z.object({}),
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const identity = getIdentity();
      return {
        content: [
          {
            type: "text",
            text: `Signed in as user ${identity.userId}, in company ${identity.orgId}, with the role "${identity.role}".`,
          },
        ],
        structuredContent: identity,
      };
    },
  );
}
