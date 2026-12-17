import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { withClient } from "./client";

/** The company a piece of work runs for. Only ever from the verified token (getIdentity()). */
export type TenantContext = { orgId: string };

/**
 * The one door from a tool to the business database (book lesson 19.9).
 *
 * It opens a connection through Hyperdrive, starts a transaction, sets the company for that
 * transaction only, runs `work`, and commits. If `work` throws, it rolls back, so a tool's
 * writes happen together or not at all.
 *
 * Why per transaction: Hyperdrive shares its real connections to Neon between requests. A
 * company set for the SESSION (set_config(..., false), or SET) would stay on that connection
 * and the next request, perhaps another company's, would inherit it. The third argument of
 * set_config, true, makes it last only until COMMIT or ROLLBACK, like SET LOCAL.
 *
 * Why a parameter: set_config('app.tenant_id', $1, true) sends the company as a bound value,
 * never pasted into the SQL text, so no company ID can change what the statement does. (SET
 * LOCAL can't take a parameter at all, which is why set_config is used.)
 *
 * Row-level security (migration 0008) then hides every row of every other company, and a
 * query run outside this helper has no company set, so it sees nothing: it fails closed.
 */
export async function forTenant<T>(ctx: TenantContext, work: (client: Client) => Promise<T>): Promise<T> {
	if (!ctx.orgId) throw new Error("forTenant: no company in the context");
	return withClient(env.HYPERDRIVE.connectionString, async (client) => {
		await client.query("begin");
		try {
			await client.query("select set_config('app.tenant_id', $1, true)", [ctx.orgId]);
			const result = await work(client);
			await client.query("commit");
			return result;
		} catch (error) {
			// If the connection itself broke, rollback fails too; the transaction is gone either
			// way, so report the original error, not the rollback's.
			await client.query("rollback").catch(() => {});
			throw error;
		}
	});
}
