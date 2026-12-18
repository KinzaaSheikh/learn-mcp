import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { withClient } from "../src/db/client";
import { adminUrl, enterpriseAdminUrl } from "./helpers/db";
import { callTool } from "./helpers/mcp";
import { authorize, BASE, connectNewUser, signUp } from "./helpers/oauth";

// The company tools (step 7, prompt 5): list_my_companies, get/update_company_settings,
// invite_member and remove_member, plus the invitation page's rule and the company picker.

const worker = exports.default!;
const text = (reply: { result?: { content?: { text: string }[] } }) => reply.result?.content?.[0]?.text ?? "";

async function demote(userId: string, orgId: string): Promise<void> {
	await env.AUTH_DB.prepare(`update member set role = 'member' where userId = ? and organizationId = ?`).bind(userId, orgId).run();
}

/** What the /accept-invitation page sends, as the signed-in invitee. */
async function accept(cookie: string, invitationId: string): Promise<Response> {
	return worker.fetch(`${BASE}/api/auth/organization/accept-invitation`, {
		method: "POST",
		headers: { "content-type": "application/json", origin: BASE, cookie },
		body: JSON.stringify({ invitationId }),
	});
}

function invitationIdFrom(acceptUrl: string): string {
	return new URL(acceptUrl).searchParams.get("id")!;
}

async function verifyEmail(email: string): Promise<void> {
	await env.AUTH_DB.prepare(`update "user" set emailVerified = 1 where email = ?`).bind(email).run();
}

describe("list_my_companies", () => {
	it("lists the user's one company as this connection's, with no reconnect advice", async () => {
		const user = await connectNewUser("Solo");
		const reply = await callTool(user.accessToken, "list_my_companies");
		const companies = reply.result?.structuredContent?.companies as { id: string; current: boolean; role: string }[];
		expect(companies).toEqual([expect.objectContaining({ id: user.orgId, current: true, role: "admin" })]);
		expect(text(reply)).not.toMatch(/reconnect/);
	});

	it("lists every company for a user in two, marks this connection's, and says to reconnect to switch", async () => {
		const owner = await connectNewUser("Second Co Owner");
		const user = await connectNewUser("Two Hats");
		await env.AUTH_DB.prepare(`insert into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, 'member', ?)`)
			.bind(crypto.randomUUID(), owner.orgId, user.userId, new Date().toISOString())
			.run();

		const reply = await callTool(user.accessToken, "list_my_companies");
		const companies = reply.result?.structuredContent?.companies as { id: string; current: boolean }[];
		expect(companies.map((c) => c.id).sort()).toEqual([owner.orgId, user.orgId].sort());
		expect(companies.find((c) => c.current)?.id).toBe(user.orgId);
		expect(text(reply)).toMatch(/disconnect and reconnect/);
		// Still the same company after asking: nothing switched.
		expect((await callTool(user.accessToken, "who_am_i")).result?.structuredContent?.orgId).toBe(user.orgId);
	});
});

describe("company settings", () => {
	const full = { currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 50000 };

	it("says plainly when there are none yet, to any member", async () => {
		const user = await connectNewUser("Fresh Co");
		await demote(user.userId, user.orgId);
		const reply = await callTool(user.accessToken, "get_company_settings");
		expect(reply.result?.structuredContent).toEqual({ settings: null });
		expect(text(reply)).toMatch(/no settings yet/);
	});

	it("refuses a member's update with a 403 and changes nothing", async () => {
		const user = await connectNewUser("Member Co");
		await demote(user.userId, user.orgId);
		const reply = await callTool(user.accessToken, "update_company_settings", full);
		expect(reply.result?.isError).toBe(true);
		expect(text(reply)).toContain("403 Forbidden");
		expect((await callTool(user.accessToken, "get_company_settings")).result?.structuredContent).toEqual({ settings: null });
	});

	it("needs all three settings the first time, because there is no shared default", async () => {
		const admin = await connectNewUser("Partial Co");
		const reply = await callTool(admin.accessToken, "update_company_settings", { currency: "USD" });
		expect(reply.result?.isError).toBe(true);
		expect(text(reply)).toMatch(/set all three the first time/);
	});

	it("saves an admin's settings, caches them under org:<orgId>:settings, and clears the cache on update", async () => {
		const admin = await connectNewUser("Settings Co");
		const key = `org:${admin.orgId}:settings`;

		const saved = await callTool(admin.accessToken, "update_company_settings", full);
		expect(saved.result?.isError, text(saved)).toBeFalsy();
		expect(saved.result?.structuredContent?.settings).toMatchObject({ currency: "PKR", fiscal_year_start_month: 7, sales_threshold: "50000.00" });

		await callTool(admin.accessToken, "get_company_settings");
		expect(await env.CACHE.get(key, "json")).toMatchObject({ currency: "PKR" });

		const changed = await callTool(admin.accessToken, "update_company_settings", { currency: "usd" });
		expect(changed.result?.structuredContent?.settings).toMatchObject({ currency: "USD", fiscal_year_start_month: 7 });
		expect(await env.CACHE.get(key)).toBeNull();
		expect((await callTool(admin.accessToken, "get_company_settings")).result?.structuredContent?.settings).toMatchObject({ currency: "USD" });
	});

	it("never shows one company's settings to another, from Neon or from the cache", async () => {
		const a = await connectNewUser("Settings A");
		const b = await connectNewUser("Settings B");
		await callTool(a.accessToken, "update_company_settings", full);
		await callTool(a.accessToken, "get_company_settings"); // fills A's cache entry
		expect((await callTool(b.accessToken, "get_company_settings")).result?.structuredContent).toEqual({ settings: null });
		expect(await env.CACHE.get(`org:${b.orgId}:settings`)).toBeNull();
	});

	it("keeps an enterprise company's settings in its own database", async () => {
		const ent = await connectNewUser("Enterprise Settings");
		await withClient(adminUrl(), (client) =>
			client.query("insert into public.tenants (org_id, tier, database_binding) values ($1, 'enterprise', 'HYPERDRIVE_ENTERPRISE_DEMO')", [ent.orgId]),
		);
		await callTool(ent.accessToken, "update_company_settings", full);
		const count = (url: string) =>
			withClient(url, async (client) => (await client.query("select count(*)::int as n from public.company_settings where org_id = $1", [ent.orgId])).rows[0].n);
		expect(await count(enterpriseAdminUrl())).toBe(1);
		expect(await count(adminUrl())).toBe(0);
	});
});

describe("invite_member and accepting", () => {
	it("refuses a member with a 403", async () => {
		const user = await connectNewUser("Not Admin");
		await demote(user.userId, user.orgId);
		const reply = await callTool(user.accessToken, "invite_member", { email: "someone@example.com" });
		expect(reply.result?.isError).toBe(true);
		expect(text(reply)).toContain("403 Forbidden");
	});

	it("returns an accept link for the company in the token, and renews rather than duplicates", async () => {
		const admin = await connectNewUser("Inviter");
		const email = `invitee-${crypto.randomUUID()}@example.com`;
		const first = await callTool(admin.accessToken, "invite_member", { email: email.toUpperCase(), role: "member" });
		expect(first.result?.isError, text(first)).toBeFalsy();
		expect(first.result?.structuredContent).toMatchObject({ email, role: "member", renewed: false });
		expect(text(first)).toMatch(/sends no email/);

		const again = await callTool(admin.accessToken, "invite_member", { email, role: "admin" });
		expect(again.result?.structuredContent).toMatchObject({ role: "admin", renewed: true });
		const rows = await env.AUTH_DB.prepare(`select organizationId, role from invitation where email = ? and status = 'pending'`).bind(email).all();
		expect(rows.results).toEqual([{ organizationId: admin.orgId, role: "admin" }]);
	});

	it("refuses to invite someone who is already a member", async () => {
		const admin = await connectNewUser("Already");
		const self = await env.AUTH_DB.prepare(`select email from "user" where id = ?`).bind(admin.userId).first<{ email: string }>();
		const reply = await callTool(admin.accessToken, "invite_member", { email: self!.email });
		expect(reply.result?.isError).toBe(true);
		expect(text(reply)).toMatch(/already a member/);
	});

	it("lets only the invited, verified email accept, and the new member then picks the company when connecting", async () => {
		const admin = await connectNewUser("Hiring Co");
		const email = `new-hire-${crypto.randomUUID()}@example.com`;
		const invite = await callTool(admin.accessToken, "invite_member", { email });
		const id = invitationIdFrom(invite.result?.structuredContent?.accept_url as string);

		// Someone else, even verified, can't accept it.
		const otherEmail = `other-${crypto.randomUUID()}@example.com`;
		const otherCookie = await signUp(otherEmail);
		await verifyEmail(otherEmail);
		expect((await accept(otherCookie, id)).status).toBe(403);

		// The invited address, but not verified: refused, because the server sent no email to prove it.
		const cookie = await signUp(email, "New Hire");
		const unverified = await accept(cookie, id);
		expect(unverified.status).toBe(403);
		expect(await unverified.text()).toMatch(/verif/i);

		// Verified (as an operator would, with npm run user:verify): accepted.
		await verifyEmail(email);
		expect((await accept(cookie, id)).status).toBe(200);
		const membership = await env.AUTH_DB.prepare(`select role from member m join "user" u on u.id = m.userId where u.email = ? and m.organizationId = ?`)
			.bind(email, admin.orgId)
			.first<{ role: string }>();
		expect(membership?.role).toBe("member");

		// Now in two companies (their own and Hiring Co): connecting goes through the picker, and the
		// token speaks for the company they picked.
		const { claims } = await authorize(cookie, `${BASE}/mcp`, admin.orgId);
		expect(claims.org_id).toBe(admin.orgId);
	});

	it("refuses a pick of a company the user doesn't belong to", async () => {
		const outsider = await connectNewUser("Outsider");
		const user = await connectNewUser("Picker");
		await env.AUTH_DB.prepare(`insert into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, 'member', ?)`)
			.bind(crypto.randomUUID(), outsider.orgId, user.userId, new Date().toISOString())
			.run();
		const stranger = await connectNewUser("Stranger");
		await expect(authorize(user.cookie, `${BASE}/mcp`, stranger.orgId)).rejects.toThrow(/picking a company failed/);
	});
});

describe("remove_member", () => {
	async function addMember(orgId: string): Promise<{ accessToken: string; email: string }> {
		const email = `member-${crypto.randomUUID()}@example.com`;
		const cookie = await signUp(email, "To Be Removed");
		const userId = (await env.AUTH_DB.prepare(`select id from "user" where email = ?`).bind(email).first<{ id: string }>())!.id;
		await env.AUTH_DB.prepare(`insert into member (id, organizationId, userId, role, createdAt) values (?, ?, ?, 'member', ?)`)
			.bind(crypto.randomUUID(), orgId, userId, new Date().toISOString())
			.run();
		const { accessToken } = await authorize(cookie, `${BASE}/mcp`, orgId);
		return { accessToken, email };
	}

	it("refuses a member with a 403", async () => {
		const admin = await connectNewUser("Remover Co");
		const member = await addMember(admin.orgId);
		const reply = await callTool(member.accessToken, "remove_member", { email: "anyone@example.com" });
		expect(reply.result?.isError).toBe(true);
		expect(text(reply)).toContain("403 Forbidden");
	});

	it("removes a member, who loses access on their very next call with the same token", async () => {
		const admin = await connectNewUser("Remover Co 2");
		const member = await addMember(admin.orgId);
		expect((await callTool(member.accessToken, "who_am_i")).result?.structuredContent?.orgId).toBe(admin.orgId);

		const removed = await callTool(admin.accessToken, "remove_member", { email: member.email });
		expect(removed.result?.isError, text(removed)).toBeFalsy();

		const after = await callTool(member.accessToken, "who_am_i");
		expect(after.error?.message).toContain("no longer a member");
		const tokens = await env.AUTH_DB.prepare(
			`select count(*) as n from oauthRefreshToken t join "user" u on u.id = t.userId where u.email = ? and t.referenceId = ?`,
		)
			.bind(member.email, admin.orgId)
			.first<{ n: number }>();
		expect(tokens?.n).toBe(0);
	});

	it("won't let an admin remove themselves", async () => {
		const admin = await connectNewUser("Self Remover");
		const self = await env.AUTH_DB.prepare(`select email from "user" where id = ?`).bind(admin.userId).first<{ email: string }>();
		const reply = await callTool(admin.accessToken, "remove_member", { email: self!.email });
		expect(reply.result?.isError).toBe(true);
		expect(text(reply)).toMatch(/can't remove yourself/);
	});

	it("gives the same answer for an unknown email and someone in another company", async () => {
		const admin = await connectNewUser("Same Answer Co");
		const elsewhere = await connectNewUser("Elsewhere");
		const elsewhereEmail = (await env.AUTH_DB.prepare(`select email from "user" where id = ?`).bind(elsewhere.userId).first<{ email: string }>())!.email;

		const unknown = text(await callTool(admin.accessToken, "remove_member", { email: "nobody-at-all@example.com" }));
		const other = text(await callTool(admin.accessToken, "remove_member", { email: elsewhereEmail }));
		expect(other.replace(elsewhereEmail, "X")).toBe(unknown.replace("nobody-at-all@example.com", "X"));
		// And the other company's member is untouched.
		expect((await callTool(elsewhere.accessToken, "who_am_i")).result?.structuredContent?.orgId).toBe(elsewhere.orgId);
	});
});
