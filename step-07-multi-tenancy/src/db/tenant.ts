import type { Client } from "pg";
import type { TenantContext } from "../tenant/context";
import { inTenantTransaction } from "../tenant/router";

/**
 * The one door from a tool to the business database (book lesson 19.9).
 *
 * A tool passes the tenant context from getTenant() and the work to run. The tenant router
 * (src/tenant/router.ts) opens a connection to the database the context names: the shared
 * Hyperdrive config for shared-tier companies, or the company's own Hyperdrive config for an
 * enterprise company. It starts a transaction, sets the company for that transaction only,
 * runs `work`, and commits. If `work` throws, it rolls back, so a tool's writes happen
 * together or not at all.
 *
 * Why per transaction: Hyperdrive shares its real connections to Neon between requests. A
 * company set for the SESSION (set_config(..., false), or SET) would stay on that connection
 * and the next request, perhaps another company's, would inherit it. The third argument of
 * set_config, true, makes it last only until COMMIT or ROLLBACK, like SET LOCAL.
 *
 * Why a parameter: set_config('app.tenant_id', $1, true) sends the company as a bound value,
 * never pasted into the SQL text, so no company ID can change what the statement does.
 *
 * Row-level security then hides every row of every other company, in the shared database and
 * in each dedicated one, and a query run outside this helper has no company set, so it sees
 * nothing: it fails closed.
 *
 * Tools don't know which tier they are on: they pass the whole context, never a binding name.
 */
export async function forTenant<T>(ctx: Pick<TenantContext, "orgId" | "databaseBinding">, work: (client: Client) => Promise<T>): Promise<T> {
	if (!ctx.orgId) throw new Error("forTenant: no company in the context");
	return inTenantTransaction(ctx.databaseBinding, ctx.orgId, work);
}
