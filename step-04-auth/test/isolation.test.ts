import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { callTool, rpc } from "./helpers/mcp";
import { authorize, connectNewUser, signUp } from "./helpers/oauth";

const NOTE = { account: "Karachi Foods", kind: "call", title: "Wants a price list", body: "Called Ali, send the price list on Friday." };

describe("each user sees and changes only their own notes", () => {
	it("keeps another user's note out of reach of get_note, list_notes, delete_note and note:// reads", async () => {
		const ayesha = await connectNewUser("Ayesha");
		const bilal = await connectNewUser("Bilal");

		const created = await callTool(ayesha.accessToken, "create_note", NOTE);
		const id = created.result?.structuredContent?.id as string;
		expect(id).toBeTypeOf("string");

		// Bilal knows the id, but it isn't under his key prefix, so it simply doesn't exist for him.
		const read = await callTool(bilal.accessToken, "get_note", { id });
		expect(read.result?.isError).toBe(true);

		const list = await callTool(bilal.accessToken, "list_notes", {});
		expect(list.result?.structuredContent?.notes).toEqual([]);

		const deleted = await callTool(bilal.accessToken, "delete_note", { id });
		expect(deleted.result?.isError).toBe(true);

		const resource = await rpc(bilal.accessToken, "resources/read", { uri: `note://${id}` });
		expect(resource.error).toBeDefined();

		// And Ayesha's note is untouched.
		const mine = await callTool(ayesha.accessToken, "get_note", { id });
		expect(mine.result?.structuredContent?.title).toBe(NOTE.title);
	});

	it("separates two users in the same company too", async () => {
		const admin = await connectNewUser("Admin");
		// A colleague who joins the admin's company as a member.
		// (Invitations come later; here we move their membership in the database directly.)
		const email = `colleague-${crypto.randomUUID()}@example.com`;
		const colleagueCookie = await signUp(email, "Colleague");
		const colleagueId = (await env.AUTH_DB.prepare(`select id from "user" where email = ?`).bind(email).first<{ id: string }>())!.id;
		await env.AUTH_DB.prepare(`delete from member where userId = ?`).bind(colleagueId).run();
		await env.AUTH_DB.prepare(`insert into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, 'member', ?)`)
			.bind(crypto.randomUUID(), admin.orgId, colleagueId, new Date().toISOString())
			.run();
		await env.AUTH_DB.prepare(`update session set activeOrganizationId = ? where userId = ?`).bind(admin.orgId, colleagueId).run();
		const colleague = await authorize(colleagueCookie);
		expect(colleague.claims.org_id).toBe(admin.orgId);

		const created = await callTool(admin.accessToken, "create_note", NOTE);
		const id = created.result?.structuredContent?.id as string;
		const read = await callTool(colleague.accessToken, "get_note", { id });
		expect(read.result?.isError).toBe(true);
	});

	it("stores notes under org:<orgId>:user:<userId>:note:<noteId>", async () => {
		const user = await connectNewUser("Key Check");
		const created = await callTool(user.accessToken, "create_note", NOTE);
		const id = created.result?.structuredContent?.id as string;
		const { keys } = await env.NOTES.list({ prefix: `org:${user.orgId}:user:${user.userId}:note:` });
		expect(keys.map((k) => k.name)).toEqual([`org:${user.orgId}:user:${user.userId}:note:${id}`]);
	});
});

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
