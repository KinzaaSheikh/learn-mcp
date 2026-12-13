import { Client, types } from "pg";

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
 * pool here to share. Opening a connection to Neon on every request is slow-ish, which is
 * exactly what step 6's Hyperdrive fixes: it keeps warm connections near Neon, and this
 * helper's callers won't change, only the connection string will.
 *
 * Every query the tools run goes through here, so this is also the one place where, from
 * step 6, the company is set for row-level security.
 */
export async function withClient<T>(databaseUrl: string, work: (client: Client) => Promise<T>): Promise<T> {
	const client = new Client({ connectionString: databaseUrl });
	// Without a listener, a connection that drops (Neon restarts, the network blips) emits an
	// "error" event nobody handles, which crashes the request as an unhandled error. With it,
	// the problem is logged and the query that was waiting fails normally, so the tool can
	// return a clear, recoverable error instead.
	client.on("error", (error) => console.error("postgres connection error", error));
	await client.connect();
	try {
		return await work(client);
	} finally {
		// Always close, even when the work failed, so no connection is left open on Neon.
		await client.end().catch((error: unknown) => console.error("postgres close error", error));
	}
}
