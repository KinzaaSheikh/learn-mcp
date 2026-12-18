import { Client, types } from "pg";
import { safeError } from "./safe-error";

// A Postgres DATE has no time zone, but pg turns it into a JavaScript Date at local midnight,
// which then prints as the day before anywhere east of UTC (2025-12-01 became
// 2025-11-30T19:00Z in Pakistan). Keep dates as the plain "YYYY-MM-DD" text Postgres sends.
// 1082 is Postgres's type ID for DATE. This is configuration, not request data, so setting it
// once for the whole Worker is fine.
types.setTypeParser(1082, (value) => value);

/**
 * Runs `work` with a Postgres connection that belongs to this request alone, then closes it.
 *
 * Why a new connection per request: a Worker keeps nothing in memory between requests
 * (book lesson 17.4), and any copy of the Worker may answer the next call, so there is no
 * pool here to share. The connection string is env.HYPERDRIVE.connectionString: opening this
 * "connection" only reaches Hyperdrive nearby, which hands the query to one of the warm
 * connections it keeps open to Neon. So it is cheap, but those Neon connections are shared
 * between requests, which is why nothing may be set per session: the company is set per
 * transaction only (book lesson 19.9).
 *
 * Tools never call this directly: they go through forTenant() in ./tenant.ts, which asks the tenant router
 * (src/tenant/router.ts) for the company's database, opens a transaction and sets the company for
 * row-level security. Only tests and the router use it.
 */
export async function withClient<T>(databaseUrl: string, work: (client: Client) => Promise<T>): Promise<T> {
	const client = new Client({ connectionString: databaseUrl });
	// Without a listener, a connection that drops (Neon restarts, the network blips) emits an
	// "error" event nobody handles, which crashes the request as an unhandled error. With it,
	// the problem is logged and the query that was waiting fails normally, so the tool can
	// return a clear, recoverable error instead.
	client.on("error", (error) => console.error("postgres connection error", safeError(error)));
	await client.connect();
	try {
		return await work(client);
	} finally {
		// Always close, even when the work failed, so no connection is left open on Neon.
		await client.end().catch((error: unknown) => console.error("postgres close error", error));
	}
}
