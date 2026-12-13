import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { callTool } from "./helpers/mcp";
import { connectNewUser } from "./helpers/oauth";

describe("list_company_members is admin-only", () => {
	it("returns a clear 403-style error to a member", async () => {
		const user = await connectNewUser("Member");
		await env.AUTH_DB.prepare(`update member set role = 'member' where userId = ?`).bind(user.userId).run();

		const reply = await callTool(user.accessToken, "list_company_members");
		expect(reply.result?.isError).toBe(true);
		expect(reply.result?.content?.[0]?.text).toContain("403 Forbidden");
		expect(reply.result?.content?.[0]?.text).toContain('your role is "member"');
	});

	it("lists the company's members for an admin, and only that company", async () => {
		const admin = await connectNewUser("Zainab");
		await connectNewUser("Someone Elsewhere");

		const reply = await callTool(admin.accessToken, "list_company_members");
		expect(reply.result?.isError).toBeFalsy();
		const members = reply.result?.structuredContent?.members as { userId: string; role: string; joinedAt: string }[];
		expect(members).toHaveLength(1);
		expect(members[0]).toMatchObject({ userId: admin.userId, role: "admin" });
		expect(new Date(members[0]!.joinedAt).getUTCFullYear()).toBeGreaterThanOrEqual(2026);
	});
});
