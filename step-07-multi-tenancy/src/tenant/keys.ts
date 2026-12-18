import type { TenantContext } from "./context";

/**
 * Names that carry the company (book lesson 18.12). Anything shared between requests, such
 * as a KV key, a Durable Object, a cache entry or a queue message, is named or stamped from
 * the tenant context with these helpers, never built by hand and never from tool input. Two
 * companies then can't share an entry, even if a tool asks for the same name.
 */

/** No ":" in a company or user ID, so a prefix built from them can't be forged. */
function checkId(kind: string, id: string): string {
	if (!id || id.includes(":")) throw new Error(`tenant helpers: invalid ${kind} ID`);
	return id;
}

/**
 * A Workers KV key for this company: tenantKey(ctx, "settings") gives "org:<orgId>:settings".
 * The parts come after the company, so whatever they contain, the key stays inside it.
 */
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
	if (parts.length === 0 || parts.some((part) => part === "")) {
		throw new Error("tenantKey needs at least one non-empty part after the company");
	}
	return ["org", checkId("company", ctx.orgId), ...parts].join(":");
}

/**
 * A Durable Object name (from step 11). Per-user state by default:
 * "org:<orgId>:user:<userId>". Company-wide state, such as a quota every user shares:
 * tenantObjectName(ctx, "company") gives "org:<orgId>".
 */
export function tenantObjectName(ctx: Pick<TenantContext, "orgId" | "userId">, scope: "user" | "company" = "user"): string {
	const org = `org:${checkId("company", ctx.orgId)}`;
	return scope === "company" ? org : `${org}:user:${checkId("user", ctx.userId)}`;
}

/**
 * What every queue message, Workflow run, task and event carries (steps 12 to 15). The
 * handler that picks it up re-checks this user's membership and role in this company before
 * it touches data, because the work may run long after the request, and the user may have
 * been removed or demoted since.
 */
export type TenantEnvelope = { orgId: string; userId: string; requestId: string };

/** The envelope for work started by this request. The role is left out on purpose: it is re-read when the work runs. */
export function tenantEnvelope(ctx: Pick<TenantContext, "orgId" | "userId" | "requestId">): TenantEnvelope {
	return { orgId: checkId("company", ctx.orgId), userId: checkId("user", ctx.userId), requestId: ctx.requestId };
}
