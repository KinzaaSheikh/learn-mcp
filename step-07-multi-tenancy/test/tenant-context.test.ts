import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { callTool, rpc } from "./helpers/mcp";
import { connectNewUser } from "./helpers/oauth";

// Negative tests for the tenant context (step 7, prompt 3). The company comes only from the
// verified token; membership and role are re-read on every request; no tool takes a company
// or user as input.

describe("membership and role are checked on every request", () => {
	it("refuses a removed member's still-valid token on a data tool", async () => {
		const user = await connectNewUser("Removed");
		const before = await callTool(user.accessToken, "list_orders", {});
		expect(before.result?.isError).toBeFalsy();

		await env.AUTH_DB.prepare(`delete from member where userId = ? and organizationId = ?`).bind(user.userId, user.orgId).run();

		const after = await callTool(user.accessToken, "list_orders", {});
		expect(after.result).toBeUndefined();
		expect(after.error?.message).toContain("no longer a member");
	});

	it("refuses an admin tool to an admin demoted after connecting, with the same token", async () => {
		const user = await connectNewUser("Demoted");
		const asAdmin = await callTool(user.accessToken, "list_company_members");
		expect(asAdmin.result?.isError).toBeFalsy();

		await env.AUTH_DB.prepare(`update member set role = 'member' where userId = ? and organizationId = ?`).bind(user.userId, user.orgId).run();

		const asMember = await callTool(user.accessToken, "list_company_members");
		expect(asMember.result?.isError).toBe(true);
		expect(asMember.result?.content?.[0]?.text).toContain("403 Forbidden");
		expect(asMember.result?.structuredContent).toBeUndefined();
	});
});

describe("no tool takes a company or user as input", () => {
	it("lists no input property that names a company, user or tenant, and allows no extra properties", async () => {
		const user = await connectNewUser("Lister");
		const reply = await rpc(user.accessToken, "tools/list");
		const tools = reply.result?.tools as { name: string; inputSchema: { properties?: Record<string, unknown>; additionalProperties?: unknown } }[];
		expect(tools.length).toBeGreaterThan(0);
		for (const tool of tools) {
			const names = Object.keys(tool.inputSchema.properties ?? {});
			expect(names.filter((name) => /org|user|company|tenant|member/i.test(name)), tool.name).toEqual([]);
			expect(tool.inputSchema.additionalProperties, tool.name).toBe(false);
		}
	});

	it.each([
		["list_orders", { org_id: "OTHER" }],
		["get_sales_summary", { group_by: "month", orgId: "OTHER" }],
		["describe_schema", { company: "OTHER" }],
		["who_am_i", { user_id: "OTHER" }],
	])("refuses %s called with an argument naming another company or user", async (tool, args) => {
		const victim = await connectNewUser("Victim");
		const attacker = await connectNewUser("Attacker");
		const named = Object.fromEntries(Object.entries(args).map(([k, v]) => [k, v === "OTHER" ? (k.startsWith("user") ? victim.userId : victim.orgId) : v]));

		const reply = await callTool(attacker.accessToken, tool, named);
		// Refused outright (a protocol error or a tool error), never run with the argument ignored.
		expect(reply.error ?? reply.result?.isError).toBeTruthy();
		expect(JSON.stringify(reply)).not.toContain(`"orgId":"${victim.orgId}"`);
	});

	it("still answers for the token's company when called without such arguments", async () => {
		const user = await connectNewUser("Plain");
		const reply = await callTool(user.accessToken, "who_am_i");
		expect(reply.result?.structuredContent).toEqual({ userId: user.userId, orgId: user.orgId, role: "admin" });
	});
});
