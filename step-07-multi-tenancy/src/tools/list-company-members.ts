import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { getTenant } from "../tenant/context";
import { storeError, toolError } from "./errors";

/** A company has at most 100 members (Better Auth's default limit), so one page always fits. */
const MAX_MEMBERS = 100;

const memberSchema = z.object({
  userId: z.string().describe("The member's user ID."),
  name: z.string().describe("The member's name."),
  email: z.string().describe("The member's email address."),
  role: z.enum(["admin", "member"]).describe("The member's role in the company."),
  joinedAt: z.string().describe("When they joined the company, as an ISO 8601 UTC timestamp."),
});

const outputSchema = z.object({
  members: z.array(memberSchema).describe("Everyone in the caller's company, admins first, then by name."),
  total: z.number().int().describe("How many members the company has."),
});

/**
 * Admin-only: lists the people in the caller's company. It shows a role check at work:
 * the role comes from getTenant(), which read it from the membership table for THIS
 * request, so a demoted admin loses access on their next call. The company is the one in
 * the verified token, so there is no argument that could point at another company.
 */
export function registerListCompanyMembers(server: McpServer): void {
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List everyone in the user's company, with each person's name, email, role (admin or member) and the date they joined. Only company admins may use this; for anyone else it returns a permission error. Use this when an admin asks who is in their company or team, or who the admins are.",
      inputSchema: z.strictObject({}),
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const { orgId, role } = getTenant();
      if (role !== "admin") {
        // The tool equivalent of HTTP 403: the caller is signed in, but not allowed to do this.
        // It says why and what to do, and reveals nothing about the company's members.
        return toolError(
          `403 Forbidden: only company admins can list company members, and your role is "${role}". Ask an admin of your company if you need this list.`,
        );
      }

      let rows: { userId: string; name: string; email: string; role: string; createdAt: string | number }[];
      try {
        const result = await env.AUTH_DB.prepare(
          `select m.userId as userId, u.name as name, u.email as email, m.role as role, m.createdAt as createdAt
           from member m join "user" u on u.id = m.userId
           where m.organizationId = ?
           order by case m.role when 'admin' then 0 else 1 end, u.name
           limit ?`,
        )
          .bind(orgId, MAX_MEMBERS)
          .all<{ userId: string; name: string; email: string; role: string; createdAt: string | number }>();
        rows = result.results;
      } catch (error) {
        return storeError("list_company_members", error, "Nothing was changed. Try the same call again in a moment.");
      }

      const members = rows.map((row) => ({
        userId: row.userId,
        name: row.name,
        email: row.email,
        role: row.role === "admin" ? ("admin" as const) : ("member" as const),
        joinedAt: new Date(row.createdAt).toISOString(),
      }));
      const lines = members.map((m) => `- ${m.name} <${m.email}>: ${m.role}`);
      return {
        content: [{ type: "text", text: `Your company has ${members.length} member${members.length === 1 ? "" : "s"}:\n${lines.join("\n")}` }],
        structuredContent: { members, total: members.length },
      };
    },
  );
}
