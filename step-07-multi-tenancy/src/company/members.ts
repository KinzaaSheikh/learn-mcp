import { env } from "cloudflare:workers";
import { createAuth } from "../auth";
import type { TenantContext } from "../tenant/context";

/**
 * Company membership changes, made through Better Auth's database adapter (D1).
 *
 * Why not the organization plugin's own endpoints (invite-member, remove-member): they expect a
 * signed-in browser session, and a tool call carries the connector's OAuth token instead. So the
 * tools check the caller's admin role themselves (from the tenant context, read from the
 * membership table on this very request), and write through the same adapter the plugin uses,
 * always for the company in the tenant context, never one named in the input.
 *
 * Accepting an invitation does use the plugin's endpoint, on the server's own signed-in page
 * (/accept-invitation), because there the invitee does have a browser session.
 */

type Ctx = Pick<TenantContext, "orgId" | "userId">;

const INVITATION_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

type User = { id: string; email: string };
type Invitation = { id: string; email: string; role: string; status: string; expiresAt: Date };

async function adapter() {
	// A fresh instance, like every request's (src/auth/index.ts): no state shared across requests.
	return (await createAuth().$context).adapter;
}

async function userByEmail(email: string): Promise<User | null> {
	return (await adapter()).findOne<User>({ model: "user", where: [{ field: "email", value: email }] });
}

async function isMember(orgId: string, userId: string): Promise<boolean> {
	const row = await (await adapter()).findOne<{ id: string }>({
		model: "member",
		where: [
			{ field: "organizationId", value: orgId },
			{ field: "userId", value: userId },
		],
	});
	return row !== null;
}

export type InviteResult =
	| { ok: true; email: string; role: "admin" | "member"; expiresAt: string; acceptUrl: string; renewed: boolean }
	| { ok: false; reason: string };

/** Invites `email` to the caller's company, or renews a pending invitation to it. */
export async function inviteMember(ctx: Ctx, email: string, role: "admin" | "member"): Promise<InviteResult> {
	const db = await adapter();
	const existingUser = await userByEmail(email);
	if (existingUser && (await isMember(ctx.orgId, existingUser.id))) {
		return { ok: false, reason: `${email} is already a member of your company. Nothing was changed.` };
	}

	const expiresAt = new Date(Date.now() + INVITATION_LIFETIME_MS);
	const pending = (
		await db.findMany<Invitation>({
			model: "invitation",
			where: [
				{ field: "organizationId", value: ctx.orgId },
				{ field: "email", value: email },
				{ field: "status", value: "pending" },
			],
		})
	)[0];

	let id: string;
	if (pending) {
		// One open invitation per person: renew it (new role, new expiry) rather than add another.
		await db.update({ model: "invitation", where: [{ field: "id", value: pending.id }], update: { role, expiresAt, inviterId: ctx.userId } });
		id = pending.id;
	} else {
		const created = await db.create<Record<string, unknown>, Invitation>({
			model: "invitation",
			data: { organizationId: ctx.orgId, email, role, status: "pending", expiresAt, createdAt: new Date(), inviterId: ctx.userId },
		});
		id = created.id;
	}
	const acceptUrl = new URL(`/accept-invitation?id=${encodeURIComponent(id)}`, env.BETTER_AUTH_URL).toString();
	return { ok: true, email, role, expiresAt: expiresAt.toISOString(), acceptUrl, renewed: Boolean(pending) };
}

export type RemoveResult = { ok: true; email: string; cancelledInvitations: number } | { ok: false; reason: string };

/**
 * Removes `email` from the caller's company. The member loses access on their very next call,
 * because every request re-reads membership (src/tenant/context.ts); deleting their refresh
 * tokens and consents for this company also stops their AI app from getting a new token for it.
 */
export async function removeMember(ctx: Ctx, email: string): Promise<RemoveResult> {
	const db = await adapter();
	// The same reply whether no such user exists or they just aren't in this company, so the tool
	// can't be used to find out who has an account on the server.
	const notFound = { ok: false as const, reason: `No member of your company has the email ${email}. Check the address with list_company_members.` };

	const user = await userByEmail(email);
	if (user && user.id === ctx.userId) {
		return { ok: false, reason: "You can't remove yourself: that could leave the company with no admin. Ask another admin to remove you." };
	}
	const cancelled = await db.deleteMany({
		model: "invitation",
		where: [
			{ field: "organizationId", value: ctx.orgId },
			{ field: "email", value: email },
			{ field: "status", value: "pending" },
		],
	});
	if (!user || !(await isMember(ctx.orgId, user.id))) {
		return cancelled > 0 ? { ok: true, email, cancelledInvitations: cancelled } : notFound;
	}

	const forThisCompany = [
		{ field: "userId", value: user.id },
		{ field: "referenceId", value: ctx.orgId },
	];
	await db.deleteMany({ model: "member", where: [{ field: "organizationId", value: ctx.orgId }, { field: "userId", value: user.id }] });
	// Refresh tokens and remembered consents for this company, so their AI app must sign in again
	// (and can no longer pick this company).
	await db.deleteMany({ model: "oauthRefreshToken", where: forThisCompany });
	await db.deleteMany({ model: "oauthConsent", where: forThisCompany });
	// Sessions that had this company active forget it; the next sign-in picks one they belong to.
	await env.AUTH_DB.prepare(`update session set activeOrganizationId = null where userId = ? and activeOrganizationId = ?`).bind(user.id, ctx.orgId).run();
	return { ok: true, email, cancelledInvitations: cancelled };
}

export type MyCompany = { id: string; name: string; role: string };

/** Every company the caller belongs to. */
export async function listMyCompanies(ctx: Ctx): Promise<MyCompany[]> {
	const { results } = await env.AUTH_DB.prepare(
		`select o.id as id, o.name as name, m.role as role
		from member m join organization o on o.id = m.organizationId
		where m.userId = ?
		order by o.name
		limit 100`,
	)
		.bind(ctx.userId)
		.all<MyCompany>();
	return results;
}
