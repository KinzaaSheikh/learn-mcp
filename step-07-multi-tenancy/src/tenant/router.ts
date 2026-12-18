import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { withClient } from "../db/client";

/**
 * The tenant router: the one place that turns a company into a database connection
 * (TENANCY.md).
 *
 * - Shared tier (the default, and every company with no row in public.tenants): the shared
 *   Hyperdrive config, HYPERDRIVE, to the shared tables, where row-level security keeps
 *   companies apart.
 * - Enterprise tier: the Hyperdrive config named in the company's tenants row, for example
 *   HYPERDRIVE_ENTERPRISE_DEMO, to that company's own Neon database. Row-level security is on
 *   there too, so a routing mistake still can't show one company another's rows.
 *
 * Tools never call this module. They call forTenant() in src/db/tenant.ts with the tenant
 * context, and the context already carries the company's database binding, so no tool ever
 * learns which tier it is on.
 */

/** Where a company's data lives. */
export type Placement = { tier: "shared" | "enterprise"; databaseBinding: string };

export const SHARED_BINDING = "HYPERDRIVE";
const SHARED: Placement = { tier: "shared", databaseBinding: SHARED_BINDING };

/** Only these names may be used as a database binding: HYPERDRIVE or HYPERDRIVE_<NAME>. */
export const BINDING_NAME = /^HYPERDRIVE(_[A-Z0-9_]+)?$/;

/**
 * The connection string of a Hyperdrive binding, by name. A name that isn't a Hyperdrive
 * binding of this Worker is an error, never a quiet fallback to the shared database: a
 * dedicated company's queries must reach its own database or nothing.
 */
export function connectionStringFor(bindingName: string): string {
	if (!BINDING_NAME.test(bindingName)) throw new Error(`tenant router: "${bindingName}" is not a Hyperdrive binding name`);
	// The binding is looked up by a name read from the database, so env is read as a plain record here.
	const binding = (env as unknown as Record<string, unknown>)[bindingName];
	if (typeof binding !== "object" || binding === null || typeof (binding as { connectionString?: unknown }).connectionString !== "string") {
		throw new Error(`tenant router: this Worker has no Hyperdrive binding named ${bindingName}`);
	}
	return (binding as Hyperdrive).connectionString;
}

/**
 * Opens a transaction on `bindingName`'s database with the company set for that transaction
 * only (book lesson 19.9), runs `work`, and commits, or rolls back if `work` throws.
 *
 * Each transaction writes one log line naming the company and the binding it went through
 * (never a connection string, SQL or rows), so the Worker's logs show which database every
 * company's queries reached: `cf workers tail`, or Observability in the Cloudflare dashboard.
 */
export async function inTenantTransaction<T>(
	bindingName: string,
	orgId: string,
	work: (client: Client) => Promise<T>,
	purpose: "data" | "placement" = "data",
): Promise<T> {
	if (!orgId) throw new Error("tenant router: no company");
	const log = (outcome: "commit" | "rollback") =>
		console.log(JSON.stringify({ event: "tenant_transaction", org_id: orgId, database: bindingName, purpose, outcome }));
	return withClient(connectionStringFor(bindingName), async (client) => {
		await client.query("begin");
		try {
			await client.query("select set_config('app.tenant_id', $1, true)", [orgId]);
			const result = await work(client);
			await client.query("commit");
			log("commit");
			return result;
		} catch (error) {
			// If the connection itself broke, rollback fails too; report the original error.
			await client.query("rollback").catch(() => {});
			log("rollback");
			throw error;
		}
	});
}

/**
 * Reads a company's placement from public.tenants in the shared database, as that company
 * (row-level security lets it see only its own row). No row means the shared tier. Called once
 * per request by src/index.ts, while it builds the tenant context.
 */
export async function lookupPlacement(orgId: string): Promise<Placement> {
	const row = await inTenantTransaction(SHARED_BINDING, orgId, async (client) => {
		const { rows } = await client.query<{ tier: string; database_binding: string | null }>(
			"select tier, database_binding from public.tenants where org_id = $1",
			[orgId],
		);
		return rows[0];
	}, "placement");
	if (!row) return SHARED;
	if (row.tier === "shared") return SHARED;
	if (row.tier === "enterprise" && row.database_binding && BINDING_NAME.test(row.database_binding)) {
		return { tier: "enterprise", databaseBinding: row.database_binding };
	}
	// The table's check constraint makes this unreachable; refuse rather than guess a database.
	throw new Error("tenant router: the company's tenants row is invalid");
}
