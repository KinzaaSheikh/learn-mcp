import { getMcpAuthContext } from "agents/mcp/server";
import { z } from "zod";

/**
 * Who is calling a tool: the signed-in user, the company they chose when they connected,
 * and their role in that company right now.
 *
 * Where each part comes from matters:
 * - userId: the token's `sub` claim. The token's signature, issuer, audience and expiry
 *   were checked by requireMcpAuth before we get here.
 * - orgId: the token's `org_id` claim, fixed when the user connected the client. Never a
 *   tool argument, so a caller can't ask for another company's data.
 * - role: NOT from the token. It is read from the membership table on every request, so
 *   removing or demoting someone takes effect on their very next call.
 */
export const IdentitySchema = z.object({
	userId: z.string().min(1),
	orgId: z.string().min(1),
	role: z.enum(["admin", "member"]),
});
export type Identity = z.infer<typeof IdentitySchema>;

/** The token claims we rely on. Anything else in the token is ignored. */
const TokenClaimsSchema = z.object({
	sub: z.string().min(1),
	org_id: z.string().min(1),
});

export type IdentityResult = { ok: true; identity: Identity } | { ok: false; reason: string };

/**
 * Turns verified token claims into an Identity, checking the user's current membership.
 * Returns a reason instead of throwing, so the caller can answer with a clear 403.
 */
export async function resolveIdentity(db: D1Database, claims: unknown): Promise<IdentityResult> {
	const parsed = TokenClaimsSchema.safeParse(claims);
	if (!parsed.success) {
		return { ok: false, reason: "The access token has no user or company. Reconnect the server to sign in again." };
	}
	const { sub: userId, org_id: orgId } = parsed.data;

	const membership = await db
		.prepare(`select role from member where userId = ? and organizationId = ?`)
		.bind(userId, orgId)
		.first<{ role: string }>();
	if (!membership) {
		return { ok: false, reason: "You are no longer a member of the company this connection is for." };
	}

	const role = IdentitySchema.shape.role.safeParse(membership.role);
	if (!role.success) {
		return { ok: false, reason: `Your role "${membership.role}" isn't one this server supports.` };
	}
	return { ok: true, identity: { userId, orgId, role: role.data } };
}

/**
 * Reads the caller's identity inside a tool, resource or prompt handler.
 *
 * src/index.ts resolves the identity once per request and hands it to the MCP handler as
 * its auth context; the handler keeps it available for everything that request runs.
 * Throws if it's missing, which only happens if /mcp was somehow reached without auth:
 * failing loudly is safer than running a tool for nobody.
 */
export function getIdentity(): Identity {
	const parsed = IdentitySchema.safeParse(getMcpAuthContext()?.props);
	if (!parsed.success) {
		throw new Error("No signed-in user for this request.");
	}
	return parsed.data;
}
