import { getMcpAuthContext } from "agents/mcp/server";
import { z } from "zod";
import { BINDING_NAME, type Placement } from "./router";

/**
 * The tenant context: who is calling, for which company, with what role, on which tier.
 * src/index.ts resolves it ONCE per request, and every tool, resource and prompt reads it
 * with getTenant(). Nothing else in the server decides which company a call is for.
 *
 * Where each part comes from matters (book lesson 18.10):
 * - userId: the token's `sub` claim. requireMcpAuth has already checked the token's
 *   signature, issuer, audience and expiry.
 * - orgId: the token's `org_id` claim, fixed when the user picked a company on the consent
 *   screen. A token speaks for one company for its whole life. Never a tool argument, a
 *   header, the URL or anything the model writes. To work in another company, reconnect.
 * - role: NOT from the token. It is read from the membership table on every request, so a
 *   removed member or a demoted admin loses access on their very next call, even though their
 *   token is still valid. Membership decides WHICH company's data a call may touch; the role
 *   decides WHAT the call may do there.
 * - tier and databaseBinding: where the company's data lives, read from public.tenants by the
 *   tenant router (src/tenant/router.ts). "shared" is the shared tables with row-level
 *   security (binding HYPERDRIVE); "enterprise" is the company's own Neon database (its own
 *   HYPERDRIVE_* binding). See TENANCY.md. Only forTenant() uses them: no tool reads either.
 * - requestId: made here, once per request, so logs and later background work (the
 *   TenantEnvelope in ./keys.ts) can be traced back to this call.
 */
export const TIERS = ["shared", "enterprise"] as const;

export const TenantContextSchema = z.object({
	userId: z.string().min(1),
	// No ":" in a company ID, so tenantKey()'s "org:<orgId>:" prefix can't be forged.
	orgId: z.string().min(1).regex(/^[^:]+$/),
	role: z.enum(["admin", "member"]),
	tier: z.enum(TIERS),
	databaseBinding: z.string().regex(BINDING_NAME),
	requestId: z.string().min(1),
});
export type TenantContext = z.infer<typeof TenantContextSchema>;

/** The token claims we rely on. Anything else in the token is ignored. */
const TokenClaimsSchema = z.object({
	sub: z.string().min(1),
	org_id: z.string().min(1),
});

export type TenantResult = { ok: true; tenant: TenantContext } | { ok: false; reason: string };

/**
 * Turns verified token claims into a TenantContext, checking the user's membership and role
 * in that company right now. Returns a reason instead of throwing, so the caller can answer
 * with a clear 403.
 */
export async function resolveTenant(
	db: D1Database,
	claims: unknown,
	requestId: string,
	placementOf: (orgId: string) => Promise<Placement>,
): Promise<TenantResult> {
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

	const role = TenantContextSchema.shape.role.safeParse(membership.role);
	if (!role.success) {
		return { ok: false, reason: `Your role "${membership.role}" isn't one this server supports.` };
	}

	// Only after membership is confirmed: a non-member never causes a database lookup.
	const { tier, databaseBinding } = await placementOf(orgId);
	const tenant = TenantContextSchema.safeParse({ userId, orgId, role: role.data, tier, databaseBinding, requestId });
	if (!tenant.success) {
		return { ok: false, reason: "The company in this connection isn't valid. Reconnect the server to sign in again." };
	}
	return { ok: true, tenant: tenant.data };
}

/**
 * Reads the caller's tenant context inside a tool, resource or prompt handler.
 *
 * src/index.ts hands the resolved context to the MCP handler as its auth context, which keeps
 * it for everything this request runs. It is never stored in a module-level variable, because
 * a Worker copy serves many companies' requests. Throws if it's missing, which only happens if
 * /mcp was somehow reached without auth: failing loudly is safer than running a tool for nobody.
 */
export function getTenant(): TenantContext {
	const parsed = TenantContextSchema.safeParse(getMcpAuthContext()?.props);
	if (!parsed.success) {
		throw new Error("No tenant context for this request.");
	}
	return parsed.data;
}
